/* Pocket Scanner – saved data (IndexedDB).
 *
 * One database, "pocket-scanner" (version 1), with four object stores:
 *   docs      keyPath 'id'   { id, name, createdAt, updatedAt, pageIds: string[] }
 *   pages     keyPath 'id'   { id, docId, createdAt, updatedAt, srcW, srcH, corners, rotation, filter,
 *                              brightness, contrast, outW, outH, blobs: { original, processed, thumb } }
 *   blobs     out-of-line keys: key -> Blob (the JPEG images; page.blobs.* hold these keys)
 *   settings  keyPath 'key'  { key, value }
 *
 * Why it is built this way:
 *  - Images are never overwritten or deleted by a save. A changed image is stored under a NEW key
 *    and the page record is pointed at it; the old image stays until collectGarbage() finds that no
 *    page and no undo step needs it any more. That is what lets "Undo" bring back the exact old page.
 *  - Records that belong together are written in ONE transaction (writeBatch), so a crash or an
 *    app killed for memory can never leave half a change behind. Every write resolves only on the
 *    transaction's 'complete' event, i.e. when the data is really committed.
 *  - iPhone Safari can drop the database connection while the app sits in the background
 *    ("Connection to Indexed Database server lost"), and indexedDB.open() has been known to hang.
 *    So: opening gives up after 6 s and tries once more; if the browser closes our connection
 *    (onclose / onversionchange) we reopen lazily on next use; a transaction that fails for a
 *    connection-type reason is retried once on a fresh connection; and a transaction that never
 *    finishes is abandoned after 30 s, so callers can't wait forever.
 *    Retrying is safe because every transaction body here is idempotent: keys (including new blob
 *    keys) are chosen BEFORE the first attempt, so a retry writes exactly the same records.
 *
 * Only js/pages.js changes documents and pages; views may call the read functions directly.
 * Contract: docs/STAGE1-SPEC.md §4.1. Extras beyond the spec: writeBatch() (several records in one
 * transaction), putDoc(doc, { touch }) and, for tests only, useDatabase / databaseName /
 * closeDatabase / deleteDatabase / _connectionForTests.
 */

const MAIN_DB_NAME = 'pocket-scanner';
const DB_VERSION = 1;
const OPEN_TIMEOUT_MS = 6000;     // per attempt; there are two attempts
const OPEN_RETRY_DELAY_MS = 300;
const TX_TIMEOUT_MS = 30000;      // a transaction that has not finished by then is abandoned
const DELETE_TIMEOUT_MS = 10000;

/** Object stores of version 1 and how they are keyed. */
const STORES = {
  docs: { keyPath: 'id' },
  pages: { keyPath: 'id' },
  blobs: null,                    // out-of-line keys (key given to put())
  settings: { keyPath: 'key' },
};
const STORE_NAMES = Object.keys(STORES);

/** Failures that a retry on a fresh connection cannot fix (bad data, full disk, our own bugs). */
const PERMANENT_ERRORS = new Set([
  'QuotaExceededError', 'DataError', 'DataCloneError', 'ConstraintError', 'ReadOnlyError',
  'NotFoundError', 'TransactionInactiveError', 'VersionError', 'NotSupportedError',
  'InvalidAccessError', 'SyntaxError',
]);

let dbName = MAIN_DB_NAME;
let connection = null;   // the open IDBDatabase, or null (then the next call opens one)
let opening = null;      // Promise<IDBDatabase> while an open is in progress
let generation = 0;      // bumped by closeDatabase()/useDatabase(), so a late open is discarded
const bodyErrors = new WeakSet(); // errors thrown by our own transaction code: never retried

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

function makeError(name, message, cause) {
  const err = new Error(message);
  err.name = name;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Keys used in this app are non-empty strings (UUIDs); numbers are accepted too. */
function isKey(value) {
  return (typeof value === 'string' && value.length > 0) || (typeof value === 'number' && Number.isFinite(value));
}

function toArray(value) {
  if (value == null) return [];
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') return [value];
  if (typeof value[Symbol.iterator] === 'function') return Array.from(value);
  return [value];
}

function toSet(value) {
  return new Set(toArray(value).filter((v) => v != null));
}

function isBlob(value) {
  return typeof Blob !== 'undefined' && value instanceof Blob;
}

function idb() {
  return typeof globalThis !== 'undefined' ? globalThis.indexedDB : undefined;
}

/** Records come back from IndexedDB as fresh copies, so fixing them up in place is safe. */
function normalizeDoc(doc) {
  if (!Array.isArray(doc.pageIds)) doc.pageIds = [];
  return doc;
}

function normalizePage(page) {
  if (!page.blobs || typeof page.blobs !== 'object') page.blobs = {};
  return page;
}

/** The plain-English "out of space" text. It is also the message of the QuotaExceededError that
 *  this module throws, so screens can show err.message as it is. */
export const STORAGE_FULL_MESSAGE =
  'There isn\'t enough free space on this iPhone to save. Free up some space (or delete old scans), then try again.';

/**
 * Is this error "storage is full"? Looks through wrapped causes too. Screens use it to show
 * STORAGE_FULL_MESSAGE instead of a vague "Try again":
 *   ui.toast(isStorageFull(err) ? STORAGE_FULL_MESSAGE : 'Couldn\'t save the page. Try again.');
 */
export function isStorageFull(err) {
  for (let e = err, depth = 0; e && depth < 4; e = e.cause || e.inner || e.error, depth++) {
    if (e.name === 'QuotaExceededError' || e.code === 22 || e.code === 'quota' || e.code === 'storage-full') return true;
    if (/quota|storage (is )?full|disk (is )?full|no space|not enough free space/i.test(String(e.message || ''))) return true;
  }
  return false;
}

/** Turn storage failures that people can act on into plain-English messages. */
function friendlyError(err) {
  if (err && err.name === 'QuotaExceededError') {
    return makeError('QuotaExceededError', STORAGE_FULL_MESSAGE, err);
  }
  // Errors and DOMExceptions pass through unchanged (callers may look at err.name).
  if (err instanceof Error || (err && typeof err === 'object' && typeof err.name === 'string')) return err;
  return makeError('UnknownError', 'Saving failed: ' + String(err), err);
}

function isRetryable(err) {
  if (!err) return true;
  if (bodyErrors.has(err)) return false;
  if (err instanceof TypeError || err instanceof RangeError || err instanceof ReferenceError) return false;
  return !PERMANENT_ERRORS.has(err.name);
}

// ---------------------------------------------------------------------------------------------
// Opening the database
// ---------------------------------------------------------------------------------------------

/** One indexedDB.open() attempt with a time limit. version undefined = open whatever exists. */
function openRequest(name, version) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(makeError('TimeoutError', 'Opening your saved documents took too long.'));
    }, OPEN_TIMEOUT_MS);
    const fail = (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(err);
    };

    let request;
    try {
      request = version === undefined ? idb().open(name) : idb().open(name, version);
    } catch (err) {
      fail(err);
      return;
    }
    request.onupgradeneeded = () => {
      // First start (or a repair): create whatever store is missing. Never delete anything here.
      const db = request.result;
      for (const store of STORE_NAMES) {
        if (db.objectStoreNames.contains(store)) continue;
        if (STORES[store]) db.createObjectStore(store, STORES[store]);
        else db.createObjectStore(store);
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      clearTimeout(timer);
      if (settled) {
        // We already gave up on this attempt (time-out) and maybe started another one:
        // close this late connection so it can't block anything.
        try { db.close(); } catch (e) { /* ignore */ }
        return;
      }
      settled = true;
      resolve(db);
    };
    request.onerror = () => {
      fail(request.error || makeError('UnknownError', 'Could not open your saved documents.'));
    };
    // 'blocked': another tab still has an older version open. It is asked to close
    // (versionchange); we simply keep waiting and the time-out above decides.
    request.onblocked = () => {};
  });
}

/** Open at our version; cope with a database a newer app version upgraded, or one missing stores. */
async function openChecked(name) {
  let db;
  try {
    db = await openRequest(name, DB_VERSION);
  } catch (err) {
    if (!err || err.name !== 'VersionError') throw err;
    // The database is newer than this code (e.g. an older cached app after an update was
    // installed). Open it as it is; newer versions only ever add stores.
    db = await openRequest(name, undefined);
  }
  const missing = STORE_NAMES.filter((store) => !db.objectStoreNames.contains(store));
  if (missing.length) {
    // Should never happen; repair by upgrading one version and creating the missing stores.
    const next = db.version + 1;
    try { db.close(); } catch (e) { /* ignore */ }
    db = await openRequest(name, next);
  }
  return db;
}

/** iPhone Safari 14 sometimes never answered the first open(); asking for the database list
 *  woke it up. Harmless elsewhere. */
function nudgeIndexedDB() {
  try {
    const factory = idb();
    if (factory && typeof factory.databases === 'function') factory.databases().catch(() => {});
  } catch (e) { /* ignore */ }
}

async function openWithRetry(name) {
  if (!idb()) {
    throw makeError('NotSupportedError',
      'This browser can\'t save documents. Open Pocket Scanner from your Home Screen in Safari.');
  }
  try {
    return await openChecked(name);
  } catch (first) {
    if (first && first.name === 'QuotaExceededError') throw friendlyError(first);
    console.warn('Pocket Scanner: opening the database failed, trying once more.', first);
    nudgeIndexedDB();
    await sleep(OPEN_RETRY_DELAY_MS);
    try {
      return await openChecked(name);
    } catch (second) {
      if (second && second.name === 'QuotaExceededError') throw friendlyError(second);
      throw makeError((second && second.name) || 'UnknownError',
        'Couldn\'t open your saved documents. Close Pocket Scanner fully (swipe it away), then open it again.', second);
    }
  }
}

/** The shared connection, opened on first use and reopened after the browser closed it. */
function getDb() {
  if (connection) return Promise.resolve(connection);
  if (opening) return opening;
  const gen = generation;
  const p = openWithRetry(dbName).then((db) => {
    if (gen !== generation) {
      // closeDatabase()/useDatabase() was called while we were opening.
      try { db.close(); } catch (e) { /* ignore */ }
      throw makeError('AbortError', 'The database was closed while it was opening.');
    }
    // The browser closed the connection (storage cleared, server connection lost):
    // forget it, and the next call opens a fresh one.
    db.onclose = () => {
      if (connection === db) connection = null;
    };
    // Another tab or a newer app version wants to upgrade/delete the database: step aside.
    db.onversionchange = () => {
      try { db.close(); } catch (e) { /* ignore */ }
      if (connection === db) connection = null;
    };
    connection = db;
    return db;
  });
  opening = p;
  const clear = () => {
    if (opening === p) opening = null;
  };
  p.then(clear, clear);
  return p;
}

/** Forget a connection that failed, so the next attempt reopens. */
function dropConnection(db) {
  if (connection === db) connection = null;
  try { db.close(); } catch (e) { /* ignore */ }
}

// ---------------------------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------------------------

/**
 * Run body(tx) in one transaction and resolve on 'complete' with body's result. body must issue
 * its requests synchronously (or from request callbacks) and may return a function that is called
 * after completion to produce the result (so request results can be read safely).
 */
function txOnce(db, storeNames, mode, body) {
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(storeNames, mode);
    } catch (err) {
      reject(err); // typically InvalidStateError: the connection is closing or closed
      return;
    }
    let finished = false;
    let failure = null;
    let getResult;
    let timer = null;
    const finish = (settle, value) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      settle(value);
    };
    timer = setTimeout(() => {
      try { tx.abort(); } catch (e) { /* already finished */ }
      finish(reject, makeError('TimeoutError', 'Saving took too long.'));
    }, TX_TIMEOUT_MS);
    tx.oncomplete = () => {
      if (failure) {
        finish(reject, failure);
        return;
      }
      let value;
      try {
        value = typeof getResult === 'function' ? getResult() : getResult;
      } catch (err) {
        finish(reject, err);
        return;
      }
      finish(resolve, value);
    };
    // A failed request aborts the transaction (nothing is written) and lands here.
    tx.onabort = () => {
      finish(reject, failure || tx.error || makeError('AbortError', 'The change was not saved.'));
    };
    try {
      getResult = body(tx);
    } catch (err) {
      failure = err;
      if (err && typeof err === 'object') bodyErrors.add(err);
      try { tx.abort(); } catch (e) { /* already finished */ }
    }
  });
}

/** Run a transaction; if it fails for a connection-type reason, reopen and try exactly once more. */
async function runTx(storeNames, mode, body) {
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const db = await getDb();
    try {
      return await txOnce(db, storeNames, mode, body);
    } catch (err) {
      lastError = err;
      if (attempt === 2 || !isRetryable(err)) break;
      console.warn('Pocket Scanner: a storage operation failed; reopening the database and trying again.', err);
      dropConnection(db);
    }
  }
  throw friendlyError(lastError);
}

// ---------------------------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------------------------

/** A new unique id (sync). crypto.randomUUID() needs a secure context; fall back to random bytes. */
export function newId() {
  const c = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (c && typeof c.randomUUID === 'function') {
    try { return c.randomUUID(); } catch (e) { /* fall through */ }
  }
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(bytes);
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
}

/** Create and save an empty document. */
export async function createDoc(name) {
  const now = Date.now();
  const doc = {
    id: newId(),
    name: String(name == null ? '' : name).trim() || 'Untitled',
    createdAt: now,
    updatedAt: now,
    pageIds: [],
  };
  // put (not add): if a retry repeats a write that did commit, it must not fail.
  await runTx('docs', 'readwrite', (tx) => { tx.objectStore('docs').put(doc); });
  return { ...doc, pageIds: [] };
}

export async function getDoc(id) {
  if (!isKey(id)) return undefined;
  const doc = await runTx('docs', 'readonly', (tx) => {
    const req = tx.objectStore('docs').get(id);
    return () => req.result;
  });
  return doc ? normalizeDoc(doc) : undefined;
}

/** All documents, most recently changed first. */
export async function listDocs() {
  const docs = await runTx('docs', 'readonly', (tx) => {
    const req = tx.objectStore('docs').getAll();
    return () => req.result || [];
  });
  return docs.map(normalizeDoc).sort((a, b) =>
    (b.updatedAt || 0) - (a.updatedAt || 0) || (b.createdAt || 0) - (a.createdAt || 0) || String(a.id).localeCompare(String(b.id)));
}

/**
 * Save a document. Sets updatedAt = Date.now() unless options.touch === false (used by undo to
 * restore a record exactly). Returns the stored copy; the object passed in is not changed.
 */
export async function putDoc(doc, options = {}) {
  const { docs } = await writeBatch({ docs: [doc] }, options);
  return docs[0];
}

/** Delete only the document record. Its pages and images stay until collectGarbage(). */
export async function deleteDocRecord(id) {
  await writeBatch({ deleteDocIds: [id] });
}

export async function getPage(id) {
  if (!isKey(id)) return undefined;
  const page = await runTx('pages', 'readonly', (tx) => {
    const req = tx.objectStore('pages').get(id);
    return () => req.result;
  });
  return page ? normalizePage(page) : undefined;
}

/** Pages in the same order as ids; ids without a saved page are skipped. One transaction. */
export async function getPages(ids) {
  const list = toArray(ids).filter(isKey);
  if (!list.length) return [];
  const pages = await runTx('pages', 'readonly', (tx) => {
    const store = tx.objectStore('pages');
    const requests = list.map((id) => store.get(id));
    return () => requests.map((req) => req.result);
  });
  return pages.filter(Boolean).map(normalizePage);
}

/**
 * Save a page. newBlobs: { original?, processed?, thumb? } (Blobs). Each one is stored under a NEW
 * key and page.blobs is updated, all in one transaction. Old blobs are never deleted here (undo may
 * need them; collectGarbage() removes them later). Returns the stored copy.
 */
export async function putPage(page, newBlobs = {}) {
  if (!page || typeof page !== 'object') throw new TypeError('putPage needs a page record.');
  const { pages } = await writeBatch({ pages: [page], newBlobs: newBlobs ? { [page.id]: newBlobs } : {} });
  return pages[0];
}

/** Delete only the page record. Its images stay until collectGarbage(). */
export async function deletePageRecord(id) {
  await writeBatch({ deletePageIds: [id] });
}

/** The stored Blob for a key (file-backed: it is not read into memory), or undefined. */
export async function getBlob(key) {
  if (!isKey(key)) return undefined;
  const blob = await runTx('blobs', 'readonly', (tx) => {
    const req = tx.objectStore('blobs').get(key);
    return () => req.result;
  });
  return blob == null ? undefined : blob;
}

export async function getSetting(key, fallback) {
  if (!isKey(key)) return fallback;
  const record = await runTx('settings', 'readonly', (tx) => {
    const req = tx.objectStore('settings').get(key);
    return () => req.result;
  });
  return record && record.value !== undefined ? record.value : fallback;
}

export async function setSetting(key, value) {
  if (!isKey(key)) throw new TypeError('A setting needs a name.');
  await runTx('settings', 'readwrite', (tx) => { tx.objectStore('settings').put({ key, value }); });
  return value;
}

/**
 * Write several records in ONE transaction: all of it is saved, or none of it.
 *   changes.docs           document records to save (updatedAt = now unless options.touch === false)
 *   changes.pages          page records to save
 *   changes.newBlobs       { [pageId]: { original?, processed?, thumb? } } Blobs stored under NEW keys;
 *                          the matching page's blobs.* are pointed at them
 *   changes.deleteDocIds   document records to delete
 *   changes.deletePageIds  page records to delete
 * Deletes are applied before saves. Returns { docs, pages } as stored.
 */
export async function writeBatch(changes = {}, options = {}) {
  const c = changes || {};
  const touch = !options || options.touch !== false;
  const now = Date.now();
  const blobWrites = [];
  const newBlobs = c.newBlobs || {};
  // Everything is validated and prepared BEFORE the transaction, so a bad record fails fast and
  // a retry writes exactly the same keys.
  const docs = toArray(c.docs).map((doc) => prepareDoc(doc, touch, now));
  const pages = toArray(c.pages).map((page) => preparePage(page, newBlobs[page && page.id], blobWrites, now));
  const deleteDocIds = toArray(c.deleteDocIds).filter(isKey);
  const deletePageIds = toArray(c.deletePageIds).filter(isKey);

  const scope = [];
  if (docs.length || deleteDocIds.length) scope.push('docs');
  if (pages.length || deletePageIds.length) scope.push('pages');
  if (blobWrites.length) scope.push('blobs');
  if (!scope.length) return { docs, pages };

  await runTx(scope, 'readwrite', (tx) => {
    if (blobWrites.length) {
      const store = tx.objectStore('blobs');
      for (const { key, blob } of blobWrites) store.put(blob, key);
    }
    if (pages.length || deletePageIds.length) {
      const store = tx.objectStore('pages');
      for (const id of deletePageIds) store.delete(id);
      for (const page of pages) store.put(page);
    }
    if (docs.length || deleteDocIds.length) {
      const store = tx.objectStore('docs');
      for (const id of deleteDocIds) store.delete(id);
      for (const doc of docs) store.put(doc);
    }
  });
  return { docs, pages };
}

function prepareDoc(doc, touch, now) {
  if (!doc || typeof doc !== 'object' || !isKey(doc.id)) throw new TypeError('A document needs an id.');
  const record = { ...doc };
  record.pageIds = Array.isArray(doc.pageIds) ? doc.pageIds.slice() : [];
  if (!Number.isFinite(record.createdAt)) record.createdAt = now;
  if (touch || !Number.isFinite(record.updatedAt)) record.updatedAt = now;
  return record;
}

function preparePage(page, blobs, blobWrites, now) {
  if (!page || typeof page !== 'object' || !isKey(page.id)) throw new TypeError('A page needs an id.');
  const record = { ...page, blobs: { ...(page.blobs && typeof page.blobs === 'object' ? page.blobs : {}) } };
  if (Array.isArray(page.corners)) record.corners = page.corners.map((p) => (Array.isArray(p) ? p.slice() : p));
  if (!Number.isFinite(record.createdAt)) record.createdAt = now;
  if (!Number.isFinite(record.updatedAt)) record.updatedAt = now;
  if (blobs != null) {
    if (typeof blobs !== 'object' || isBlob(blobs)) throw new TypeError('New images must be given as { original, processed, thumb }.');
    for (const [kind, blob] of Object.entries(blobs)) {
      if (blob == null) continue;
      if (!isBlob(blob)) throw new TypeError('The "' + kind + '" image must be a Blob.');
      // A brand-new key every time: the old image (still referenced by undo) stays untouched.
      const key = newId();
      record.blobs[kind] = key;
      blobWrites.push({ key, blob });
    }
  }
  return record;
}

/**
 * Delete what nothing needs any more, in one transaction (so it can't race with a save):
 *  1. pages not listed in any document's pageIds, unless retained (retain.pageIds, or the page's
 *     docId is in retain.docIds – used while a deleted document can still be undone);
 *  2. blobs not referenced by any remaining page, unless retained (retain.blobKeys).
 * retain fields may be Sets or arrays. Returns how many were removed: { pages, blobs }.
 */
export async function collectGarbage(retain = {}) {
  const keepPages = toSet(retain && retain.pageIds);
  const keepBlobs = toSet(retain && retain.blobKeys);
  const keepDocs = toSet(retain && retain.docIds);
  return runTx(['docs', 'pages', 'blobs'], 'readwrite', (tx) => {
    const removed = { pages: 0, blobs: 0 };
    const docsReq = tx.objectStore('docs').getAll();
    docsReq.onsuccess = () => {
      const referenced = new Set();
      for (const doc of docsReq.result || []) {
        if (Array.isArray(doc.pageIds)) for (const id of doc.pageIds) referenced.add(id);
      }
      const pageStore = tx.objectStore('pages');
      const pagesReq = pageStore.getAll();
      pagesReq.onsuccess = () => {
        const usedBlobs = new Set();
        for (const page of pagesReq.result || []) {
          const keep = referenced.has(page.id) || keepPages.has(page.id) || (page.docId != null && keepDocs.has(page.docId));
          if (keep) {
            for (const key of Object.values(page.blobs || {})) if (key != null) usedBlobs.add(key);
          } else {
            pageStore.delete(page.id);
            removed.pages++;
          }
        }
        // Keys only: never load every image just to clean up.
        const blobStore = tx.objectStore('blobs');
        const keysReq = blobStore.getAllKeys();
        keysReq.onsuccess = () => {
          for (const key of keysReq.result || []) {
            if (usedBlobs.has(key) || keepBlobs.has(key)) continue;
            blobStore.delete(key);
            removed.blobs++;
          }
        };
      };
    };
    return () => removed;
  });
}

/** Storage use for the Settings screen. Never throws; unknown numbers are 0. */
export async function estimate() {
  let usage = 0;
  let quota = 0;
  let persisted = false;
  const storage = typeof navigator !== 'undefined' ? navigator.storage : undefined;
  try {
    if (storage && storage.estimate) {
      const est = await storage.estimate();
      usage = est.usage || 0;
      quota = est.quota || 0;
    }
  } catch (e) { /* unknown */ }
  try {
    if (storage && storage.persisted) persisted = !!(await storage.persisted());
  } catch (e) { /* unknown */ }
  return { usage, quota, persisted };
}

// ---------------------------------------------------------------------------------------------
// Tests and maintenance
// ---------------------------------------------------------------------------------------------

/** Tests only: switch to another database name (closes the current connection). */
export function useDatabase(name) {
  if (typeof name !== 'string' || !name) throw new TypeError('useDatabase needs a database name.');
  if (name === dbName) return;
  closeDatabase();
  dbName = name;
}

export function databaseName() {
  return dbName;
}

/** Close the connection; the next call reopens it. */
export function closeDatabase() {
  generation++;
  const db = connection;
  connection = null;
  opening = null;
  if (db) {
    try { db.close(); } catch (e) { /* ignore */ }
  }
}

/** Tests only: delete the current database. Refuses to delete the real one. */
export function deleteDatabase() {
  const name = dbName;
  if (name === MAIN_DB_NAME) {
    return Promise.reject(new Error('deleteDatabase() is for tests only and never deletes the main database.'));
  }
  closeDatabase();
  return new Promise((resolve, reject) => {
    let request;
    try {
      request = idb().deleteDatabase(name);
    } catch (err) {
      reject(err);
      return;
    }
    const timer = setTimeout(() => reject(makeError('TimeoutError', 'Deleting the test database took too long.')), DELETE_TIMEOUT_MS);
    request.onsuccess = () => { clearTimeout(timer); resolve(); };
    request.onerror = () => { clearTimeout(timer); reject(request.error); };
    request.onblocked = () => {}; // other connections get 'versionchange' and close; keep waiting
  });
}

/** Tests only: the raw IDBDatabase connection (opens it if needed). */
export function _connectionForTests() {
  return getDb();
}

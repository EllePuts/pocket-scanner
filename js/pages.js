/* Pocket Scanner – pages and documents (the ONLY module that changes saved documents).
 *
 * Views call these functions to add, edit, reorder and delete pages and documents. Every change:
 *   1. waits its turn in ONE queue, so changes run one at a time and two quick taps can never mix
 *      their writes (an error in one change does not block the ones after it);
 *   2. is saved in one IndexedDB transaction (db.writeBatch): all of it or nothing;
 *   3. pushes an undo step that restores the exact previous records (the document's page order,
 *      the previous page record with its old image keys) and lists what clean-up must keep;
 *   4. emits 'docs-changed' / 'doc-changed' / 'page-changed' so screens refresh.
 * A change that would change nothing (same name, same position, same settings) saves nothing and
 * pushes no undo step.
 *
 * Images: the ORIGINAL photo is stored once (JPEG, long edge ≤ MAX_SIDE). The processed page and
 * its thumbnail are made from it by the vision worker (cv-client.processPage). Edits and rotations
 * re-run processing from the stored original, so quality never degrades however often a page is
 * changed.
 *
 * Clean-up: page records and images are never deleted straight away, because undo may need them.
 * When undo steps leave the stack (undone, dropped as the oldest, or cleared) a clean-up
 * (db.collectGarbage(undo.retained())) is scheduled 3 s later, in the same queue, so it can never
 * run between the steps of a change. cleanup() runs one now (app start-up).
 *
 * Undo steps are run through the same queue (undo.setRunner), so an undo waits for a change that is
 * still running and then undoes the newest change.
 *
 * Reads (getThumbBlob, getProcessedBlob, loadOriginalBitmap) do not wait in the queue, so
 * thumbnails keep loading while pages are being processed.
 *
 * Bitmaps passed in belong to the caller and are never closed here, but they must stay open until
 * the returned promise settles (the change may wait in the queue first).
 * Contract: docs/STAGE1-SPEC.md §4.3. Extras: whenIdle(), pendingCount(), _setTestHooks() (tests),
 * sortPages(docId, 'date' | 'name' | 'reverse'), createPageFromBitmap({ source }) and
 * reprocessPage(pageId, changes, { source }).
 */

import * as db from './db.js';
import * as undo from './undo.js';
import { emit } from './events.js';
import { withTimeout as pausableTimeout } from './timers.js';
import {
  MAX_SIDE, ORIGINAL_QUALITY, PROCESSED_QUALITY, THUMB_SIDE, THUMB_QUALITY,
  FILTERS, DEFAULT_FILTER, FULL_CORNERS,
} from './config.js';
// Namespace imports on purpose: if one of these modules lacks a function, only the call that
// needs it fails, instead of the whole app refusing to load.
import * as images from './images.js';
import * as cv from './cv-client.js';

const GC_DELAY_MS = 3000;
// Safety nets so a stuck image or vision call can never block the queue for good. They are far
// above the normal times; cv-client has its own, shorter limits (processPage 90 s, plus up to
// 300 s + 60 s while the vision engine itself is first loading).
const IMAGE_TIMEOUT_MS = 60000;
const PROCESS_TIMEOUT_MS = 480000;
const NAME_MAX = 120;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const FILTER_IDS = new Set(FILTERS.map((f) => f.id));

// The image and vision functions used here. Tests swap in fakes with _setTestHooks().
const realDeps = {
  encodeJpeg: (...args) => images.encodeJpeg(...args),
  decodeImage: (...args) => images.decodeImage(...args),
  processPage: (...args) => cv.processPage(...args),
};
let deps = realDeps;
let gcDelayMs = GC_DELAY_MS;

// ---------------------------------------------------------------------------------------------
// The queue: one change at a time
// ---------------------------------------------------------------------------------------------

let tail = Promise.resolve();
let pending = 0;

function settled() {
  pending--;
}

/** Run task() after every earlier task has finished. A failure is returned to its caller only;
 *  the queue carries on with the next task. */
function enqueue(task) {
  pending++;
  const run = tail.then(() => task());
  tail = run.then(settled, settled);
  return run;
}

/** Resolves when every change queued so far has finished (e.g. before exporting a document). */
export function whenIdle() {
  return enqueue(async () => {});
}

/** Number of changes waiting or running. */
export function pendingCount() {
  return pending;
}

// ---------------------------------------------------------------------------------------------
// Clean-up (garbage collection)
// ---------------------------------------------------------------------------------------------

let gcTimer = null;

function collect() {
  // undo.retained() is read when the clean-up really runs (inside the queue), never earlier.
  return db.collectGarbage(undo.retained());
}

function scheduleCleanup() {
  if (gcTimer) clearTimeout(gcTimer);
  gcTimer = setTimeout(() => {
    gcTimer = null;
    enqueue(collect).catch((err) => console.warn('Pocket Scanner: clean-up failed', err));
  }, gcDelayMs);
}

/** Delete pages and images that no document and no undo step needs. Resolves with { pages, blobs }. */
export function cleanup() {
  if (gcTimer) {
    clearTimeout(gcTimer);
    gcTimer = null;
  }
  return enqueue(collect);
}

// Undo steps run in our queue; when steps leave the stack, what they kept may be garbage.
undo.setRunner(enqueue);
undo.onRelease(() => scheduleCleanup());

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function isBlob(value) {
  return typeof Blob !== 'undefined' && value instanceof Blob;
}

/** Plain deep copy of a stored record (records only hold strings, numbers, arrays and objects). */
function clone(value) {
  if (value == null) return value;
  return typeof structuredClone === 'function' ? structuredClone(value) : JSON.parse(JSON.stringify(value));
}

/** Call fn(...args) and always get a promise (a synchronous throw becomes a rejection). */
function call(fn, ...args) {
  return new Promise((resolve) => resolve(fn(...args)));
}

/** Reject after ms of VISIBLE time (the clock pauses while iOS has the app in the background, see
 *  js/timers.js); if the work finishes later anyway, onLate(result) can free it. */
function withTimeout(promise, ms, message, onLate) {
  return pausableTimeout(promise, ms, { message, onLate });
}

function closeBitmap(bitmap) {
  try {
    if (bitmap && typeof bitmap.close === 'function') bitmap.close();
  } catch (e) { /* already closed */ }
}

function assertBitmap(bitmap) {
  // A closed ImageBitmap reports 0×0, so this also catches "closed too early".
  if (!bitmap || !(bitmap.width > 0) || !(bitmap.height > 0)) {
    throw new TypeError('The photo is missing (or was closed before it could be saved).');
  }
}

function normFilter(filter) {
  return FILTER_IDS.has(filter) ? filter : DEFAULT_FILTER;
}

function normRotation(rotation) {
  const r = Math.round((Number(rotation) || 0) / 90) * 90;
  return ((r % 360) + 360) % 360;
}

function normAdjust(value) {
  const n = Number(value);
  return Number.isFinite(n) ? clamp(n, -100, 100) : 0;
}

/** Four [x, y] points normalized 0..1 (TL, TR, BR, BL); anything else becomes the full photo. */
function normCorners(corners) {
  const ok = Array.isArray(corners) && corners.length === 4 && corners.every((p) =>
    Array.isArray(p) && p.length >= 2 && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1])));
  if (!ok) {
    if (corners != null) console.warn('Pocket Scanner: invalid corners, using the full photo.', corners);
    return FULL_CORNERS.map((p) => p.slice());
  }
  return corners.map((p) => [clamp(Number(p[0]), 0, 1), clamp(Number(p[1]), 0, 1)]);
}

function sameCorners(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 4 || b.length !== 4) return false;
  for (let i = 0; i < 4; i++) {
    if (!Array.isArray(b[i]) || Math.abs(a[i][0] - b[i][0]) > 1e-9 || Math.abs(a[i][1] - b[i][1]) > 1e-9) return false;
  }
  return true;
}

/** Processing settings: each value from `wanted` when given, else from `base`; all normalized. */
function settingsFrom(wanted, base) {
  const w = wanted || {};
  const pick = (key) => (w[key] !== undefined && w[key] !== null ? w[key] : base[key]);
  return {
    corners: normCorners(pick('corners')),
    rotation: normRotation(pick('rotation')),
    filter: normFilter(pick('filter')),
    brightness: normAdjust(pick('brightness')),
    contrast: normAdjust(pick('contrast')),
  };
}

function sameSettings(s, page) {
  return s.rotation === normRotation(page.rotation) && s.filter === page.filter &&
    s.brightness === normAdjust(page.brightness) && s.contrast === normAdjust(page.contrast) &&
    sameCorners(s.corners, page.corners);
}

function blobKeysOf(page) {
  return Object.values((page && page.blobs) || {}).filter((key) => key != null);
}

function cleanName(name) {
  return String(name == null ? '' : name)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAME_MAX)
    .trim();
}

async function requireDoc(docId) {
  const doc = await db.getDoc(docId);
  if (!doc) throw new Error('This document no longer exists.');
  return doc;
}

async function requirePage(pageId) {
  const page = await db.getPage(pageId);
  if (!page) throw new Error('This page no longer exists.');
  return page;
}

// ---------------------------------------------------------------------------------------------
// Image work
// ---------------------------------------------------------------------------------------------

function decodeWithTimeout(blob, maxSide) {
  return withTimeout(call(deps.decodeImage, blob, maxSide), IMAGE_TIMEOUT_MS,
    'Opening the photo took too long. Try again.', closeBitmap);
}

/** Encode the photo as the stored original (JPEG ORIGINAL_QUALITY, long edge ≤ MAX_SIDE). */
async function encodeOriginal(bitmap) {
  const out = await withTimeout(call(deps.encodeJpeg, bitmap, ORIGINAL_QUALITY, MAX_SIDE), IMAGE_TIMEOUT_MS,
    'Saving the photo took too long. Try again.');
  if (!out || !isBlob(out.blob)) throw new Error('Couldn\'t save the photo. Try again.');
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  return {
    blob: out.blob,
    width: Math.round(out.width) || Math.round(bitmap.width * scale),
    height: Math.round(out.height) || Math.round(bitmap.height * scale),
  };
}

/** Straighten + filter the photo (vision worker). Always returns { processed, thumb|null, outW, outH }. */
async function processImage(bitmap, s) {
  const out = await withTimeout(call(deps.processPage, {
    bitmap,
    corners: s.corners,
    rotation: s.rotation,
    filter: s.filter,
    brightness: s.brightness,
    contrast: s.contrast,
    maxSide: MAX_SIDE,
    quality: PROCESSED_QUALITY,
    thumb: true,
  }), PROCESS_TIMEOUT_MS, 'Processing the page took too long. Try again.');
  if (!out || !isBlob(out.processed)) throw new Error('Couldn\'t process the page. Try again.');

  // The export needs the real pixel size; read it from the JPEG header if it wasn't given.
  let outW = Math.round(Number(out.outW));
  let outH = Math.round(Number(out.outH));
  if (!(outW > 0 && outH > 0)) {
    const size = await jpegSize(out.processed);
    if (!size) throw new Error('Couldn\'t process the page. Try again.');
    outW = size.width;
    outH = size.height;
  }
  // A missing thumbnail is made here; if even that fails the page is saved without one
  // (getThumbBlob then falls back to the processed image).
  let thumb = isBlob(out.thumb) ? out.thumb : null;
  if (!thumb) {
    try {
      thumb = await makeThumb(out.processed);
    } catch (err) {
      console.warn('Pocket Scanner: could not make a thumbnail', err);
      thumb = null;
    }
  }
  return { processed: out.processed, thumb, outW, outH };
}

async function makeThumb(blob) {
  const bitmap = await decodeWithTimeout(blob, THUMB_SIDE);
  try {
    const out = await withTimeout(call(deps.encodeJpeg, bitmap, THUMB_QUALITY, THUMB_SIDE), IMAGE_TIMEOUT_MS,
      'Making the thumbnail took too long.');
    if (!out || !isBlob(out.blob)) throw new Error('No thumbnail was made.');
    return out.blob;
  } finally {
    closeBitmap(bitmap);
  }
}

/** Width/height from a JPEG's SOF header (reads at most 256 KB, decodes nothing). */
async function jpegSize(blob) {
  try {
    const bytes = new Uint8Array(await blob.slice(0, 262144).arrayBuffer());
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
    let i = 2;
    while (i + 8 < bytes.length) {
      if (bytes[i] !== 0xff) { i++; continue; }
      const marker = bytes[i + 1];
      if (marker === 0xff) { i++; continue; } // fill byte
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { i += 2; continue; } // no length
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) {
        const height = (bytes[i + 5] << 8) | bytes[i + 6];
        const width = (bytes[i + 7] << 8) | bytes[i + 8];
        return width > 0 && height > 0 ? { width, height } : null;
      }
      i += 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
    }
  } catch (e) { /* unreadable */ }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Undo steps
// ---------------------------------------------------------------------------------------------

/** Undo step for a change to one page's image/settings: put back the old page record (with its old
 *  image keys) and the document record as they were (that only resets updatedAt). */
function pushPageUndo(label, prevPage, prevDoc) {
  const page = clone(prevPage);
  const doc = clone(prevDoc);
  undo.push({
    label,
    docId: page.docId,
    keep: { pageIds: [page.id], blobKeys: blobKeysOf(page) },
    undo: async () => {
      await db.writeBatch({ pages: [page], docs: doc ? [doc] : [] }, { touch: false });
      emit('page-changed', { docId: page.docId, pageId: page.id });
    },
  });
}

/** Undo step that puts a document record back exactly as it was. */
function pushDocUndo(label, prevDoc, keep, eventNames) {
  const doc = clone(prevDoc);
  undo.push({
    label,
    docId: doc.id,
    keep,
    undo: async () => {
      await db.writeBatch({ docs: [doc] }, { touch: false });
      for (const name of eventNames) emit(name, { docId: doc.id });
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Changes (all queued)
// ---------------------------------------------------------------------------------------------

/** 'Scan 12 Dec 2026 14.30' (a dot, not a colon, so the name also works as a file name). */
export function defaultDocName(date = new Date()) {
  let d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return 'Scan ' + d.getDate() + ' ' + MONTHS[d.getMonth()] + ' ' + d.getFullYear() + ' ' +
    pad(d.getHours()) + '.' + pad(d.getMinutes());
}

/**
 * Add a page made from a photo. docId null/undefined creates a new document (defaultDocName).
 * Stores the original (JPEG), processes it (processed + thumbnail), saves the page and inserts it
 * at insertIndex (default: at the end) – page, images and document in one transaction.
 * filter defaults to the 'defaultFilter' setting, else DEFAULT_FILTER. Undo: 'Add page' (for a new
 * document this removes the document again). Resolves with { doc, page }.
 * source (optional, imported photos): { name, takenAt, fileTime } from js/photo-info.js; stored on
 * the page as sourceName / takenAt / fileTime for sortPages(). Camera pages have none of them
 * (their createdAt is when they were taken).
 */
export function createPageFromBitmap(options = {}) {
  return enqueue(() => addPage(options || {}));
}

/** The photo-file facts kept on a page (for "Sort pages"); only valid values are stored. */
function sourceFields(source) {
  const s = source && typeof source === 'object' ? source : {};
  const out = {};
  if (typeof s.name === 'string' && s.name.trim()) out.sourceName = s.name.trim().slice(0, 255);
  if (Number.isFinite(s.takenAt) && s.takenAt > 0) out.takenAt = s.takenAt;
  if (Number.isFinite(s.fileTime) && s.fileTime > 0) out.fileTime = s.fileTime;
  return out;
}

async function addPage({ docId = null, bitmap, corners, rotation = 0, filter, brightness = 0, contrast = 0, insertIndex, source } = {}) {
  assertBitmap(bitmap);
  let prevDoc = null;
  let doc;
  if (docId != null) {
    prevDoc = await requireDoc(docId);
    doc = { ...prevDoc, pageIds: prevDoc.pageIds.slice() };
  } else {
    const now = Date.now();
    doc = { id: db.newId(), name: defaultDocName(new Date(now)), createdAt: now, updatedAt: now, pageIds: [] };
  }
  // filter: as given, else the 'defaultFilter' setting, else DEFAULT_FILTER (unknown ids fall back too).
  const baseFilter = filter != null ? filter : await db.getSetting('defaultFilter', DEFAULT_FILTER);
  const settings = settingsFrom({ corners, rotation, filter, brightness, contrast },
    { corners: FULL_CORNERS, rotation: 0, filter: baseFilter, brightness: 0, contrast: 0 });

  const original = await encodeOriginal(bitmap);
  const out = await processImage(bitmap, settings);

  const now = Date.now();
  const page = {
    id: db.newId(),
    docId: doc.id,
    createdAt: now,
    updatedAt: now,
    srcW: original.width,
    srcH: original.height,
    ...settings,
    outW: out.outW,
    outH: out.outH,
    ...sourceFields(source),
    blobs: {},
  };
  const at = Number.isInteger(insertIndex) ? clamp(insertIndex, 0, doc.pageIds.length) : doc.pageIds.length;
  doc.pageIds.splice(at, 0, page.id);

  const saved = await db.writeBatch({
    docs: [doc],
    pages: [page],
    newBlobs: { [page.id]: { original: original.blob, processed: out.processed, thumb: out.thumb } },
  });
  const savedDoc = saved.docs[0];
  const savedPage = saved.pages[0];

  if (prevDoc) {
    pushDocUndo('Add page', prevDoc, {}, ['doc-changed']);
  } else {
    // The document did not exist before this page: undo removes it again.
    const createdId = savedDoc.id;
    undo.push({
      label: 'Add page',
      docId: createdId,
      keep: {},
      undo: async () => {
        await db.writeBatch({ deleteDocIds: [createdId] });
        emit('docs-changed', { docId: createdId });
        emit('doc-changed', { docId: createdId });
      },
    });
    emit('docs-changed', { docId: savedDoc.id });
  }
  emit('doc-changed', { docId: savedDoc.id });
  return { doc: savedDoc, page: savedPage };
}

/**
 * Retake: give a page a new photo (new original + processing). filter, brightness and contrast are
 * kept unless given; rotation defaults to 0 (a new photo). Undo: 'Retake'. Resolves with the page.
 */
export function replacePageImage(pageId, options = {}) {
  return enqueue(() => retake(pageId, options || {}));
}

async function retake(pageId, { bitmap, corners, rotation = 0, filter, brightness, contrast } = {}) {
  assertBitmap(bitmap);
  const prevPage = await requirePage(pageId);
  const prevDoc = await db.getDoc(prevPage.docId);
  const settings = settingsFrom({ corners, rotation, filter, brightness, contrast },
    { corners: FULL_CORNERS, rotation: 0, filter: prevPage.filter, brightness: prevPage.brightness, contrast: prevPage.contrast });

  const original = await encodeOriginal(bitmap);
  const out = await processImage(bitmap, settings);

  const page = {
    ...prevPage,
    ...settings,
    srcW: original.width,
    srcH: original.height,
    outW: out.outW,
    outH: out.outH,
    updatedAt: Date.now(),
    blobs: { ...prevPage.blobs },
  };
  if (!out.thumb) delete page.blobs.thumb; // never leave the old photo's thumbnail on the new page
  const saved = await db.writeBatch({
    pages: [page],
    docs: prevDoc ? [prevDoc] : [], // touches updatedAt
    newBlobs: { [page.id]: { original: original.blob, processed: out.processed, thumb: out.thumb } },
  });
  pushPageUndo('Retake', prevPage, prevDoc);
  emit('page-changed', { docId: page.docId, pageId: page.id });
  return saved.pages[0];
}

/**
 * Change corners / rotation / filter / brightness / contrast and re-run processing from the stored
 * original. changes ⊂ { corners, rotation, filter, brightness, contrast }. Undo: 'Edit page'.
 *
 * options.source (optional): an ImageBitmap of the stored original that the caller has already
 * decoded at MAX_SIDE (the corner editor's photo in the page > Crop > Filters flow). It is used
 * instead of decoding the original a second time, so only one full-size photo is in memory. It is
 * used only if its size matches the stored original exactly (otherwise the original is decoded as
 * usual), and it is never closed here: the caller still owns it.
 */
export function reprocessPage(pageId, changes = {}, options = {}) {
  const source = options && options.source;
  return enqueue(async () => reprocess(await requirePage(pageId), changes || {}, 'Edit page', source));
}

/** Can `source` stand in for the decoded stored original of `page`? */
function usableSource(source, page) {
  return !!source && typeof source.width === 'number' && source.width > 0 && source.height > 0 &&
    page.srcW > 0 && page.srcH > 0 &&
    Math.abs(source.width - page.srcW) <= 1 && Math.abs(source.height - page.srcH) <= 1;
}

/** Turn a page by delta degrees (clockwise, multiples of 90). Undo: 'Rotate'. Resolves with the page.
 *  Re-processes from the original (about a second or two on an iPhone). */
export function rotatePage(pageId, delta = 90) {
  return enqueue(async () => {
    const page = await requirePage(pageId);
    return reprocess(page, { rotation: normRotation(page.rotation) + (Number(delta) || 0) }, 'Rotate');
  });
}

async function reprocess(prevPage, changes, label, source) {
  const settings = settingsFrom(changes, prevPage);
  if (sameSettings(settings, prevPage) && prevPage.blobs && prevPage.blobs.processed) return prevPage;

  const prevDoc = await db.getDoc(prevPage.docId);
  let bitmap;
  let ownBitmap = true;
  if (usableSource(source, prevPage)) {
    bitmap = source; // the caller's copy of the original: use it, never close it
    ownBitmap = false;
  } else {
    const blob = await db.getBlob(prevPage.blobs && prevPage.blobs.original);
    if (!blob) throw new Error('The original photo of this page is missing, so it can\'t be changed.');
    bitmap = await decodeWithTimeout(blob, MAX_SIDE);
  }
  let out;
  let srcW;
  let srcH;
  try {
    srcW = prevPage.srcW || bitmap.width;
    srcH = prevPage.srcH || bitmap.height;
    out = await processImage(bitmap, settings);
  } finally {
    if (ownBitmap) closeBitmap(bitmap); // only one full-size image decoded at a time
  }

  const page = {
    ...prevPage,
    ...settings,
    srcW,
    srcH,
    outW: out.outW,
    outH: out.outH,
    updatedAt: Date.now(),
    blobs: { ...prevPage.blobs },
  };
  if (!out.thumb) delete page.blobs.thumb;
  const saved = await db.writeBatch({
    pages: [page],
    docs: prevDoc ? [prevDoc] : [],
    newBlobs: { [page.id]: { processed: out.processed, thumb: out.thumb } },
  });
  pushPageUndo(label, prevPage, prevDoc);
  emit('page-changed', { docId: page.docId, pageId: page.id });
  return saved.pages[0];
}

/**
 * Take a page out of a document. The page record and its images stay (undo needs them) until
 * clean-up. A document whose last page is removed is kept (empty). Undo: 'Delete page'.
 * Resolves with the updated document.
 */
export function removePage(docId, pageId) {
  return enqueue(async () => {
    const prevDoc = await requireDoc(docId);
    const index = prevDoc.pageIds.indexOf(pageId);
    if (index < 0) return prevDoc; // already gone (e.g. a double tap)
    const page = await db.getPage(pageId);
    const doc = { ...prevDoc, pageIds: prevDoc.pageIds.slice() };
    doc.pageIds.splice(index, 1);
    const saved = await db.writeBatch({ docs: [doc] });
    pushDocUndo('Delete page', prevDoc, { pageIds: [pageId], blobKeys: blobKeysOf(page) }, ['doc-changed']);
    emit('doc-changed', { docId: prevDoc.id });
    return saved.docs[0];
  });
}

/**
 * Move the page at fromIndex so it ends up at toIndex (array-splice meaning, both 0-based).
 * fromIndex may also be the page's id (safer if the screen's list could be out of date).
 * Undo: 'Move page'. Resolves with the updated document.
 */
export function movePage(docId, fromIndex, toIndex) {
  return enqueue(async () => {
    const prevDoc = await requireDoc(docId);
    const count = prevDoc.pageIds.length;
    const from = typeof fromIndex === 'string' ? prevDoc.pageIds.indexOf(fromIndex) : Math.trunc(Number(fromIndex));
    if (!(from >= 0 && from < count)) throw new Error('That page is no longer in this document.');
    const to = clamp(Math.trunc(Number(toIndex)) || 0, 0, count - 1);
    if (from === to) return prevDoc;
    const doc = { ...prevDoc, pageIds: prevDoc.pageIds.slice() };
    const [id] = doc.pageIds.splice(from, 1);
    doc.pageIds.splice(to, 0, id);
    const saved = await db.writeBatch({ docs: [doc] });
    pushDocUndo('Move page', prevDoc, {}, ['doc-changed']);
    emit('doc-changed', { docId: prevDoc.id });
    return saved.docs[0];
  });
}

/**
 * Put all pages of a document in a new order, as one change:
 *   by 'date'    – oldest first, by when each photo was taken: the EXIF date of an imported photo,
 *                  else the photo file's date, else when the page was added (for camera scans that
 *                  is when they were taken);
 *   by 'name'    – by the imported photo's file name, numbers in natural order (IMG_9 before
 *                  IMG_10, case ignored); pages without a file name (camera scans) go after the
 *                  named ones, in their current order;
 *   by 'reverse' – the current order backwards (e.g. a stack that was scanned last page first).
 * Pages that tie keep their current order. Nothing is saved when the order doesn't change.
 * options.pageIds (optional): sort only these pages among themselves; they keep the places they
 * have in the document, and every other page stays where it is (e.g. "Sort by date" offered right
 * after an import sorts just the photos that were added, not pages scanned before).
 * Undo: 'Sort pages' ('Reverse pages' for 'reverse').
 * Resolves with { doc, changed, missing, sameNames }: missing = pages that had nothing to sort by
 * (for 'name': no file name); sameNames = at least two pages have a file name and they are all the
 * SAME (some photo pickers name every photo "image.jpg"), so sorting by name can't help.
 */
export function sortPages(docId, by = 'date', options = {}) {
  return enqueue(async () => {
    if (by !== 'date' && by !== 'name' && by !== 'reverse') throw new Error('Unknown page order: ' + by);
    const prevDoc = await requireDoc(docId);
    const ids = prevDoc.pageIds.slice();
    // The places (indexes) being sorted: all of them, or only those of options.pageIds.
    const only = options && Array.isArray(options.pageIds) ? new Set(options.pageIds) : null;
    const slots = [];
    ids.forEach((id, index) => { if (!only || only.has(id)) slots.push(index); });
    const slotIds = slots.map((index) => ids[index]);
    let sorted;
    let missing = 0;
    let sameNames = false;
    if (by === 'reverse') {
      sorted = slotIds.slice().reverse();
    } else {
      const records = await db.getPages(slotIds);
      const byId = new Map(records.filter(Boolean).map((p) => [p.id, p]));
      const items = slotIds.map((id, index) => ({ id, index, key: sortKey(byId.get(id), by) }));
      const keyed = items.filter((it) => it.key != null);
      missing = items.length - keyed.length;
      sameNames = by === 'name' && keyed.length > 1 && keyed.every((it) => it.key === keyed[0].key);
      const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
      items.sort((a, b) => {
        if (a.key == null || b.key == null) return (a.key == null) - (b.key == null) || a.index - b.index;
        const c = by === 'name' ? collator.compare(a.key, b.key) : a.key - b.key;
        return c || a.index - b.index;
      });
      sorted = items.map((it) => it.id);
    }
    const order = ids.slice();
    slots.forEach((index, k) => { order[index] = sorted[k]; });
    const changed = order.some((id, i) => id !== ids[i]);
    if (!changed) return { doc: prevDoc, changed: false, missing, sameNames };
    const saved = await db.writeBatch({ docs: [{ ...prevDoc, pageIds: order }] });
    pushDocUndo(by === 'reverse' ? 'Reverse pages' : 'Sort pages', prevDoc, {}, ['doc-changed']);
    emit('doc-changed', { docId: prevDoc.id });
    return { doc: saved.docs[0], changed: true, missing, sameNames };
  });
}

/** What a page is sorted by (null = nothing to sort by). */
function sortKey(page, by) {
  if (!page) return null;
  if (by === 'name') return typeof page.sourceName === 'string' && page.sourceName ? page.sourceName : null;
  for (const v of [page.takenAt, page.fileTime, page.createdAt]) {
    if (Number.isFinite(v) && v > 0) return v;
  }
  return null;
}

/** Rename a document (spaces tidied, max 120 characters; an empty name changes nothing).
 *  Undo: 'Rename'. Resolves with the document. */
export function renameDoc(docId, name) {
  return enqueue(async () => {
    const prevDoc = await requireDoc(docId);
    const clean = cleanName(name);
    if (!clean || clean === prevDoc.name) return prevDoc;
    const saved = await db.writeBatch({ docs: [{ ...prevDoc, name: clean }] });
    // 'doc-changed' too, so an open document screen updates its title (also on undo).
    pushDocUndo('Rename', prevDoc, {}, ['docs-changed', 'doc-changed']);
    emit('docs-changed', { docId: prevDoc.id });
    emit('doc-changed', { docId: prevDoc.id });
    return saved.docs[0];
  });
}

/** Delete a document record. Its pages and images stay (undo needs them) until clean-up.
 *  Undo: 'Delete document'. */
export function removeDoc(docId) {
  return enqueue(async () => {
    const prevDoc = await db.getDoc(docId);
    if (!prevDoc) return;
    const docPages = await db.getPages(prevDoc.pageIds);
    await db.writeBatch({ deleteDocIds: [prevDoc.id] });
    pushDocUndo('Delete document', prevDoc, {
      docIds: [prevDoc.id],
      pageIds: prevDoc.pageIds.slice(),
      blobKeys: docPages.flatMap(blobKeysOf),
    }, ['docs-changed', 'doc-changed']);
    emit('docs-changed', { docId: prevDoc.id });
    emit('doc-changed', { docId: prevDoc.id });
  });
}

// ---------------------------------------------------------------------------------------------
// Reads (not queued)
// ---------------------------------------------------------------------------------------------

/** A page's stored Blob of the given kind. `page` may be a page record or a page id. */
async function pageBlob(page, kind) {
  const record = typeof page === 'string' ? await db.getPage(page) : page;
  if (!record || typeof record !== 'object') throw new Error('This page no longer exists.');
  const key = record.blobs ? record.blobs[kind] : undefined;
  let blob = key ? await db.getBlob(key) : undefined;
  if (!blob && record.id != null) {
    // The page object may be out of date (edited, and the old image cleaned up since it was
    // read): use the saved record instead.
    const fresh = await db.getPage(record.id);
    const freshKey = fresh && fresh.blobs ? fresh.blobs[kind] : undefined;
    if (freshKey && freshKey !== key) blob = await db.getBlob(freshKey);
  }
  return blob || null;
}

/** Decode the stored original photo (EXIF-correct, long edge ≤ maxSide). The caller closes it. */
export async function loadOriginalBitmap(page, maxSide = MAX_SIDE) {
  const blob = await pageBlob(page, 'original');
  if (!blob) throw new Error('The original photo of this page is missing.');
  return decodeWithTimeout(blob, maxSide);
}

/** The processed page image (JPEG Blob, file-backed – not read into memory). */
export async function getProcessedBlob(page) {
  const blob = await pageBlob(page, 'processed');
  if (!blob) throw new Error('This page\'s image is missing.');
  return blob;
}

/** The thumbnail (JPEG Blob); falls back to the processed image if there is no thumbnail. */
export async function getThumbBlob(page) {
  const blob = (await pageBlob(page, 'thumb')) || (await pageBlob(page, 'processed'));
  if (!blob) throw new Error('This page\'s image is missing.');
  return blob;
}

// ---------------------------------------------------------------------------------------------
// Tests only
// ---------------------------------------------------------------------------------------------

/** Tests only: replace the image/vision functions ({ encodeJpeg, decodeImage, processPage }) and
 *  the clean-up delay ({ gcDelayMs }). _setTestHooks(null) restores the real ones. Cancels a
 *  pending scheduled clean-up. */
export function _setTestHooks(hooks) {
  if (gcTimer) {
    clearTimeout(gcTimer);
    gcTimer = null;
  }
  const h = hooks || {};
  deps = {
    encodeJpeg: typeof h.encodeJpeg === 'function' ? h.encodeJpeg : realDeps.encodeJpeg,
    decodeImage: typeof h.decodeImage === 'function' ? h.decodeImage : realDeps.decodeImage,
    processPage: typeof h.processPage === 'function' ? h.processPage : realDeps.processPage,
  };
  gcDelayMs = Number.isFinite(h.gcDelayMs) && h.gcDelayMs >= 0 ? h.gcDelayMs : GC_DELAY_MS;
}

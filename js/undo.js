/* Pocket Scanner – undo.
 *
 * An in-memory stack of the last UNDO_DEPTH changes ("Delete page", "Rotate", ...). Entry:
 *   { label, undo: async () => void, keep: { pageIds?, blobKeys?, docIds? }, docId? }
 *   - undo() puts the saved data back exactly as it was before that change.
 *   - keep lists saved records the undo still needs (an old page record, old image blobs, the pages
 *     of a deleted document). retained() returns the union, and js/pages.js passes it to
 *     db.collectGarbage(), so the clean-up never deletes something an undo step could bring back.
 *     Values may be arrays or Sets.
 *   - docId (optional) says which document the change was about; it is passed along in the
 *     'undo-changed' event for screens that want it.
 *
 * Per-document undo: canUndo(docId), label(docId), peek(docId) and undo({ docId }) look only at the
 * steps of that document, newest first. This is safe because every step restores only its own
 * document's records (js/pages.js), so undoing document A never touches document B, and within one
 * document the order stays newest-first. A document screen must never undo another document's
 * change (it could silently delete pages the person can't see).
 *
 * Exact undo: undo({ expectSeq }) undoes only the step with that sequence number, and only if it is
 * still the newest one (of its document, when docId is given) at the moment the undo really runs
 * (inside the queue). An Undo button on a toast stores peek(docId).seq when the toast is made, so it
 * can never undo a different change that was saved in between; it resolves null instead.
 *
 * Steps leave the stack when they are undone, when the stack overflows (the oldest is dropped) or
 * on clear(). What they kept may then be garbage, so onRelease() listeners are told (js/pages.js
 * schedules a clean-up).
 *
 * Undo runs through a "runner" that js/pages.js sets to its operation queue: an undo then never
 * runs in the middle of another change, and it picks the step to undo (the newest one, of the
 * document when docId is given) at the moment it runs. That is what makes "restore exactly the
 * previous records" safe.
 *
 * The stack lives in memory only: after the app restarts there is nothing to undo.
 * Contract: docs/STAGE1-SPEC.md §4.2. Extras: size(), onRelease(fn), setRunner(fn), peek(docId),
 * and the docId / expectSeq options described above.
 */

import { UNDO_DEPTH } from './config.js';
import { emit } from './events.js';

const stack = [];                  // oldest first
const running = new Set();         // entries whose undo is running right now (still retained)
const releaseListeners = new Set();
let runner = null;                 // (task) => Promise; null = run directly
let sequence = 0;                  // push order, so a failed undo goes back in the right place

function toList(value) {
  if (value == null) return [];
  if (typeof value === 'string') return [value];
  if (typeof value[Symbol.iterator] === 'function') return Array.from(value).filter((v) => v != null);
  return [];
}

function normalizeKeep(keep) {
  const k = keep || {};
  return {
    pageIds: new Set(toList(k.pageIds)),
    blobKeys: new Set(toList(k.blobKeys)),
    docIds: new Set(toList(k.docIds)),
  };
}

function top() {
  return stack[stack.length - 1] || null;
}

/** True when a docId argument was really given (undefined = "any document"). */
function scoped(docId) {
  return docId !== undefined;
}

/** Index of the newest step (of docId, when given), or -1. */
function findIndex(docId) {
  if (!scoped(docId)) return stack.length - 1;
  for (let i = stack.length - 1; i >= 0; i--) if (stack[i].docId === docId) return i;
  return -1;
}

function find(docId) {
  const i = findIndex(docId);
  return i >= 0 ? stack[i] : null;
}

function notify() {
  const entry = top();
  emit('undo-changed', { canUndo: !!entry, label: entry ? entry.label : null, docId: entry ? entry.docId : null });
}

/** Tell listeners that these entries left the stack (their kept data may now be garbage). */
function release(entries, reason) {
  if (!entries.length) return;
  for (const fn of [...releaseListeners]) {
    try {
      fn(entries, reason);
    } catch (err) {
      console.error('Pocket Scanner: undo release listener failed', err);
    }
  }
}

/** Drop the oldest entries beyond UNDO_DEPTH and return them. */
function trim() {
  return stack.length > UNDO_DEPTH ? stack.splice(0, stack.length - UNDO_DEPTH) : [];
}

/** Add an undo step. When the stack is full the oldest step is dropped. Emits 'undo-changed'.
 *  Returns the step's sequence number. */
export function push(entry) {
  if (!entry || typeof entry.undo !== 'function') {
    throw new TypeError('undo.push needs { label, undo: async function }.');
  }
  const seq = ++sequence;
  stack.push({
    seq,
    label: typeof entry.label === 'string' && entry.label ? entry.label : 'Change',
    undo: entry.undo,
    keep: normalizeKeep(entry.keep),
    docId: entry.docId == null ? null : entry.docId,
  });
  const dropped = trim();
  notify();
  release(dropped, 'overflow');
  return seq;
}

/**
 * Undo one step and run its undo(). Resolves with its label, or null when there is nothing (left)
 * to undo. If the step's undo fails, the step goes back on the stack (its data stays protected,
 * and the person can try again) and the promise rejects.
 *
 * options (all optional):
 *   docId     – only look at this document's steps (the newest of them is undone);
 *   expectSeq – undo only if the step that would be undone has this sequence number (see peek()).
 * The step is chosen inside the queued task, so nothing can slip in between the check and the undo.
 * With no options the newest step of all is undone.
 */
export function undo(options) {
  const opts = options || {};
  const docId = opts.docId;
  const expectSeq = opts.expectSeq == null ? null : opts.expectSeq;
  const task = async () => {
    const index = findIndex(docId);
    if (index < 0) return null;
    if (expectSeq !== null && stack[index].seq !== expectSeq) return null;
    const [entry] = stack.splice(index, 1);
    running.add(entry);
    notify();
    try {
      await entry.undo();
    } catch (err) {
      running.delete(entry);
      // Put it back where it was (by push order), in case something was pushed meanwhile.
      let i = stack.length;
      while (i > 0 && stack[i - 1].seq > entry.seq) i--;
      stack.splice(i, 0, entry);
      const dropped = trim();
      notify();
      release(dropped, 'overflow');
      throw err;
    }
    running.delete(entry);
    release([entry], 'undo');
    return entry.label;
  };
  try {
    return Promise.resolve(runner ? runner(task) : task());
  } catch (err) {
    return Promise.reject(err);
  }
}

/** Is there anything to undo (for docId, when given)? */
export function canUndo(docId) {
  return findIndex(docId) >= 0;
}

/** Label of the newest step (of docId, when given), e.g. "Delete page", or null. */
export function label(docId) {
  const entry = find(docId);
  return entry ? entry.label : null;
}

/** The newest step (of docId, when given) as { seq, label, docId }, or null. Pass seq to
 *  undo({ expectSeq }) to undo exactly that step later. */
export function peek(docId) {
  const entry = find(docId);
  return entry ? { seq: entry.seq, label: entry.label, docId: entry.docId } : null;
}

/** Number of steps on the stack. */
export function size() {
  return stack.length;
}

/** Union of the keep sets of all steps (including one whose undo is running right now). */
export function retained() {
  const out = { pageIds: new Set(), blobKeys: new Set(), docIds: new Set() };
  for (const entry of [...stack, ...running]) {
    for (const id of entry.keep.pageIds) out.pageIds.add(id);
    for (const key of entry.keep.blobKeys) out.blobKeys.add(key);
    for (const id of entry.keep.docIds) out.docIds.add(id);
  }
  return out;
}

/**
 * Forget one step without running it. Used when nothing can reach a step any more, e.g. a deleted
 * document whose only Undo (its toast) has gone: dropping it lets the clean-up free its pages, so
 * "delete old scans" really frees space. Emits 'undo-changed'. Returns true if the step was there.
 */
export function drop(seq) {
  const index = stack.findIndex((entry) => entry.seq === seq);
  if (index < 0) return false;
  const [entry] = stack.splice(index, 1);
  notify();
  release([entry], 'drop');
  return true;
}

/**
 * Forget every step of one document without running them, e.g. once a deleted document can no longer
 * be brought back: its older steps (Rotate, Edit page, Delete page…) keep pages and images stored but
 * nothing can reach them any more. Emits 'undo-changed' once. Returns how many steps were dropped.
 */
export function dropDoc(docId) {
  if (docId == null) return 0;
  const dropped = [];
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i].docId === docId) dropped.unshift(...stack.splice(i, 1));
  }
  if (!dropped.length) return 0;
  notify();
  release(dropped, 'drop');
  return dropped.length;
}

/** Forget every step. Emits 'undo-changed'. */
export function clear() {
  const dropped = stack.splice(0, stack.length);
  notify();
  release(dropped, 'clear');
}

/** Listen for steps leaving the stack: fn(entries, reason) with reason 'undo' | 'overflow' | 'clear' | 'drop'.
 *  Returns a function that removes the listener. */
export function onRelease(fn) {
  if (typeof fn !== 'function') throw new TypeError('onRelease needs a function.');
  releaseListeners.add(fn);
  return () => releaseListeners.delete(fn);
}

/** Set how undo steps are run: fn(task) must run task() (e.g. in a queue) and return its promise.
 *  js/pages.js sets its operation queue here. Pass null to run steps directly. */
export function setRunner(fn) {
  runner = typeof fn === 'function' ? fn : null;
}

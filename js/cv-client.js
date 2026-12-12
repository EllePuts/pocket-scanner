/* Pocket Scanner – main-thread side of the OpenCV engine (page detection, perspective correction,
 * filters). The work itself runs in one background worker (js/cv-worker.js + js/cv-core.js) so the
 * screen never freezes; it is shut down while nothing needs it (see Memory). See docs/STAGE1-SPEC.md §6.1.
 *
 * Robustness rules:
 *  - Every call has a time limit. A worker that errors, times out or reports a fatal problem (e.g. out
 *    of memory) is thrown away; the next call starts a fresh one (which also frees its memory).
 *  - Calls are queued and run one at a time, and a call's time limit starts only when the worker
 *    actually begins it. (Otherwise a 3 s live-frame limit could expire while the worker is busy
 *    saving a page – and killing the worker would lose that page.)
 *  - Live camera frames jump the queue, and a frame that had to wait too long is skipped: the camera
 *    has moved on and a fresh frame is better.
 *  - Time limits pause while the app is in the background (iPhone suspends it; that is not a hang).
 *  - Pictures passed in are never closed or transferred: the worker always gets a copy.
 *
 * Memory (the engine holds 130–200 MB while it is loaded, in the same process as the page):
 *  - An engine with nothing to do for IDLE_STOP_MS is shut down. The next call starts a fresh one
 *    (a few seconds); the camera keeps it busy while it is open.
 *  - OpenCV's memory only ever grows (128 → 256 → 512 MB …). An idle engine whose memory grew is
 *    replaced at once, which gives the extra memory back.
 *  - freeMemory() lets a screen ask for the memory before a memory-hungry step (making or sharing a
 *    big PDF). It never stops work that is in progress.
 *  These planned stops are not errors: they don't count as restarts or show up as the last error.
 */

import {
  DETECT_STILL_SIDE, MAX_SIDE, PROCESSED_QUALITY, DEFAULT_FILTER, PREVIEW_SIDE, PREVIEW_SOURCE_SIDE,
  THUMB_SIDE, THUMB_QUALITY,
} from './config.js';
import * as images from './images.js';
import { pausableTimer } from './timers.js';

const WORKER_URL = new URL('./cv-worker.js', import.meta.url);

/** Time limits (ms). The engine start limit is long while the 11 MB file may still be downloading,
 *  and shortened once the worker reports that the file has arrived. */
const LIMITS = {
  load: 300000,
  loadAfterScript: 60000,
  detectFrame: 3000,
  detectImage: 20000,
  preview: 20000,
  setPreviewSource: 20000,
  process: 90000,
  clearPreview: 5000,
};
const STALE_FRAME_MS = 500;   // a live frame that waited longer than this is skipped
const LOAD_RETRY_MS = 4000;   // after a failed start, live frames wait this long before trying again
// OpenCV starts with a 128 MB heap and grows it in steps (256, 512, 1024 MB) but never gives memory
// back. An idle engine above the starting size is replaced, which frees the growth at once.
const HEAP_RECYCLE_MB = 128;
// No calls and nothing waiting for this long (visible time; the clock pauses while the app is in
// the background): the engine is shut down to give its memory back.
const IDLE_STOP_MS = 90000;

/** Time limit that counts only while the app is visible (js/timers.js). */
const makeTimer = pausableTimer;

// ---------------------------------------------------------------------------------------------
// The worker ("engine")
// ---------------------------------------------------------------------------------------------
let engine = null;        // { worker, gen, loading, loaded, dead, caps, version, heapMB, previewSourceId, loadEntry }
let generation = 0;
let restarts = 0;          // fresh engines after a crash or time-out (planned stops don't count)
let plannedStops = 0;      // engines shut down on purpose (idle, memory, freeMemory, terminate)
let lastStopPlanned = true;
let lastStopReason = null; // why the last planned stop happened (diagnostics)
let nextId = 0;
const pending = new Map(); // id → { eng, cmd, resolve, reject, timer }
let lastLoadError = null;
let lastLoadFailedAt = 0;
let lastError = null;
let idleTimer = null;      // shuts an idle engine down (pausable, see IDLE_STOP_MS)
let stopWanted = false;    // freeMemory() asked while the engine was busy: stop when it is idle

function startEngine() {
  const eng = {
    worker: new Worker(WORKER_URL), gen: ++generation, loading: null, loaded: false, dead: false,
    caps: {}, version: '', heapMB: 0, previewSourceId: 0, loadEntry: null,
  };
  if (eng.gen > 1 && !lastStopPlanned) restarts++;
  eng.worker.addEventListener('message', (e) => onWorkerMessage(eng, e));
  eng.worker.addEventListener('error', (e) => {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    kill(eng, new Error('The scanner engine stopped unexpectedly' + (e && e.message ? ' (' + e.message + ')' : '') + '. Try again.'));
  });
  eng.worker.addEventListener('messageerror', () => kill(eng, new Error('The scanner engine sent a reply that could not be read. Try again.')));
  engine = eng;
  return eng;
}

/** Throws a worker away and fails everything it was doing. planned: a deliberate stop, not an error. */
function kill(eng, err, planned = false) {
  if (!eng || eng.dead) return;
  eng.dead = true;
  eng.planned = planned;
  lastStopPlanned = planned;
  if (planned) {
    plannedStops++;
    lastStopReason = err ? err.message : 'stopped';
  } else {
    lastError = err ? err.message : 'stopped';
  }
  try { eng.worker.terminate(); } catch (e) { /* already gone */ }
  if (engine === eng) {
    engine = null;
    clearIdleTimer();
  }
  for (const [id, p] of [...pending]) {
    if (p.eng !== eng) continue;
    pending.delete(id);
    p.timer.clear();
    p.reject(err);
  }
}

/** Shuts an engine down on purpose (only ever called when nothing is waiting for it). */
function retire(eng, why) {
  kill(eng, new Error(why), true);
}

// ---------------------------------------------------------------------------------------------
// Giving memory back while nothing needs the engine
// ---------------------------------------------------------------------------------------------

/** Nothing queued, nothing running, no reply awaited (the start-up load counts as awaited). */
function isIdle() {
  return !queue.length && !running && pending.size === 0;
}

function clearIdleTimer() {
  if (idleTimer) { idleTimer.clear(); idleTimer = null; }
}

/** Called whenever the engine may just have become idle (a job or the start-up load finished). */
function onMaybeIdle() {
  const eng = engine;
  if (!eng || eng.dead || !eng.loaded || !isIdle()) return;
  if (stopWanted) {
    stopWanted = false;
    retire(eng, 'Engine stopped to free memory');
    return;
  }
  if (eng.heapMB > HEAP_RECYCLE_MB) {
    retire(eng, 'Engine restarted to free memory');
    return;
  }
  clearIdleTimer();
  idleTimer = makeTimer(IDLE_STOP_MS, () => {
    idleTimer = null;
    // Re-checked here: a call may have arrived since (that also clears this timer).
    if (engine === eng && !eng.dead && isIdle()) retire(eng, 'Engine stopped after a quiet spell');
  });
}

/** A call is coming: the engine is needed, so no idle stop and no pending freeMemory() wish. */
function engineWanted() {
  stopWanted = false;
  clearIdleTimer();
}

function onWorkerMessage(eng, e) {
  const msg = e.data || {};
  if (msg.type === 'script-loaded') {
    if (eng.loadEntry) eng.loadEntry.timer.reset(LIMITS.loadAfterScript);
    return;
  }
  const p = pending.get(msg.id);
  if (!p) return;
  pending.delete(msg.id);
  p.timer.clear();
  if (typeof msg.heapMB === 'number') eng.heapMB = msg.heapMB;
  if (msg.ok) {
    p.resolve(msg.result);
  } else {
    const err = new Error(msg.error || 'The scanner engine failed. Try again.');
    if (msg.code) err.code = msg.code;
    if (msg.fatal) { err.fatal = true; kill(eng, err); }
    p.reject(err);
  }
}

function timeoutError(cmd) {
  const err = new Error(cmd === 'load'
    ? 'The scanner engine took too long to start. Check your connection and try again.'
    : 'The scanner took too long. Try again.');
  err.code = 'timeout';
  return err;
}

/** Sends one command; its time limit starts now. A time-out kills the worker. */
function send(eng, cmd, payload, transfer, ms) {
  return new Promise((resolve, reject) => {
    if (!eng || eng.dead) { reject(new Error('The scanner engine stopped. Try again.')); return; }
    const id = ++nextId;
    const p = { eng, cmd, resolve, reject, timer: null };
    p.timer = makeTimer(ms, () => kill(eng, timeoutError(cmd)));
    pending.set(id, p);
    try {
      eng.worker.postMessage(Object.assign({ id, cmd }, payload), transfer || []);
    } catch (err) {
      pending.delete(id);
      p.timer.clear();
      reject(err);
    }
  });
}

/** The running, loaded engine (starting one if needed). */
function ensureEngine({ forFrame = false } = {}) {
  if (engine && engine.loaded && !engine.dead) return Promise.resolve(engine);
  if (engine && engine.loading && !engine.dead) return engine.loading;
  // Don't restart the 11 MB engine for every camera frame after it just failed.
  if (forFrame && lastLoadError && Date.now() - lastLoadFailedAt < LOAD_RETRY_MS) return Promise.reject(lastLoadError);
  const eng = startEngine();
  eng.loading = new Promise((resolve, reject) => {
    const id = ++nextId;
    const p = { eng, cmd: 'load', resolve, reject, timer: null };
    p.timer = makeTimer(LIMITS.load, () => kill(eng, timeoutError('load')));
    eng.loadEntry = p;
    pending.set(id, p);
    try {
      eng.worker.postMessage({ id, cmd: 'load' });
    } catch (err) {
      kill(eng, err);
    }
  }).then((res) => {
    eng.loaded = true;
    eng.loadEntry = null;
    eng.caps = (res && res.caps) || {};
    eng.version = (res && res.version) || '';
    if (typeof (res && res.heapMB) === 'number') eng.heapMB = res.heapMB;
    lastLoadError = null;
    // A warm-up with no call behind it: start the idle clock (after the callers waiting for the
    // load have had their turn, so a job that is about to use the engine counts as busy).
    setTimeout(onMaybeIdle, 0);
    return eng;
  }, (err) => {
    eng.loadEntry = null;
    if (!eng.planned) { // a deliberate stop during the load is not a failed start
      lastLoadError = err;
      lastLoadFailedAt = Date.now();
    }
    kill(eng, err);
    throw err;
  });
  return eng.loading;
}

// ---------------------------------------------------------------------------------------------
// Job queue: one job at a time in the worker
// ---------------------------------------------------------------------------------------------
const queue = [];
let running = null;
let framesInFlight = 0;

function enqueue(job, front = false) {
  engineWanted();
  return new Promise((resolve, reject) => {
    job.resolve = resolve;
    job.reject = reject;
    job.enqueuedAt = performance.now();
    if (front) {
      job.front = true;
      let i = 0;
      while (i < queue.length && queue[i].front) i++;
      queue.splice(i, 0, job);
    } else {
      queue.push(job);
    }
    pump();
  });
}

/** Takes a job out of the queue before it started (returns false if it already started). */
function dequeue(job) {
  const i = queue.indexOf(job);
  if (i < 0) return false;
  queue.splice(i, 1);
  setTimeout(onMaybeIdle, 0); // that may have been the last thing waiting
  return true;
}

async function pump() {
  if (running || !queue.length) return;
  const job = queue.shift();
  running = job;
  job.started = true;
  try {
    job.resolve(await job.run());
  } catch (err) {
    job.reject(err);
  } finally {
    if (job.cleanup) { try { job.cleanup(); } catch (e) { /* ignore */ } }
    running = null;
    onMaybeIdle(); // recycle a grown engine / start the idle clock when nothing else is waiting
    pump();
  }
}

// ---------------------------------------------------------------------------------------------
// Picture helpers
// ---------------------------------------------------------------------------------------------
function closeBitmap(b) {
  try { if (b && typeof b.close === 'function') b.close(); } catch (e) { /* already closed */ }
}

function makeCanvas(w, h) {
  if (typeof OffscreenCanvas === 'function') {
    try { return new OffscreenCanvas(w, h); } catch (e) { /* fall through */ }
  }
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function releaseCanvas(c) {
  try { c.width = 0; c.height = 0; } catch (e) { /* ignore */ }
}

function fitSize(w, h, maxSide) {
  const s = maxSide > 0 ? Math.min(1, maxSide / Math.max(w, h)) : 1;
  return [Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s))];
}

/** Pixels of a picture, downscaled to ≤ maxSide (local fallback for images.imageDataFromSource). */
function drawToImageData(source, maxSide) {
  const [w, h] = fitSize(source.width || source.videoWidth, source.height || source.videoHeight, maxSide);
  const c = makeCanvas(w, h);
  try {
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, w, h);
    return ctx.getImageData(0, 0, w, h);
  } finally {
    releaseCanvas(c);
  }
}

/** A NEW bitmap ≤ maxSide (the input is untouched). createImageBitmap's resize options are fast but
 *  not reliable on every browser, so the result size is verified, with a canvas as the fallback. */
async function scaledCopy(bitmap, maxSide) {
  const [w, h] = fitSize(bitmap.width, bitmap.height, maxSide);
  if (w === bitmap.width && h === bitmap.height) return createImageBitmap(bitmap);
  try {
    const r = await createImageBitmap(bitmap, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high' });
    if (r.width === w && r.height === h) return r;
    closeBitmap(r);
  } catch (e) { /* use the canvas */ }
  const c = makeCanvas(w, h);
  try {
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, w, h);
    return await createImageBitmap(c);
  } finally {
    releaseCanvas(c);
  }
}

/**
 * Packs a bitmap for the worker: transferred as-is when the worker can read pictures (OffscreenCanvas),
 * otherwise as raw pixels drawn here. `bitmap` must be our own copy: it is transferred or closed.
 */
function packPicture(eng, bitmap, maxSide) {
  if (eng.caps && eng.caps.offscreen) return { payload: { bitmap }, transfer: [bitmap] };
  try {
    const img = drawToImageData(bitmap, maxSide);
    return { payload: { image: { width: img.width, height: img.height, data: img.data } }, transfer: [img.data.buffer] };
  } finally {
    closeBitmap(bitmap);
  }
}

/** JPEG from raw pixels (when the worker can't encode). */
async function encodeImageData(img, quality) {
  const imageData = new ImageData(img.data, img.width, img.height);
  const c = makeCanvas(img.width, img.height);
  try {
    c.getContext('2d').putImageData(imageData, 0, 0);
    if (typeof c.convertToBlob === 'function') return await c.convertToBlob({ type: 'image/jpeg', quality });
    return await new Promise((resolve, reject) => {
      c.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not save the picture. Try again.'))), 'image/jpeg', quality);
    });
  } finally {
    releaseCanvas(c);
  }
}

async function pictureFromResult(r) {
  if (!r) return null;
  if (r.bitmap) return r.bitmap;
  if (r.image) return createImageBitmap(new ImageData(r.image.data, r.image.width, r.image.height));
  return null;
}

// ---------------------------------------------------------------------------------------------
// Public API (docs/STAGE1-SPEC.md §6.1)
// ---------------------------------------------------------------------------------------------

/** Starts the worker and loads OpenCV in the background. */
export function warmUp() {
  engineWanted(); // someone is about to use it: forget an earlier freeMemory() wish
  return ensureEngine().then(() => {
    onMaybeIdle(); // (re)start the idle clock from now
    return undefined;
  });
}

/**
 * Gives the engine's memory back (about 130–200 MB) before a memory-hungry step such as making or
 * sharing a big PDF. Work in progress is never stopped: if the engine is busy (e.g. a batch of
 * scans is still being saved), it stops as soon as it is idle, unless a new call arrives first.
 * The next call starts a fresh engine. Returns true if no engine is running any more.
 */
export function freeMemory() {
  const eng = engine;
  if (!eng || eng.dead) return true;
  if (eng.loaded && isIdle()) {
    stopWanted = false;
    retire(eng, 'Engine stopped to free memory');
    return true;
  }
  stopWanted = true; // checked when the current job (or the start-up load) finishes
  clearIdleTimer();
  return false;
}

/** True while a live-frame detection is in flight: the camera skips frames meanwhile. */
export function isBusy() {
  return framesInFlight > 0;
}

/**
 * Finds the page in a small live camera frame (DETECT_FRAME_SIDE). Transfers imageData.data.buffer
 * (the ImageData is unusable afterwards). Resolves { corners | null, score, ms } (ms = round trip).
 */
export function detectFrame(imageData) {
  if (!imageData || !imageData.data || !imageData.data.byteLength) {
    return Promise.resolve({ corners: null, score: 0, ms: 0 });
  }
  framesInFlight++;
  const job = {
    run: async () => {
      if (performance.now() - job.enqueuedAt > STALE_FRAME_MS) return { corners: null, score: 0, ms: 0, skipped: true };
      const eng = await ensureEngine({ forFrame: true });
      const t0 = performance.now();
      const { width, height, data } = imageData;
      const r = await send(eng, 'detect', { image: { width, height, data }, thorough: false }, [data.buffer], LIMITS.detectFrame);
      return { corners: r.corners || null, score: r.score || 0, ms: Math.round(performance.now() - t0) };
    },
  };
  return enqueue(job, true).finally(() => { framesInFlight--; });
}

/**
 * Finds the page in a still photo, using a downscaled copy (≤ maxSide) made here; the bitmap is
 * untouched. Tries every strategy. Resolves { corners | null, score }.
 */
export async function detectImage(bitmap, { maxSide = DETECT_STILL_SIDE } = {}) {
  if (!bitmap) throw new Error('No picture to check');
  let img = null;
  if (typeof images.imageDataFromSource === 'function') {
    try { img = await images.imageDataFromSource(bitmap, maxSide); } catch (e) { img = null; }
  }
  if (!img || !img.data || !(img.width > 0)) img = drawToImageData(bitmap, maxSide);
  return enqueue({
    run: async () => {
      const eng = await ensureEngine();
      const r = await send(eng, 'detect', { image: { width: img.width, height: img.height, data: img.data }, thorough: true },
        [img.data.buffer], LIMITS.detectImage);
      return { corners: r.corners || null, score: r.score || 0 };
    },
  });
}

/**
 * Perspective correction + filter + brightness/contrast + rotation of a full-size page, encoded as
 * JPEG (+ thumbnail). The worker gets a copy of the bitmap; the caller's bitmap is untouched.
 * Resolves { processed: Blob, thumb?: Blob, outW, outH }.
 */
export async function processPage({
  bitmap, corners, rotation = 0, filter = DEFAULT_FILTER, brightness = 0, contrast = 0,
  maxSide = MAX_SIDE, quality = PROCESSED_QUALITY, thumb = true,
} = {}) {
  if (!bitmap) throw new Error('No picture to process');
  const copy = await createImageBitmap(bitmap); // snapshot now, so the caller may close theirs any time
  return enqueue({
    run: async () => {
      const eng = await ensureEngine();
      const pic = packPicture(eng, copy, 0);
      const r = await send(eng, 'process', Object.assign({
        corners, rotation: Number(rotation) || 0, filter: filter || DEFAULT_FILTER,
        brightness: Number(brightness) || 0, contrast: Number(contrast) || 0,
        maxSide, quality, thumb: !!thumb, thumbSide: THUMB_SIDE, thumbQuality: THUMB_QUALITY,
      }, pic.payload), pic.transfer, LIMITS.process);
      const out = { processed: r.processed || null, outW: r.outW, outH: r.outH };
      if (!out.processed && r.processedImage) out.processed = await encodeImageData(r.processedImage, quality);
      if (thumb) {
        out.thumb = r.thumb || (r.thumbImage ? await encodeImageData(r.thumbImage, THUMB_QUALITY) : undefined);
      }
      if (!out.processed) throw new Error('Could not save the page. Try again.');
      return out;
    },
    cleanup: () => closeBitmap(copy), // no-op once transferred
  });
}

// ----- previews -----
let previewSource = null;  // { bitmap: our own ≤ PREVIEW_SOURCE_SIDE copy, id } – re-sent after a restart
let previewSourceSeq = 0;
let waitingPreview = null; // a preview job that has not started yet (replaced by newer calls)

async function sendPreviewSource(eng, src) {
  const dup = await createImageBitmap(src.bitmap); // the worker gets its own copy; ours stays
  const pic = packPicture(eng, dup, PREVIEW_SOURCE_SIDE);
  try {
    await send(eng, 'setPreviewSource', Object.assign({ maxSide: PREVIEW_SOURCE_SIDE, sourceId: src.id }, pic.payload),
      pic.transfer, LIMITS.setPreviewSource);
  } finally {
    closeBitmap(dup);
  }
  eng.previewSourceId = src.id;
}

/** Gives the worker a ≤ PREVIEW_SOURCE_SIDE copy of the original for fast previews. */
export async function setPreviewSource(bitmap) {
  if (!bitmap) throw new Error('No picture to preview');
  const copy = await scaledCopy(bitmap, PREVIEW_SOURCE_SIDE);
  if (previewSource) closeBitmap(previewSource.bitmap);
  const src = { bitmap: copy, id: ++previewSourceSeq };
  previewSource = src;
  await enqueue({
    run: async () => {
      if (previewSource !== src) return; // replaced or cleared meanwhile
      const eng = await ensureEngine();
      await sendPreviewSource(eng, src);
    },
  });
}

/**
 * Preview of the page with the given settings, from the cached source. Resolves an ImageBitmap (the
 * caller closes it). Latest wins: a call that has not started yet when a newer one arrives resolves
 * with null. (One already running in the worker still delivers its picture.)
 */
export function preview({ corners, rotation = 0, filter = DEFAULT_FILTER, brightness = 0, contrast = 0, side = PREVIEW_SIDE } = {}) {
  if (waitingPreview && !waitingPreview.started && dequeue(waitingPreview)) waitingPreview.resolve(null);
  const job = {
    run: async () => {
      if (waitingPreview === job) waitingPreview = null;
      const src = previewSource;
      if (!src) throw new Error('No picture to preview');
      const eng = await ensureEngine();
      if (eng.previewSourceId !== src.id) await sendPreviewSource(eng, src);
      const params = {
        corners, rotation: Number(rotation) || 0, filter: filter || DEFAULT_FILTER,
        brightness: Number(brightness) || 0, contrast: Number(contrast) || 0, side,
      };
      let r;
      try {
        r = await send(eng, 'preview', params, [], LIMITS.preview);
      } catch (err) {
        if (err.code !== 'no-source' || eng.dead) throw err;
        await sendPreviewSource(eng, src); // the worker lost it: send again, once
        r = await send(eng, 'preview', params, [], LIMITS.preview);
      }
      return pictureFromResult(r);
    },
  };
  waitingPreview = job;
  return enqueue(job);
}

/** Drops the preview source (here and in the worker). Call when leaving the filter screen. */
export function clearPreviewSource() {
  if (waitingPreview && !waitingPreview.started && dequeue(waitingPreview)) waitingPreview.resolve(null);
  waitingPreview = null;
  if (previewSource) { closeBitmap(previewSource.bitmap); previewSource = null; }
  const eng = engine;
  if (eng && eng.loaded && !eng.dead && eng.previewSourceId) {
    enqueue({
      run: async () => {
        if (eng.dead || engine !== eng || previewSource) return; // gone, or a new source arrived meanwhile
        await send(eng, 'clearPreview', {}, [], LIMITS.clearPreview);
        eng.previewSourceId = 0;
      },
    }).catch(() => { /* not important */ });
  }
}

// ----- diagnostics / tests -----

/** Engine state for diagnostics. */
export function getStatus() {
  const eng = engine;
  return {
    running: !!eng && !eng.dead,
    loaded: !!eng && eng.loaded && !eng.dead,
    version: eng ? eng.version : '',
    heapMB: eng ? eng.heapMB : 0,
    caps: eng ? eng.caps : {},
    restarts,
    stops: plannedStops,
    lastStop: lastStopReason,
    queued: queue.length + (running ? 1 : 0),
    lastError,
  };
}

/** Stops the worker now, failing anything it was doing (tests; screens use freeMemory()). The next
 *  call starts a fresh one. */
export function terminate() {
  stopWanted = false;
  if (engine) kill(engine, new Error('Engine stopped'), true);
}

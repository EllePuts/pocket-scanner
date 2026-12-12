/* Pocket Scanner – OpenCV worker. Page detection, perspective correction, filters and JPEG encoding run
 * here, in the background, so the screen never freezes. The image algorithms themselves live in
 * cv-core.js (shared with the Node unit tests); this file loads OpenCV, moves pixels in and out, keeps
 * the preview cache and encodes JPEGs. The page talks to it only through js/cv-client.js.
 *
 * Messages in:  { id, cmd, ...args }
 * Messages out: { id, ok: true, result, heapMB } or { id, ok: false, error, fatal }
 *               plus once while starting: { type: 'script-loaded' } (the 11 MB engine file has arrived,
 *               so the page can switch to a shorter time limit for the rest of the start-up).
 * `fatal: true` means OpenCV is broken or out of memory: the page should throw this worker away and
 * start a fresh one (a new worker also gets a fresh, small memory heap).
 *
 * Commands:
 *  load                                   → { loadMs, version, caps, heapMB }
 *  selfTest                               → { loadMs, testMs, corners, version }   (system check page)
 *  detect { image: {width,height,data}, thorough } → { corners | null, score, ms, strategy }
 *  process { bitmap | image, corners, rotation, filter, brightness, contrast, maxSide, quality,
 *            thumb, thumbSide, thumbQuality }
 *          → { processed: Blob, thumb?: Blob, outW, outH, ms }  or, without OffscreenCanvas.convertToBlob,
 *            { processedImage: {width,height,data}, thumbImage?, outW, outH, ms } for the page to encode
 *  setPreviewSource { bitmap | image, maxSide, sourceId } → { width, height, sourceId }
 *  preview { corners, rotation, filter, brightness, contrast, side } → { bitmap } or { image } (fallback)
 *  clearPreview                           → {}
 * Images arrive as a transferred ImageBitmap ({ bitmap }, needs OffscreenCanvas here) or raw RGBA
 * pixels ({ image }); `caps` from `load` tells the page which one this browser supports.
 */
'use strict';

// The algorithms. Loaded first (small), so a broken file is reported clearly instead of as a hang.
let coreError = null;
try {
  importScripts('cv-core.js');
} catch (err) {
  coreError = err;
}

/** What this browser's workers can do with pictures (decided once). */
const CAPS = (() => {
  const caps = { offscreen: false, convertToBlob: false, transferToImageBitmap: false };
  try {
    if (typeof OffscreenCanvas === 'function') {
      const c = new OffscreenCanvas(1, 1);
      caps.offscreen = !!c.getContext('2d');
      caps.convertToBlob = typeof c.convertToBlob === 'function';
      caps.transferToImageBitmap = typeof c.transferToImageBitmap === 'function';
    }
  } catch (e) { /* no OffscreenCanvas in workers (older Safari): the page sends raw pixels instead */ }
  return caps;
})();

let cvPromise = null;
let broken = false;      // OpenCV aborted (e.g. out of memory): every later reply says fatal
let version = '';

function loadOpenCV() {
  if (cvPromise) return cvPromise;
  cvPromise = new Promise((resolve, reject) => {
    const t0 = performance.now();
    if (coreError) {
      reject(new Error('Could not load the scanner code: ' + describe(coreError)));
      return;
    }
    try {
      importScripts('../vendor/opencv/opencv.js');
    } catch (err) {
      reject(new Error('Could not load OpenCV: ' + describe(err)));
      return;
    }
    // Tell the page the big file has arrived, so it can switch to a shorter time limit.
    self.postMessage({ type: 'script-loaded' });
    const finish = (cv) => {
      self.cv = cv;
      try {
        const m = /OpenCV\s+(\d+\.\d+\.\d+)/.exec(cv.getBuildInformation());
        if (m) version = m[1];
      } catch (e) { /* not critical */ }
      // Wrap in an object: the OpenCV module is "thenable" and would confuse resolve().
      resolve({ cv, loadMs: Math.round(performance.now() - t0) });
    };
    const c = self.cv;
    if (!c) { reject(new Error('OpenCV did not start')); return; }
    // Without this, a failed start (e.g. not enough memory) would leave us waiting forever. It also
    // fires if OpenCV aborts later; then this worker is unusable.
    c.onAbort = (what) => {
      broken = true;
      reject(new Error('OpenCV failed to start: ' + what));
    };
    if (typeof c.then === 'function') c.then((m) => finish(m));
    else if (c.Mat) finish(c);
    else c.onRuntimeInitialized = () => finish(c);
  });
  // Don't remember a failure: the next attempt should try again from scratch.
  cvPromise.catch(() => { cvPromise = null; });
  return cvPromise;
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

function describe(err) {
  if (typeof err === 'number' && self.cv && self.PSCore) return self.PSCore.errorMessage(self.cv, err);
  return String((err && err.message) || err);
}

/** Out of memory or a broken engine: the page must replace this worker. */
function isFatal(err, message) {
  if (broken) return true;
  if (err && (err.name === 'RangeError' || (typeof WebAssembly === 'object' && err instanceof WebAssembly.RuntimeError))) return true;
  return /abort|out of memory|failed to allocate|insufficient memory|memory access out of bounds|unreachable/i.test(message);
}

function heapMB() {
  try { return self.cv && self.cv.HEAPU8 ? Math.round(self.cv.HEAPU8.length / 1048576) : 0; } catch (e) { return 0; }
}

function safeDelete(m) {
  try { if (m && !(m.isDeleted && m.isDeleted())) m.delete(); } catch (e) { /* already freed */ }
}

function freeCanvas(canvas) {
  try { canvas.width = 0; canvas.height = 0; } catch (e) { /* ignore */ }
}

/**
 * RGBA Mat from an incoming picture, at most maxSide on the long edge (0 = full size).
 *  { bitmap }: ImageBitmap (closed here, always)   { image: { width, height, data } }: raw RGBA pixels
 */
function matFromInput(cv, msg, maxSide) {
  if (msg.bitmap) {
    const bmp = msg.bitmap;
    try {
      if (!CAPS.offscreen) throw new Error('This browser can\'t read pictures in the background');
      const s = maxSide > 0 ? Math.min(1, maxSide / Math.max(bmp.width, bmp.height)) : 1;
      const w = Math.max(1, Math.round(bmp.width * s)), h = Math.max(1, Math.round(bmp.height * s));
      const canvas = new OffscreenCanvas(w, h);
      try {
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (s < 1) { ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high'; }
        ctx.drawImage(bmp, 0, 0, w, h);
        bmp.close(); // the pixels are in the canvas now; free the picture before the next copy
        return cv.matFromImageData(ctx.getImageData(0, 0, w, h));
      } finally {
        freeCanvas(canvas);
      }
    } finally {
      try { bmp.close(); } catch (e) { /* already closed */ }
    }
  }
  const img = msg.image;
  if (!img || !(img.width > 0) || !(img.height > 0) || !img.data || img.data.length !== img.width * img.height * 4) {
    throw new Error('No usable picture was sent');
  }
  const mat = new cv.Mat(img.height, img.width, cv.CV_8UC4);
  try {
    mat.data.set(img.data);
    if (maxSide > 0 && Math.max(img.width, img.height) > maxSide) {
      const small = self.PSCore.resizeToMax(cv, mat, maxSide, cv.INTER_AREA);
      mat.delete();
      return small;
    }
    return mat;
  } catch (err) {
    safeDelete(mat);
    throw err;
  }
}

/** ImageData over a Mat's pixels without copying (it points into OpenCV's heap: use it at once and
 *  never transfer it). Falls back to a copy if the browser refuses such a view. */
function imageDataView(cv, mat) {
  if (mat.type() !== cv.CV_8UC4 || !mat.isContinuous()) throw new Error('Expected a continuous RGBA picture');
  const d = mat.data;
  const view = new Uint8ClampedArray(d.buffer, d.byteOffset, mat.rows * mat.cols * 4);
  try {
    return new ImageData(view, mat.cols, mat.rows);
  } catch (e) {
    return new ImageData(new Uint8ClampedArray(view), mat.cols, mat.rows);
  }
}

/** Starts JPEG encoding of an RGBA Mat. The pixels are copied into the canvas synchronously, so the
 *  caller may delete the Mat as soon as this returns. */
function encodeJpegStart(cv, mat, quality) {
  const canvas = new OffscreenCanvas(mat.cols, mat.rows);
  try {
    canvas.getContext('2d').putImageData(imageDataView(cv, mat), 0, 0);
  } catch (err) {
    freeCanvas(canvas);
    throw err;
  }
  return canvas.convertToBlob({ type: 'image/jpeg', quality }).finally(() => freeCanvas(canvas));
}

/** Plain copy of an RGBA Mat's pixels (safe to transfer, unlike a view into OpenCV's heap). */
function copyImage(mat) {
  return { width: mat.cols, height: mat.rows, data: new Uint8ClampedArray(mat.data) };
}

/** RGBA Mat → ImageBitmap (preferred) or raw pixels for the page to turn into one. */
function toPicture(cv, mat) {
  if (CAPS.transferToImageBitmap) {
    const canvas = new OffscreenCanvas(mat.cols, mat.rows);
    try {
      canvas.getContext('2d').putImageData(imageDataView(cv, mat), 0, 0);
      return { bitmap: canvas.transferToImageBitmap() };
    } finally {
      freeCanvas(canvas);
    }
  }
  return { image: copyImage(mat) };
}

// ---------------------------------------------------------------------------------------------
// Preview cache: the source picture (≤ 1600 px) plus the last warp and the last filter "base", so
// moving a slider only redoes the cheap brightness/contrast (+ threshold) step.
// ---------------------------------------------------------------------------------------------
const preview = { src: null, sourceId: 0, warpKey: '', warped: null, baseKey: '', base: null };

function clearPreviewCache(includingSource) {
  safeDelete(preview.base); preview.base = null; preview.baseKey = '';
  safeDelete(preview.warped); preview.warped = null; preview.warpKey = '';
  if (includingSource) { safeDelete(preview.src); preview.src = null; preview.sourceId = 0; }
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

async function cmdLoad() {
  const { loadMs } = await loadOpenCV();
  return { loadMs, version, caps: CAPS, heapMB: heapMB() };
}

/** Quick self-test for the system check page: draw a white "page" on black and find its 4 corners. */
async function cmdSelfTest() {
  const { cv, loadMs } = await loadOpenCV();
  const t0 = performance.now();
  const toDelete = [];
  const track = (m) => { toDelete.push(m); return m; };
  try {
    const img = track(new cv.Mat(300, 240, cv.CV_8UC1, new cv.Scalar(0)));
    // A slightly tilted quadrilateral, like a photographed page.
    const pts = track(cv.matFromArray(4, 1, cv.CV_32SC2, [40, 30, 200, 50, 210, 270, 30, 250]));
    const poly = track(new cv.MatVector());
    poly.push_back(pts);
    cv.fillPoly(img, poly, new cv.Scalar(255));
    let corners = 0;
    if (self.PSCore) {
      const r = self.PSCore.detectDocument(cv, img, {});
      corners = r.corners ? 4 : 0;
    } else {
      const blurred = track(new cv.Mat());
      cv.GaussianBlur(img, blurred, new cv.Size(5, 5), 0);
      const edges = track(new cv.Mat());
      cv.Canny(blurred, edges, 50, 150);
      const contours = track(new cv.MatVector());
      const hierarchy = track(new cv.Mat());
      cv.findContours(edges, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
      for (let i = 0; i < contours.size(); i++) {
        const cnt = contours.get(i);
        const approx = new cv.Mat();
        cv.approxPolyDP(cnt, approx, 0.02 * cv.arcLength(cnt, true), true);
        if (approx.rows === 4) corners = 4;
        approx.delete();
        cnt.delete();
      }
    }
    return { loadMs, testMs: Math.round(performance.now() - t0), corners, version };
  } finally {
    toDelete.forEach(safeDelete);
  }
}

async function cmdDetect(msg) {
  const { cv } = await loadOpenCV();
  const img = msg.image;
  if (!img || !(img.width > 0) || !(img.height > 0) || !img.data || img.data.length !== img.width * img.height * 4) {
    throw new Error('No usable picture was sent');
  }
  const mat = new cv.Mat(img.height, img.width, cv.CV_8UC4);
  try {
    mat.data.set(img.data);
    const r = self.PSCore.detectDocument(cv, mat, { thorough: !!msg.thorough });
    return { corners: r.corners, score: r.score, ms: r.ms, strategy: r.strategy };
  } finally {
    mat.delete();
  }
}

async function cmdProcess(msg) {
  const { cv } = await loadOpenCV();
  const t0 = performance.now();
  const quality = clampQuality(msg.quality, 0.9);
  let src = null, out = null, thumb = null;
  try {
    src = matFromInput(cv, msg, 0);
    // consumeSource: the full-size original is freed right after the warp (saves ~30 MB at 3200 px).
    const r = self.PSCore.processPage(cv, src, {
      corners: msg.corners,
      rotation: msg.rotation,
      filter: msg.filter,
      brightness: msg.brightness,
      contrast: msg.contrast,
      maxSide: msg.maxSide,
      interpolation: 'cubic',
      consumeSource: true,
    });
    src = null;
    out = r.mat;
    const result = { outW: out.cols, outH: out.rows, method: r.method, ms: 0 };
    if (msg.thumb) {
      thumb = self.PSCore.resizeToMax(cv, out, msg.thumbSide > 0 ? msg.thumbSide : 360, cv.INTER_AREA);
      if (thumb === out) thumb = out.clone(); // tiny page: the thumbnail is the page itself
    }
    if (CAPS.convertToBlob) {
      const processedP = encodeJpegStart(cv, out, quality);
      out.delete(); out = null;
      let thumbP = null;
      if (thumb) {
        thumbP = encodeJpegStart(cv, thumb, clampQuality(msg.thumbQuality, 0.8));
        thumb.delete(); thumb = null;
      }
      result.processed = await processedP;
      if (thumbP) result.thumb = await thumbP;
    } else {
      // No encoder in workers here: hand back the pixels; the page encodes them.
      result.processedImage = copyImage(out);
      out.delete(); out = null;
      if (thumb) { result.thumbImage = copyImage(thumb); thumb.delete(); thumb = null; }
    }
    result.ms = Math.round(performance.now() - t0);
    return result;
  } finally {
    safeDelete(src); safeDelete(out); safeDelete(thumb);
  }
}

async function cmdSetPreviewSource(msg) {
  const { cv } = await loadOpenCV();
  clearPreviewCache(true);
  const mat = matFromInput(cv, msg, msg.maxSide > 0 ? msg.maxSide : 1600);
  preview.src = mat;
  preview.sourceId = msg.sourceId || 0;
  return { width: mat.cols, height: mat.rows, sourceId: preview.sourceId };
}

async function cmdPreview(msg) {
  const { cv } = await loadOpenCV();
  if (!preview.src) {
    const err = new Error('No preview picture');
    err.code = 'no-source';
    throw err;
  }
  const core = self.PSCore;
  const corners = core.sanitizeCorners(msg.corners);
  const side = msg.side > 0 ? Math.round(msg.side) : 1200;
  const filter = core.FILTER_IDS.includes(msg.filter) ? msg.filter : 'original';
  const warpKey = corners.map((p) => p[0].toFixed(5) + ',' + p[1].toFixed(5)).join(';') + '@' + side;
  if (preview.warpKey !== warpKey) {
    clearPreviewCache(false);
    const W = preview.src.cols, H = preview.src.rows;
    const px = corners.map(([x, y]) => [x * W - 0.5, y * H - 0.5]);
    const size = core.computeOutputSize(px, W, H, side);
    preview.warped = core.warpQuad(cv, preview.src, px, size.width, size.height, cv.INTER_LINEAR);
    preview.warpKey = warpKey;
  }
  const baseKey = warpKey + '|' + filter;
  if (preview.baseKey !== baseKey) {
    safeDelete(preview.base); preview.base = null; preview.baseKey = '';
    preview.base = core.filterBase(cv, preview.warped, filter);
    preview.baseKey = baseKey;
  }
  let out = core.filterFinish(cv, preview.base, filter, msg.brightness, msg.contrast, false);
  try {
    const rotated = core.rotateMat(cv, out, msg.rotation);
    if (rotated !== out) { out.delete(); out = rotated; }
    return toPicture(cv, out);
  } finally {
    safeDelete(out);
  }
}

async function cmdClearPreview() {
  clearPreviewCache(true);
  return {};
}

function clampQuality(q, fallback) {
  const v = Number(q);
  return v > 0 && v <= 1 ? v : fallback;
}

const handlers = {
  load: cmdLoad,
  selfTest: cmdSelfTest,
  detect: cmdDetect,
  process: cmdProcess,
  setPreviewSource: cmdSetPreviewSource,
  preview: cmdPreview,
  clearPreview: cmdClearPreview,
};

/** Transferable parts of a result (pictures and pixel copies – never OpenCV's own heap). */
function transferList(result) {
  const list = [];
  if (!result) return list;
  if (result.bitmap) list.push(result.bitmap);
  for (const key of ['image', 'processedImage', 'thumbImage']) {
    if (result[key] && result[key].data && result[key].data.buffer) list.push(result[key].data.buffer);
  }
  return list;
}

function reply(message, transfer) {
  try {
    self.postMessage(message, transfer || []);
  } catch (err) {
    try {
      self.postMessage({ id: message.id, ok: false, error: 'Could not send the result back: ' + describe(err), fatal: false });
    } catch (e) { /* nothing more we can do */ }
  }
}

async function handleMessage(e) {
  const data = e.data || {};
  const { id, cmd } = data;
  try {
    const handler = handlers[cmd];
    if (!handler) throw new Error('Unknown command: ' + cmd);
    const result = await handler(data);
    reply({ id, ok: true, result, heapMB: heapMB() }, transferList(result));
  } catch (err) {
    const message = describe(err);
    reply({ id, ok: false, error: message, code: (err && err.code) || undefined, fatal: isFatal(err, message), heapMB: heapMB() });
  } finally {
    // A picture we were sent but never drew (e.g. an error came first) must still be freed.
    if (data.bitmap && typeof data.bitmap.close === 'function') {
      try { data.bitmap.close(); } catch (err) { /* already closed */ }
    }
  }
}

// Never let an exception escape: every message gets exactly one reply.
self.onmessage = (e) => {
  handleMessage(e).catch((err) => {
    try { self.postMessage({ id: e.data && e.data.id, ok: false, error: describe(err), fatal: true }); } catch (e2) { /* ignore */ }
  });
};

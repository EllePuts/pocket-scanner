/* Image helpers for Pocket Scanner (main thread). See docs/STAGE1-SPEC.md §5.1.
 *
 * - decodeImage: opens a photo the right way up (EXIF orientation) and shrinks it so the long edge
 *   is at most MAX_SIDE. iPhone photos are 12–48 MP, and one decoded at full size takes 48–190 MB,
 *   which can get the page killed. So we first read the size from the file header (a few KB, no
 *   decoding), ask the browser to decode and shrink in one step, and CHECK the result, because some
 *   engines ignore the resize options or apply them before rotating. If that fails we decode at full
 *   size and shrink on a canvas in halving steps (one big jump skips pixels and makes text jagged),
 *   freeing the big copy as soon as the first step is drawn.
 * - scaleBitmap / rotateBitmap: always return a NEW ImageBitmap; the input is never touched.
 * - encodeJpeg: OffscreenCanvas.convertToBlob when available, else canvas.toBlob. Transparent areas
 *   become white: JPEG has no transparency and black corners would look broken on a document.
 * - imageDataFromSource: small frames for edge detection; reuses ONE canvas (willReadFrequently).
 * - bitmapFromVideo: copies the current camera frame.
 *
 * Memory rules (§0): every temporary canvas is released (width = height = 0), every temporary
 * ImageBitmap is closed and every object URL is revoked, also when something fails. Canvases stay
 * under 16.7 MP because iOS Safari refuses (or silently blanks) bigger ones.
 */

import { MAX_SIDE, DETECT_FRAME_SIDE } from './config.js';
import { pausableTimer, withTimeout as visibleTimeout } from './timers.js';

/** iOS Safari's per-canvas limit (4096 × 4096 pixels). */
const MAX_CANVAS_PIXELS = 16777216;
/** One decode/encode step may take this long before we give up, so an import can never hang.
 *  Only visible time counts: iPhone freezes the app in the background, which is not a hang. */
const STEP_TIMEOUT_MS = 60000;
/** How much of a file we read at a time while looking for the JPEG size and EXIF orientation. */
const HEADER_CHUNK = 65536;

// ---------------------------------------------------------------------------------------------
// Errors (plain English: they may end up in a toast)
// ---------------------------------------------------------------------------------------------

function friendlyError(code, message, cause) {
  const err = new Error(message);
  err.code = code;
  if (cause) err.cause = cause;
  return err;
}
const decodeError = (cause) => friendlyError('decode',
  "Couldn't open this picture. It may be damaged, or in a format this phone can't read.", cause);
const memoryError = (cause) => friendlyError('memory',
  'Not enough memory for this picture. Close other apps and try again.', cause);
const goneError = () => friendlyError('gone', 'This picture is no longer available. Please try again.');
const timeoutError = () => friendlyError('timeout', 'This picture took too long to process. Please try again.');

/** Keep errors we already explained; wrap anything else (DOMException etc.) as a memory problem. */
const asFriendly = (err, wrap = memoryError) => (err && err.code && typeof err.code === 'string' ? err : wrap(err));

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

/** Runs fn only the first time (used for "free this" callbacks that several paths may call). */
function once(fn) {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    try { fn(); } catch (e) { /* already freed */ }
  };
}

/** Closes an ImageBitmap that arrived after we stopped waiting for it, so it doesn't leak. */
function closeLate(value) {
  if (value && typeof value.close === 'function') {
    try { value.close(); } catch (e) { /* ignore */ }
  }
}

/** Rejects after ms of visible time (js/timers.js). If the real result arrives later, onLate(result)
 *  can free it. */
function withTimeout(promise, ms, onLate) {
  return visibleTimeout(promise, ms, { makeError: timeoutError, onLate });
}

/** Pixel size of anything we can draw. */
function sourceSize(source) {
  if (!source) return { width: 0, height: 0 };
  if (typeof source.videoWidth === 'number') return { width: source.videoWidth, height: source.videoHeight };
  if (typeof source.naturalWidth === 'number') return { width: source.naturalWidth, height: source.naturalHeight };
  if (typeof source.displayWidth === 'number') return { width: source.displayWidth, height: source.displayHeight }; // VideoFrame
  return { width: source.width || 0, height: source.height || 0 }; // ImageBitmap, canvases, ImageData
}

function isCanvas(source) {
  return (typeof OffscreenCanvas !== 'undefined' && source instanceof OffscreenCanvas) ||
    (typeof HTMLCanvasElement !== 'undefined' && source instanceof HTMLCanvasElement);
}

/** <img> and <video> are drawn with a normal canvas: the long-proven path on iPhone. */
function isElementSource(source) {
  return (typeof HTMLImageElement !== 'undefined' && source instanceof HTMLImageElement) ||
    (typeof HTMLVideoElement !== 'undefined' && source instanceof HTMLVideoElement);
}

let offscreenOk = null;
/** OffscreenCanvas with a working 2D context and convertToBlob (Safari 16.4+, Chrome). */
function offscreenSupported() {
  if (offscreenOk === null) {
    offscreenOk = false;
    try {
      if (typeof OffscreenCanvas === 'function') {
        const probe = new OffscreenCanvas(1, 1);
        offscreenOk = !!probe.getContext('2d') && typeof probe.convertToBlob === 'function';
        releaseCanvas(probe);
      }
    } catch (e) {
      offscreenOk = false;
    }
  }
  return offscreenOk;
}

function createCanvas(width, height, dom = false) {
  if (!dom && offscreenSupported()) return new OffscreenCanvas(width, height);
  if (typeof document === 'undefined') {
    if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(width, height);
    throw memoryError();
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

/** iOS returns null instead of a context when canvas memory runs out. */
function context2d(canvas, options) {
  const ctx = options ? canvas.getContext('2d', options) : canvas.getContext('2d');
  if (!ctx) {
    releaseCanvas(canvas);
    throw memoryError();
  }
  return ctx;
}

function smooth(ctx, quality = 'high') {
  ctx.imageSmoothingEnabled = true;
  if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = quality;
}

/**
 * Size that fits inside maxSide (never enlarges) and stays under the canvas pixel limit.
 * maxSide null/0/Infinity = no side limit.
 */
function fitSize(width, height, maxSide) {
  const limit = Number.isFinite(maxSide) && maxSide > 0 ? maxSide : Infinity;
  let scale = Math.min(1, limit / Math.max(width, height));
  if (width * height * scale * scale > MAX_CANVAS_PIXELS) scale = Math.sqrt(MAX_CANVAS_PIXELS / (width * height));
  if (scale >= 1) return { width, height, scaled: false };
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    scaled: true,
  };
}

/** The browser may round differently by a pixel; anything more means it did something else. */
function sameSize(bitmap, width, height) {
  return Math.abs(bitmap.width - width) <= 1 && Math.abs(bitmap.height - height) <= 1;
}

/**
 * Draws source (sw×sh) onto a new canvas of tw×th and returns that canvas (the caller releases it).
 * Big reductions go in halving steps for quality. onSourceDone runs right after the source has been
 * drawn for the first time, so a huge source can be freed before the remaining steps.
 */
function resample(source, sw, sh, tw, th, { dom = false, background = null, onSourceDone = null } = {}) {
  let current = source;
  let cw = sw;
  let ch = sh;
  let temp = null; // the intermediate canvas we own
  let sourceDone = false;
  const doneWithSource = () => {
    if (sourceDone) return;
    sourceDone = true;
    if (onSourceDone) onSourceDone();
  };
  try {
    while (cw / 2 >= tw && ch / 2 >= th) {
      let nw = Math.max(tw, Math.round(cw / 2));
      let nh = Math.max(th, Math.round(ch / 2));
      if (nw * nh > MAX_CANVAS_PIXELS) {
        // A first step this big would be refused by iOS: take a bigger jump instead.
        const f = Math.sqrt(MAX_CANVAS_PIXELS / (nw * nh));
        nw = Math.max(tw, Math.floor(nw * f));
        nh = Math.max(th, Math.floor(nh * f));
      }
      const step = createCanvas(nw, nh, dom);
      const ctx = context2d(step);
      smooth(ctx);
      ctx.drawImage(current, 0, 0, nw, nh);
      if (temp) releaseCanvas(temp);
      else doneWithSource();
      temp = step;
      current = step;
      cw = nw;
      ch = nh;
    }
    const out = createCanvas(tw, th, dom);
    const ctx = context2d(out);
    if (background) {
      ctx.fillStyle = background;
      ctx.fillRect(0, 0, tw, th);
    }
    smooth(ctx);
    try {
      ctx.drawImage(current, 0, 0, tw, th);
    } catch (err) {
      releaseCanvas(out);
      throw err;
    }
    return out;
  } finally {
    if (temp) releaseCanvas(temp);
    doneWithSource();
  }
}

async function canvasToBitmap(canvas) {
  try {
    return await withTimeout(createImageBitmap(canvas), STEP_TIMEOUT_MS, closeLate);
  } catch (err) {
    throw asFriendly(err);
  } finally {
    releaseCanvas(canvas);
  }
}

/** createImageBitmap that never throws: returns { bitmap } or { bitmap: null, error }. */
async function tryBitmap(source, options) {
  if (typeof createImageBitmap !== 'function') {
    return { bitmap: null, error: new TypeError('createImageBitmap is not available') };
  }
  try {
    const pending = options ? createImageBitmap(source, options) : createImageBitmap(source);
    return { bitmap: await withTimeout(pending, STEP_TIMEOUT_MS, closeLate), error: null };
  } catch (error) {
    return { bitmap: null, error };
  }
}

async function copyBitmap(source) {
  const { bitmap, error } = await tryBitmap(source);
  if (!bitmap) throw asFriendly(error);
  return bitmap;
}

// ---------------------------------------------------------------------------------------------
// File headers: size + EXIF orientation without decoding the picture
// ---------------------------------------------------------------------------------------------

/** EXIF orientation from an APP1 segment payload ("Exif\0\0" + TIFF), or 0 if there is none. */
function exifOrientation(bytes, start, length) {
  const end = Math.min(bytes.length, start + length);
  if (end - start < 14) return 0;
  // "Exif\0\0"
  if (bytes[start] !== 0x45 || bytes[start + 1] !== 0x78 || bytes[start + 2] !== 0x69 ||
      bytes[start + 3] !== 0x66 || bytes[start + 4] !== 0 || bytes[start + 5] !== 0) return 0;
  const tiff = start + 6;
  const little = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49; // "II"
  const big = bytes[tiff] === 0x4d && bytes[tiff + 1] === 0x4d; // "MM"
  if (!little && !big) return 0;
  const r16 = (o) => (little ? bytes[o] | (bytes[o + 1] << 8) : (bytes[o] << 8) | bytes[o + 1]);
  const r32 = (o) => (little
    ? (bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16) | (bytes[o + 3] << 24)) >>> 0
    : ((bytes[o] << 24) | (bytes[o + 1] << 16) | (bytes[o + 2] << 8) | bytes[o + 3]) >>> 0);
  if (tiff + 8 > end || r16(tiff + 2) !== 42) return 0;
  const ifd = tiff + r32(tiff + 4);
  if (ifd + 2 > end) return 0;
  const count = r16(ifd);
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > end) return 0;
    if (r16(entry) === 0x0112) { // Orientation
      const type = r16(entry + 2);
      const value = type === 3 ? r16(entry + 8) : type === 4 ? r32(entry + 8) : 0;
      return value >= 1 && value <= 8 ? value : 0;
    }
  }
  return 0;
}

/** Walks the JPEG segments up to the frame header (SOFn). Reads the file in small slices. */
async function readJpegInfo(blob) {
  let base = 0;
  let bytes = new Uint8Array(await blob.slice(0, HEADER_CHUNK * 2).arrayBuffer());
  // Makes sure bytes [offset, offset + length) are loaded. False when the file is too short.
  const ensure = async (offset, length) => {
    if (offset >= base && offset + length <= base + bytes.length) return true;
    if (offset + length > blob.size) return false;
    base = offset;
    bytes = new Uint8Array(await blob.slice(offset, offset + Math.max(length, HEADER_CHUNK)).arrayBuffer());
    return bytes.length >= length;
  };
  const u8 = (o) => bytes[o - base];
  const u16 = (o) => (bytes[o - base] << 8) | bytes[o - base + 1];

  let orientation = 1;
  let pos = 2; // after SOI (FFD8)
  for (let guard = 0; guard < 2000; guard++) {
    if (!(await ensure(pos, 4))) return null;
    if (u8(pos) !== 0xff) return null; // lost sync: not a JPEG we understand
    const marker = u8(pos + 1);
    if (marker === 0xff) { pos += 1; continue; } // fill byte
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { pos += 2; continue; } // no length
    if (marker === 0xd9 || marker === 0xda) return null; // image data started before any frame header
    const length = u16(pos + 2);
    if (length < 2) return null;
    if (marker === 0xe1 && orientation === 1) {
      if (await ensure(pos + 4, length - 2)) orientation = exifOrientation(bytes, pos + 4 - base, length - 2) || 1;
    } else if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (!(await ensure(pos + 4, 5))) return null;
      const rawHeight = u16(pos + 5);
      const rawWidth = u16(pos + 7);
      if (!rawWidth || !rawHeight) return null;
      const swap = orientation >= 5; // 5–8 are turned by 90°
      return {
        type: 'image/jpeg',
        width: swap ? rawHeight : rawWidth,
        height: swap ? rawWidth : rawHeight,
        rawWidth,
        rawHeight,
        orientation,
      };
    }
    pos += 2 + length;
  }
  return null;
}

/**
 * Reads the picture size from the file header without decoding it.
 * Returns { type, width, height, orientation } with width/height AFTER EXIF orientation (JPEG),
 * or null for formats we don't parse (HEIC, AVIF, …) or damaged files.
 * Extra helper (not in the spec), exported because it is cheap and handy.
 */
export async function readImageInfo(blob) {
  if (!blob || typeof blob.slice !== 'function' || !blob.size) return null;
  const head = new Uint8Array(await blob.slice(0, 32).arrayBuffer());
  const be32 = (o) => ((head[o] << 24) | (head[o + 1] << 16) | (head[o + 2] << 8) | head[o + 3]) >>> 0;
  const le16 = (o) => head[o] | (head[o + 1] << 8);
  const le24 = (o) => head[o] | (head[o + 1] << 8) | (head[o + 2] << 16);
  const ascii = (o, n) => String.fromCharCode(...head.subarray(o, o + n));
  const result = (type, width, height) => (width > 0 && height > 0 ? { type, width, height, orientation: 1 } : null);

  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return readJpegInfo(blob);
  if (head.length >= 24 && head[0] === 0x89 && ascii(1, 3) === 'PNG' && ascii(12, 4) === 'IHDR') {
    return result('image/png', be32(16), be32(20));
  }
  if (head.length >= 10 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) {
    return result('image/gif', le16(6), le16(8));
  }
  if (head.length >= 30 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
    const chunk = ascii(12, 4);
    if (chunk === 'VP8 ' && head[23] === 0x9d && head[24] === 0x01 && head[25] === 0x2a) {
      return result('image/webp', le16(26) & 0x3fff, le16(28) & 0x3fff);
    }
    if (chunk === 'VP8L' && head[20] === 0x2f) {
      const bits = (head[21] | (head[22] << 8) | (head[23] << 16) | (head[24] << 24)) >>> 0;
      return result('image/webp', (bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    if (chunk === 'VP8X') return result('image/webp', le24(24) + 1, le24(27) + 1);
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Full-size decoding (fallback path)
// ---------------------------------------------------------------------------------------------

/** Loads a picture into an <img> (which always applies EXIF orientation in Safari 13.1+). */
function loadImageElement(blob) {
  return new Promise((resolve, reject) => {
    if (typeof Image === 'undefined' || typeof URL === 'undefined') { reject(decodeError()); return; }
    const url = URL.createObjectURL(blob);
    const img = new Image();
    let settled = false;
    const release = once(() => {
      img.removeAttribute('src');
      URL.revokeObjectURL(url);
    });
    const timer = pausableTimer(STEP_TIMEOUT_MS, () => fail(timeoutError()));
    function cleanup() {
      timer.clear();
      img.removeEventListener('load', onLoad);
      img.removeEventListener('error', onError);
    }
    function fail(err) {
      if (settled) return;
      settled = true;
      cleanup();
      release();
      reject(err || decodeError());
    }
    function onError() { fail(decodeError()); }
    function onLoad() {
      const finish = () => {
        if (settled) return;
        if (!img.naturalWidth || !img.naturalHeight) { fail(decodeError()); return; }
        settled = true;
        cleanup();
        resolve({ element: img, width: img.naturalWidth, height: img.naturalHeight, release });
      };
      // decode() makes sure the pixels are ready before we draw them; if it complains we still try.
      if (typeof img.decode === 'function') img.decode().then(finish, finish);
      else finish();
    }
    img.addEventListener('load', onLoad);
    img.addEventListener('error', onError);
    img.decoding = 'async';
    img.src = url;
  });
}

/**
 * Decodes at full size, EXIF-oriented. Returns { source, bitmap|null, width, height, isElement,
 * release } where release() frees the decoded pixels (safe to call more than once).
 */
async function decodeFull(blob, info) {
  let { bitmap, error } = await tryBitmap(blob, { imageOrientation: 'from-image' });
  // Engines that don't know the 'from-image' value throw a TypeError: try without the option.
  if (!bitmap && error && error.name === 'TypeError') ({ bitmap } = await tryBitmap(blob));
  if (bitmap) {
    const sideways = info && info.orientation >= 5 && bitmap.width !== bitmap.height &&
      bitmap.width === info.height && bitmap.height === info.width;
    if (!sideways) {
      const bmp = bitmap;
      return { source: bmp, bitmap: bmp, width: bmp.width, height: bmp.height, isElement: false, release: once(() => bmp.close()) };
    }
    // The engine ignored the EXIF orientation; an <img> applies it.
    bitmap.close();
  }
  const img = await loadImageElement(blob);
  return { source: img.element, bitmap: null, width: img.width, height: img.height, isElement: true, release: img.release };
}

// ---------------------------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------------------------

/**
 * Decodes a photo (Blob/File) into an ImageBitmap, the right way up, with the long edge ≤ maxSide.
 * maxSide null/0/invalid means MAX_SIDE (keeps memory safe for 48 MP photos).
 * Throws an Error with .code 'decode' | 'memory' | 'timeout' and a plain-English message.
 */
export async function decodeImage(blob, maxSide = MAX_SIDE) {
  if (!blob || typeof blob.size !== 'number' || typeof blob.slice !== 'function') throw decodeError();
  if (blob.size === 0) throw friendlyError('decode', 'This file is empty.');
  const limit = Number.isFinite(maxSide) && maxSide > 0 ? maxSide : MAX_SIDE;

  let info = null;
  try { info = await readImageInfo(blob); } catch (e) { info = null; }
  const isJpeg = !!info && info.type === 'image/jpeg';

  // 1) JPEG that needs shrinking: let the browser decode + shrink in one go (least memory),
  //    then check it really produced the size we asked for.
  if (isJpeg) {
    const target = fitSize(info.width, info.height, limit);
    if (target.scaled) {
      const { bitmap } = await tryBitmap(blob, {
        imageOrientation: 'from-image',
        resizeWidth: target.width,
        resizeHeight: target.height,
        resizeQuality: 'high',
      });
      if (bitmap) {
        if (sameSize(bitmap, target.width, target.height)) return bitmap;
        bitmap.close(); // ignored or misapplied the options: do it ourselves below
      }
    }
  }

  // 2) Decode at full size, then shrink on a canvas. Formats that may be transparent (PNG, GIF,
  //    WebP, unknown) are put on white so transparent areas don't turn black later.
  let full;
  try {
    full = await decodeFull(blob, info);
  } catch (err) {
    throw asFriendly(err, decodeError);
  }
  let handedOver = false;
  try {
    const target = fitSize(full.width, full.height, limit);
    if (!target.scaled && full.bitmap && isJpeg) {
      handedOver = true;
      return full.bitmap;
    }
    const canvas = resample(full.source, full.width, full.height, target.width, target.height, {
      dom: full.isElement,
      background: isJpeg ? null : '#ffffff',
      onSourceDone: full.release, // free the big decoded copy as early as possible
    });
    return await canvasToBitmap(canvas);
  } catch (err) {
    throw asFriendly(err);
  } finally {
    if (!handedOver) full.release();
  }
}

/** Returns a NEW ImageBitmap whose long edge is ≤ maxSide (a plain copy if it already fits). */
export async function scaleBitmap(bitmap, maxSide) {
  const { width, height } = sourceSize(bitmap);
  if (!width || !height) throw goneError();
  const target = fitSize(width, height, maxSide);
  if (!target.scaled) return copyBitmap(bitmap);
  const { bitmap: resized } = await tryBitmap(bitmap, {
    resizeWidth: target.width,
    resizeHeight: target.height,
    resizeQuality: 'high',
  });
  if (resized) {
    if (sameSize(resized, target.width, target.height)) return resized;
    resized.close();
  }
  try {
    return await canvasToBitmap(resample(bitmap, width, height, target.width, target.height, { dom: isElementSource(bitmap) }));
  } catch (err) {
    throw asFriendly(err);
  }
}

/** Returns a NEW ImageBitmap turned clockwise by 90, 180 or 270 degrees (other values round to the nearest quarter turn). */
export async function rotateBitmap(bitmap, degrees) {
  const { width: w, height: h } = sourceSize(bitmap);
  if (!w || !h) throw goneError();
  const n = Number(degrees);
  if (!Number.isFinite(n)) throw new TypeError('Rotation must be 0, 90, 180 or 270 degrees.');
  const turn = (((Math.round(n / 90) * 90) % 360) + 360) % 360;
  if (turn === 0) return copyBitmap(bitmap);
  const swap = turn === 90 || turn === 270;
  const canvas = createCanvas(swap ? h : w, swap ? w : h, isElementSource(bitmap));
  try {
    const ctx = context2d(canvas);
    ctx.imageSmoothingEnabled = false; // exact quarter turns: pixels map 1:1
    // Exact integer matrices (ctx.rotate(Math.PI / 2) leaves tiny rounding errors that can blur).
    if (turn === 90) ctx.setTransform(0, 1, -1, 0, h, 0);
    else if (turn === 180) ctx.setTransform(-1, 0, 0, -1, w, h);
    else ctx.setTransform(0, -1, 1, 0, 0, w);
    ctx.drawImage(bitmap, 0, 0, w, h);
  } catch (err) {
    releaseCanvas(canvas);
    throw asFriendly(err);
  }
  return canvasToBitmap(canvas);
}

async function canvasToJpeg(canvas, quality) {
  let blob;
  try {
    if (typeof canvas.convertToBlob === 'function') {
      blob = await withTimeout(canvas.convertToBlob({ type: 'image/jpeg', quality }), STEP_TIMEOUT_MS);
    } else {
      blob = await withTimeout(new Promise((resolve, reject) => {
        canvas.toBlob((b) => (b ? resolve(b) : reject(memoryError())), 'image/jpeg', quality);
      }), STEP_TIMEOUT_MS);
    }
  } catch (err) {
    throw asFriendly(err);
  }
  if (!blob || !blob.size) throw memoryError();
  return blob;
}

/**
 * Encodes source (ImageBitmap | HTMLCanvasElement | OffscreenCanvas | HTMLVideoElement | <img>) as
 * JPEG, shrunk to maxSide if given. Returns { blob, width, height }. A canvas that already has the
 * right size is encoded directly (no copy); otherwise a temporary canvas is used and freed.
 */
export async function encodeJpeg(source, quality, maxSide = null) {
  const q = Number.isFinite(quality) ? Math.min(1, Math.max(0.05, quality)) : 0.9;
  const { width: sw, height: sh } = sourceSize(source);
  if (!sw || !sh) throw goneError();
  const target = fitSize(sw, sh, maxSide);
  if (!target.scaled && isCanvas(source)) {
    return { blob: await canvasToJpeg(source, q), width: sw, height: sh };
  }
  let canvas;
  try {
    canvas = resample(source, sw, sh, target.width, target.height, {
      dom: isElementSource(source),
      background: '#ffffff', // JPEG has no transparency: white, not black
    });
  } catch (err) {
    throw asFriendly(err);
  }
  try {
    const blob = await canvasToJpeg(canvas, q);
    return { blob, width: target.width, height: target.height };
  } finally {
    releaseCanvas(canvas);
  }
}

let scratch = null;
let scratchCtx = null;

/**
 * Small RGBA frame for edge detection (long edge ≤ maxSide, never enlarged). Synchronous; reuses
 * one canvas created with willReadFrequently so repeated reads stay fast.
 * Returns null while the source has no pixels yet (e.g. a video that hasn't started).
 */
export function imageDataFromSource(source, maxSide = DETECT_FRAME_SIDE) {
  const { width: sw, height: sh } = sourceSize(source);
  if (!sw || !sh) return null;
  const target = fitSize(sw, sh, Number.isFinite(maxSide) && maxSide > 0 ? maxSide : DETECT_FRAME_SIDE);
  if (!scratch) {
    // A normal canvas: every source type (including live <video>) can be drawn onto it.
    scratch = typeof document !== 'undefined' ? document.createElement('canvas') : new OffscreenCanvas(1, 1);
    scratchCtx = null;
  }
  if (scratch.width !== target.width || scratch.height !== target.height) {
    scratch.width = target.width;
    scratch.height = target.height;
  }
  if (!scratchCtx) scratchCtx = scratch.getContext('2d', { willReadFrequently: true });
  if (!scratchCtx) throw memoryError();
  // Resizing a canvas resets its settings, so set smoothing every time. Live frames use 'medium'
  // (fast enough at 10–15 frames a second); stills get 'high'.
  smooth(scratchCtx, typeof HTMLVideoElement !== 'undefined' && source instanceof HTMLVideoElement ? 'medium' : 'high');
  scratchCtx.drawImage(source, 0, 0, target.width, target.height);
  return scratchCtx.getImageData(0, 0, target.width, target.height);
}

/** Copies the current video frame (full size) into a new ImageBitmap. */
export async function bitmapFromVideo(video) {
  const width = video && video.videoWidth;
  const height = video && video.videoHeight;
  if (!width || !height) throw friendlyError('not-ready', 'The camera is not ready yet. Try again in a moment.');
  // A normal canvas: the proven way to copy camera frames on iPhone (createImageBitmap(video)
  // has returned black frames for camera streams on some iOS versions).
  const canvas = createCanvas(width, height, true);
  try {
    context2d(canvas).drawImage(video, 0, 0, width, height);
  } catch (err) {
    releaseCanvas(canvas);
    throw asFriendly(err);
  }
  return canvasToBitmap(canvas);
}

/** Frees a canvas's pixel memory right away (iOS only reclaims it lazily otherwise). */
export function releaseCanvas(canvas) {
  if (!canvas) return;
  try {
    canvas.width = 0;
    canvas.height = 0;
  } catch (e) {
    /* detached or transferred canvas: nothing to free */
  }
}

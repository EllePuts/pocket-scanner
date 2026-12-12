/* Camera service (no UI): opens the back camera into a <video>, takes photos and grabs small frames
 * for live edge detection. The camera screen (js/camera-view.js) is its only user.
 *
 * Why it works this way (iPhone Safari, Home Screen web app):
 * - The <video> must be muted + playsinline + autoplay or iPhone won't play the camera inline. The
 *   `muted` *property* is set too: the attribute alone doesn't mute a video element made in JS.
 * - Only one camera stream at a time: on iPhone a second getUserMedia() silently mutes the first one,
 *   so start() always stops the previous stream first.
 * - start() can be overtaken by stop() (the user leaves while the permission prompt is up, or the app
 *   goes to the background). A generation counter makes sure a late stream is stopped at once instead
 *   of keeping the camera (and its green dot) on.
 * - Full-resolution stills come from ImageCapture.takePhoto() (12 MP on iPhone 13). It can hang and it
 *   can switch the flashlight off, so it gets an 8 s time limit (then a video frame is used instead),
 *   and the flashlight is switched back on afterwards. The limit counts only while the app is visible
 *   (js/timers.js): iPhone freezes a web app in the background, and a photo frozen half-way is not a
 *   hang. After a hang, or two failures in a row (a good photo starts the count again; a failure
 *   because the camera was stopped meanwhile doesn't count), we stop trying it for the rest of the
 *   session – not just for this stream: Single mode starts a new stream for every page, so a
 *   per-stream flag would cost 8 s on every page. It is tried again after a reload, or when
 *   "Sharpest photos" was seen switched off and is on again (capture() is told each time).
 * - Photos are decoded with their EXIF orientation and scaled to <= MAX_SIDE so memory stays bounded.
 *   iPhone sometimes delivers the photo in sensor orientation (landscape) while the preview is
 *   portrait, so a photo whose orientation differs from the video's is turned 90° clockwise to match
 *   what the user saw.
 *
 * API (docs/STAGE1-SPEC.md §7.1):
 *   setStreamFactory(fn)            tests only: fn() -> Promise<MediaStream> replaces getUserMedia
 *   start(video) -> { width, height, torch, fullRes }
 *   stop()
 *   setTorch(on) -> Promise<boolean>   (the flashlight state afterwards: true = on)
 *   capture({ fullRes = true }) -> Promise<ImageBitmap>   (caller owns and closes it)
 *   frameForDetection(maxSide = DETECT_FRAME_SIDE) -> ImageData | null
 *   isRunning() -> boolean
 * Errors thrown by start() carry .code: 'denied' | 'notfound' | 'busy' | 'insecure' | 'unknown', or
 * 'aborted' when stop() (or a newer start()) cancelled it: callers simply ignore that one.
 */

import { MAX_SIDE, DETECT_FRAME_SIDE } from './config.js';
import * as images from './images.js';
import { withTimeout } from './timers.js';

const TAKE_PHOTO_TIMEOUT_MS = 8000;     // spec: then fall back to a video frame
const VIDEO_READY_TIMEOUT_MS = 10000;   // first frame after the permission was granted
const TORCH_REAPPLY_DELAY_MS = 600;     // the photo pipeline can switch the light off a moment later

const ERROR_MESSAGES = {
  denied: 'Camera access is blocked.',
  notfound: 'No camera was found.',
  busy: 'The camera is being used by another app.',
  insecure: 'The camera only works over a secure (https) connection.',
  aborted: 'The camera was closed before it finished starting.',
  unknown: 'The camera didn\'t start.',
};

let streamFactory = null;
let generation = 0;     // bumped by every start()/stop(); an older start() that sees a newer value gives up
let cam = null;         // the running camera, see start()
// takePhoto() trouble, remembered for the whole session (see the header).
let photoFailures = 0;      // takePhoto failures one after another (a good photo resets it)
let photoBroken = false;    // takePhoto hung or failed twice in a row: use video frames from now on
let fullResWasOff = false;  // capture() was called with fullRes false since takePhoto was given up

// ---------------------------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------------------------

/** Tests only: replace getUserMedia with fn() -> Promise<MediaStream> (e.g. canvas.captureStream()).
 *  Pass null to go back to the real camera. */
export function setStreamFactory(fn) {
  streamFactory = typeof fn === 'function' ? fn : null;
}

/**
 * Open the back camera and show it in `video`. Resolves once the first frame is available.
 * @param {HTMLVideoElement} video
 * @returns {Promise<{ width: number, height: number, torch: boolean, fullRes: boolean }>}
 *   width/height: the video frame size (portrait on a portrait phone, e.g. 1080×1920);
 *   torch: the flashlight can be switched on; fullRes: full-resolution photos (takePhoto) may work.
 */
export async function start(video) {
  if (!video) throw cameraError('unknown');
  stop(); // never run two streams at once
  const gen = ++generation;

  let stream;
  try {
    stream = await (streamFactory ? streamFactory() : openDefaultStream());
  } catch (err) {
    if (gen !== generation) throw cameraError('aborted');
    throw toCameraError(err);
  }
  if (gen !== generation) {
    // stop() was called while the permission prompt was up: release the camera straight away.
    stopTracks(stream);
    throw cameraError('aborted');
  }
  const track = stream && typeof stream.getVideoTracks === 'function' ? stream.getVideoTracks()[0] : null;
  if (!track) {
    stopTracks(stream);
    throw cameraError('notfound');
  }

  prepareVideo(video);
  cam = {
    stream,
    track,
    video,
    torch: false,        // flashlight supported
    torchOn: false,      // flashlight state as far as we know
    torchWanted: false,  // what the user asked for (re-applied after takePhoto)
    imageCapture: null,
  };
  video.srcObject = stream;

  try {
    await waitForFirstFrame(video, gen);
  } catch (err) {
    if (gen !== generation) throw cameraError('aborted');
    stop();
    throw err && err.code ? err : cameraError('unknown', err);
  }
  if (gen !== generation) throw cameraError('aborted');

  cam.torch = supportsTorch(track);
  return {
    width: video.videoWidth,
    height: video.videoHeight,
    torch: cam.torch,
    fullRes: canTakePhoto(track),
  };
}

/** Stop the camera (tracks, flashlight) and detach it from the video. Safe to call any time. */
export function stop() {
  generation++; // cancels a start() that is still waiting for permission or the first frame
  const c = cam;
  cam = null;
  if (!c) return;
  if (c.torchOn) {
    // Some phones keep the light on for a moment after the track stops; switch it off explicitly.
    try {
      const p = c.track.applyConstraints({ advanced: [{ torch: false }] });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (e) { /* the track is going away anyway */ }
  }
  stopTracks(c.stream);
  try { c.video.pause(); } catch (e) { /* not playing */ }
  try { c.video.srcObject = null; } catch (e) { /* ignore */ }
}

/** Switch the flashlight on or off. Resolves with the flashlight state afterwards (true = on).
 *  Resolves false when there is no camera running or no flashlight. Never throws. */
export async function setTorch(on) {
  const c = cam;
  if (!c || !c.torch) return false;
  const want = !!on;
  c.torchWanted = want;
  try {
    await c.track.applyConstraints({ advanced: [{ torch: want }] });
  } catch (err) {
    if (c !== cam) return false;
    c.torchOn = readTorch(c.track, c.torchOn);
    return c.torchOn;
  }
  if (c !== cam) return false;
  c.torchOn = readTorch(c.track, want);
  return c.torchOn;
}

/**
 * Take a photo. Uses ImageCapture.takePhoto() for full resolution when available and `fullRes` is
 * true (8 s limit), otherwise (or on failure) the current video frame.
 * The result is EXIF-oriented, at most MAX_SIDE on its long edge, and in the same orientation
 * (portrait/landscape) as the preview. The caller owns the bitmap and must close() it.
 * @returns {Promise<ImageBitmap>}
 */
export async function capture({ fullRes = true } = {}) {
  const c = cam;
  if (!c || !isRunning()) throw cameraError('unknown');
  // Remember the preview orientation now: the photo pipeline may briefly reconfigure the video.
  const vw = c.video.videoWidth;
  const vh = c.video.videoHeight;

  // "Sharpest photos" switched off and on again: the person wants full resolution, so try once more.
  if (!fullRes) {
    if (photoBroken) fullResWasOff = true;
  } else if (fullResWasOff) {
    fullResWasOff = false;
    photoBroken = false;
    photoFailures = 0;
  }

  if (fullRes && !photoBroken && canTakePhoto(c.track)) {
    try {
      return await takeFullResPhoto(c, vw, vh);
    } catch (err) {
      console.warn('Full-resolution photo failed; using a video frame instead.', err);
    } finally {
      afterTakePhoto(c);
    }
  }
  return videoFrameBitmap(c.video);
}

/** A small copy of the current video frame for edge detection (long edge <= maxSide), or null when
 *  no frame is available. Returns a fresh ImageData each time (its buffer may be transferred). */
export function frameForDetection(maxSide = DETECT_FRAME_SIDE) {
  const c = cam;
  if (!c || c.track.readyState !== 'live') return null;
  const v = c.video;
  if (!v || v.readyState < 2 || !v.videoWidth || !v.videoHeight) return null;
  try {
    return images.imageDataFromSource(v, maxSide) || null;
  } catch (err) {
    return null; // e.g. a frame isn't ready during a resolution change; the next one will be
  }
}

/** True while a camera stream is open and live (false after stop() or if the system ended it). */
export function isRunning() {
  const c = cam;
  return !!c && c.track.readyState === 'live';
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

function cameraError(code, cause) {
  const err = new Error(ERROR_MESSAGES[code] || ERROR_MESSAGES.unknown);
  err.code = ERROR_MESSAGES[code] ? code : 'unknown';
  if (cause) err.cause = cause;
  return err;
}

/** Map a getUserMedia error (DOMException name) to one of our codes. */
function toCameraError(err) {
  // Already one of ours (or a test factory threw a coded error). DOMException.code is a number,
  // so it never matches here.
  if (err && typeof err.code === 'string' && ERROR_MESSAGES[err.code]) return err;
  let code = 'unknown';
  switch (err && err.name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
      code = 'denied';
      break;
    case 'SecurityError':
      code = isInsecure() ? 'insecure' : 'denied';
      break;
    case 'NotFoundError':
    case 'DevicesNotFoundError':
    case 'OverconstrainedError':
    case 'ConstraintNotSatisfiedError':
      code = 'notfound';
      break;
    case 'NotReadableError':
    case 'TrackStartError':
    case 'AbortError':
      code = 'busy';
      break;
    default:
      code = 'unknown';
  }
  return cameraError(code, err);
}

function isInsecure() {
  return typeof window !== 'undefined' && window.isSecureContext === false;
}

async function openDefaultStream() {
  const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : null;
  if (!md || typeof md.getUserMedia !== 'function') {
    // Safari hides navigator.mediaDevices entirely on http:// pages.
    throw cameraError(isInsecure() ? 'insecure' : 'notfound');
  }
  const constraints = {
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
    audio: false,
  };
  try {
    return await md.getUserMedia(constraints);
  } catch (err) {
    // 'ideal' values should never over-constrain, but if a browser still refuses, take any camera.
    if (err && err.name === 'OverconstrainedError') return md.getUserMedia({ video: true, audio: false });
    throw err;
  }
}

function prepareVideo(video) {
  // Attributes for iOS (read when playback starts) and properties for the live state.
  video.setAttribute('autoplay', '');
  video.setAttribute('muted', '');
  video.setAttribute('playsinline', '');
  video.setAttribute('webkit-playsinline', '');
  try {
    video.muted = true;
    video.defaultMuted = true;
    video.playsInline = true;
    video.autoplay = true;
    video.controls = false;
  } catch (e) { /* very old browsers: the attributes are enough */ }
}

/** Resolve when the video has a decoded frame (so drawImage/takePhoto work); reject after a time
 *  limit, or with code 'aborted' if stop() was called meanwhile. */
function waitForFirstFrame(video, gen) {
  return new Promise((resolve, reject) => {
    const events = ['loadedmetadata', 'loadeddata', 'canplay', 'playing', 'resize'];
    let done = false;
    let poll = 0;
    let timer = 0;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      clearTimeout(timer);
      for (const name of events) video.removeEventListener(name, check);
      if (err) reject(err); else resolve();
    };
    function check() {
      if (gen !== generation) finish(cameraError('aborted'));
      else if (video.videoWidth > 0 && video.videoHeight > 0 && video.readyState >= 2) finish();
    }
    for (const name of events) video.addEventListener(name, check);
    poll = setInterval(check, 200); // in case an event fired before we listened
    timer = setTimeout(() => finish(cameraError('unknown')), VIDEO_READY_TIMEOUT_MS);
    let playing;
    try { playing = video.play(); } catch (e) { playing = null; }
    // A rejected play() (rare for a muted inline camera) is not fatal on its own: frames usually
    // still arrive, and the time limit catches a real failure. The view retries play() on a tap.
    if (playing && typeof playing.catch === 'function') playing.catch(() => {});
    check();
  });
}

function stopTracks(stream) {
  if (!stream || typeof stream.getTracks !== 'function') return;
  for (const t of stream.getTracks()) {
    try { t.stop(); } catch (e) { /* already stopped */ }
  }
}

function supportsTorch(track) {
  try {
    const caps = typeof track.getCapabilities === 'function' ? track.getCapabilities() : null;
    if (!caps) return false;
    if (caps.torch === true) return true;
    return Array.isArray(caps.torch) && caps.torch.includes(true);
  } catch (e) {
    return false;
  }
}

function readTorch(track, fallback) {
  try {
    const s = track.getSettings();
    if (s && typeof s.torch === 'boolean') return s.torch;
  } catch (e) { /* not reported */ }
  return fallback;
}

function canTakePhoto(track) {
  return typeof ImageCapture === 'function' && !!track && track.kind === 'video';
}

/** The error for a takePhoto() that didn't answer within TAKE_PHOTO_TIMEOUT_MS of visible time. */
function hangError() {
  const err = new Error('Timed out');
  err.name = 'TimeoutError';
  err.timeout = true;
  return err;
}

async function takeFullResPhoto(c, vw, vh) {
  let blob;
  try {
    if (!c.imageCapture) c.imageCapture = new ImageCapture(c.track);
    // Visible time only (js/timers.js); a late rejection after the limit is handled there too.
    blob = await withTimeout(c.imageCapture.takePhoto(), TAKE_PHOTO_TIMEOUT_MS, { makeError: hangError });
    if (!blob || !blob.size) throw new Error('The camera returned an empty photo');
  } catch (err) {
    c.imageCapture = null; // start fresh next time
    // Stopped or restarted meanwhile (the app went to the background, the screen was left): that is
    // not takePhoto failing, so it doesn't count.
    if (c === cam) {
      photoFailures++;
      if ((err && err.timeout) || photoFailures >= 2) photoBroken = true;
    }
    throw err;
  }
  photoFailures = 0; // only failures one after another count

  let bitmap = await images.decodeImage(blob, MAX_SIDE);
  blob = null;
  const photoLandscape = bitmap.width > bitmap.height;
  const videoLandscape = vw > vh;
  if (vw > 0 && vh > 0 && vw !== vh && bitmap.width !== bitmap.height && photoLandscape !== videoLandscape) {
    // iPhone sometimes skips the EXIF rotation: turn it like the preview (90° clockwise).
    let rotated;
    try {
      rotated = await images.rotateBitmap(bitmap, 90);
    } finally {
      bitmap.close();
    }
    bitmap = rotated;
  }
  return bitmap;
}

/** takePhoto may stop the preview or switch the flashlight off: put both back. */
function afterTakePhoto(c) {
  if (c !== cam) return;
  if (c.video.paused) {
    try {
      const p = c.video.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (e) { /* ignore */ }
  }
  if (!c.torch || !c.torchWanted) return;
  const apply = () => {
    if (c !== cam || !c.torchWanted) return;
    try {
      const p = c.track.applyConstraints({ advanced: [{ torch: true }] });
      if (p && typeof p.then === 'function') {
        p.then(() => { if (c === cam) c.torchOn = readTorch(c.track, true); }, () => {});
      }
    } catch (e) { /* not critical */ }
  };
  apply();
  setTimeout(apply, TORCH_REAPPLY_DELAY_MS);
}

async function videoFrameBitmap(video) {
  if (!video || !video.videoWidth || !video.videoHeight || video.readyState < 2) {
    throw cameraError('unknown');
  }
  const bitmap = await images.bitmapFromVideo(video);
  if (Math.max(bitmap.width, bitmap.height) <= MAX_SIDE) return bitmap;
  // Desktop 4K webcams: keep to the same size limit as photos.
  try {
    return await images.scaleBitmap(bitmap, MAX_SIDE);
  } finally {
    bitmap.close();
  }
}

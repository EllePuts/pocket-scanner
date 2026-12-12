/* Photo import: pick photos from the library and turn each one into a page. See docs/STAGE1-SPEC.md §5.4.
 *
 * pickImages() must be called synchronously inside the user's tap: iPhone only opens the photo
 * picker for a click() that happens while the tap is still being handled. It resolves with the
 * chosen Files, or [] when the user cancels.
 *   Cancel detection: the input's 'cancel' event (Safari 16.4+, Chrome 113+, Firefox 91+). Only
 *   browsers without it get the old fallback (window focus comes back → wait a moment for 'change').
 *   We deliberately skip that fallback where 'cancel' exists: on iPhone, focus can come back while
 *   iOS is still converting the chosen photos (many seconds for 100 HEIC photos), and resolving []
 *   then would throw the user's selection away.
 *
 * importFiles() works on one photo at a time, so only one full-size picture is in memory:
 * decode → find the page corners → save the page → free the bitmap. A photo that fails is noted
 * and skipped; the others continue. The first saved page creates the document when docId is null.
 */

import { MAX_SIDE, FULL_CORNERS } from './config.js';
import * as images from './images.js';
import * as cv from './cv-client.js';
import * as pages from './pages.js';
import { readPhotoInfo } from './photo-info.js';

/** Fallback only: how long to wait for 'change' after focus returns from the picker. */
const FOCUS_FALLBACK_MS = 1500;
/** After this many corner detections fail in a row (engine broken or timing out), stop trying:
 *  each failure can take 20 s, and pages still work with the full photo as the crop. */
const MAX_DETECT_FAILURES = 2;
/** After this many photos in a row decode fine but can't be saved, something is broken for all of
 *  them (e.g. the processing engine): stop instead of failing slowly on every remaining photo. */
const MAX_SAVE_FAILURES_IN_ROW = 3;

// ---------------------------------------------------------------------------------------------
// pickImages
// ---------------------------------------------------------------------------------------------

/** Does this browser fire 'cancel' on <input type=file>? (Can't be feature-tested reliably.) */
function cancelEventSupported() {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const atLeast = (major, minor, wantMajor, wantMinor) =>
    major > wantMajor || (major === wantMajor && minor >= wantMinor);
  const isIOS = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  if (isIOS) {
    // Every iOS browser uses Safari's engine; 'cancel' arrived in iOS 16.4. (iOS 26+ reports
    // "OS 18_x" here, which is still new enough.)
    const os = /OS (\d+)[_.](\d+)/.exec(ua);
    if (os) return atLeast(Number(os[1]), Number(os[2]), 16, 4);
    const ver = /Version\/(\d+)(?:\.(\d+))?/.exec(ua);
    return !!ver && atLeast(Number(ver[1]), Number(ver[2] || 0), 16, 4);
  }
  let m = /(?:Chrome|Chromium|Edg)\/(\d+)/.exec(ua);
  if (m) return Number(m[1]) >= 113;
  m = /Firefox\/(\d+)/.exec(ua);
  if (m) return Number(m[1]) >= 91;
  m = /Version\/(\d+)(?:\.(\d+))?.*Safari/.exec(ua);
  if (m) return atLeast(Number(m[1]), Number(m[2] || 0), 16, 4);
  return false;
}

let activePick = null; // { input, finish } of the picker that is open right now

/**
 * Opens the photo picker. MUST be called synchronously inside a tap handler (no await before it).
 * Resolves File[] (possibly []); never rejects. Options (extras): { multiple = true, accept = 'image/*' }.
 */
export function pickImages({ multiple = true, accept = 'image/*' } = {}) {
  if (typeof document === 'undefined') return Promise.resolve([]);
  // Only one picker at a time: a new tap replaces a picker whose answer never arrived.
  if (activePick) activePick.finish([]);

  const input = document.createElement('input');
  input.type = 'file';
  input.accept = accept;
  input.multiple = !!multiple;
  input.tabIndex = -1;
  input.setAttribute('aria-hidden', 'true');
  // In the page (some iOS versions ignore click() on a detached input, and a detached input can be
  // garbage-collected before 'change' fires) but invisible. Not display:none, which older iOS
  // versions also ignore.
  Object.assign(input.style, {
    position: 'fixed', left: '-10000px', top: '0', width: '1px', height: '1px', opacity: '0', pointerEvents: 'none',
  });

  let resolvePick;
  const promise = new Promise((resolve) => { resolvePick = resolve; });
  const useFallback = !cancelEventSupported();
  let settled = false;
  let pickerOpened = false; // fallback: the window lost focus, so the picker really opened
  let fallbackTimer = null;

  const chosenFiles = () => (input.files ? Array.from(input.files) : []);
  const onChange = () => finish(chosenFiles());
  const onCancel = () => finish([]);
  const onBlur = () => { pickerOpened = true; };
  const onFocusBack = () => {
    if (!pickerOpened || settled) return;
    clearTimeout(fallbackTimer);
    // 'change' usually follows focus within a few milliseconds when files were chosen.
    fallbackTimer = setTimeout(() => finish(chosenFiles()), FOCUS_FALLBACK_MS);
  };
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') pickerOpened = true;
    else onFocusBack();
  };

  function finish(files) {
    if (settled) return;
    settled = true;
    clearTimeout(fallbackTimer);
    input.removeEventListener('change', onChange);
    input.removeEventListener('cancel', onCancel);
    if (useFallback) {
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocusBack);
      document.removeEventListener('visibilitychange', onVisibility);
    }
    if (activePick && activePick.input === input) activePick = null;
    input.remove(); // the File objects stay valid after the input is gone
    resolvePick(files);
  }

  input.addEventListener('change', onChange);
  input.addEventListener('cancel', onCancel);
  if (useFallback) {
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocusBack);
    document.addEventListener('visibilitychange', onVisibility);
  }
  document.body.appendChild(input);
  activePick = { input, finish };
  try {
    input.click(); // synchronous: still inside the user's tap
  } catch (err) {
    finish([]);
  }
  return promise;
}

// ---------------------------------------------------------------------------------------------
// importFiles
// ---------------------------------------------------------------------------------------------

function fileLabel(file, index) {
  return file && file.name ? String(file.name) : 'Photo ' + (index + 1);
}

function looksLikeImage(file) {
  if (!file || typeof file.size !== 'number') return false;
  const type = String(file.type || '').toLowerCase();
  // iOS sometimes leaves the type empty (e.g. HEIC picked in the Files app): try decoding anyway.
  return !type || type.startsWith('image/');
}

/** Copy of valid detected corners (4 × [x, y], clamped to 0..1), or null. */
function cleanCorners(corners) {
  if (!Array.isArray(corners) || corners.length !== 4) return null;
  const out = [];
  for (const p of corners) {
    if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) return null;
    out.push([Math.min(1, Math.max(0, p[0])), Math.min(1, Math.max(0, p[1]))]);
  }
  return out;
}

const fullCorners = () => FULL_CORNERS.map((p) => p.slice());

/** Storage full? (Errors may be wrapped by the data layer, so look at causes too.) */
function isStorageFull(err) {
  for (let e = err, depth = 0; e && depth < 4; e = e.cause || e.inner || e.error, depth++) {
    if (e.name === 'QuotaExceededError' || e.code === 22 || e.code === 'quota' || e.code === 'storage-full') return true;
    if (/quota|storage (is )?full|disk (is )?full|no space/i.test(String(e.message || ''))) return true;
  }
  return false;
}

/** A short pause between photos lets the progress bar repaint and memory be reclaimed. */
const breather = () => new Promise((resolve) => setTimeout(resolve, 10));

/**
 * Imports photos one at a time as pages of a document.
 *   files: File[] | FileList
 *   docId: add to this document; null creates a new one with the first saved page
 *   onProgress(doneCount, total, fileName): called before each photo starts (doneCount = photos
 *     finished so far, fileName = the photo about to be processed) and once at the end
 *     (doneCount = photos finished, fileName = the last one)
 *   signal: AbortSignal; checked between photos (and before saving each one)
 * Returns { docId, added, failed: [fileName], aborted, storageFull, stoppedEarly, notInDateOrder,
 *   addedPageIds }. addedPageIds = the new pages' ids, in the order they were added.
 *   failed lists photos that couldn't be added; when storage is full (storageFull) or the same
 *   problem hit 3 photos in a row (stoppedEarly), the photos not tried are listed as failed too.
 *   aborted = stopped by the signal (photos not tried are NOT listed as failed).
 *   notInDateOrder = the added photos' EXIF "date taken" goes backwards somewhere, i.e. they were
 *   handed over in a different order than they were taken (a computer's file picker often does
 *   that), so the screen can offer "Sort by date". Only EXIF dates count: file dates on an iPhone
 *   are just when the picker converted the photo.
 * Each page also gets the photo's file name and dates (js/photo-info.js) for "Sort pages".
 * Never throws for a single bad photo.
 */
export async function importFiles(files, { docId = null, onProgress, signal } = {}) {
  const list = Array.from(files || []).filter(Boolean);
  const total = list.length;
  const failed = [];
  let currentDocId = docId || null;
  let added = 0;
  let aborted = false;
  let storageFull = false;
  let stoppedEarly = false;
  let detectFailures = 0;
  let saveFailuresInRow = 0;
  let lastName = '';
  let lastTakenAt = null;     // EXIF date of the previous added photo that had one
  let notInDateOrder = false;
  const addedPageIds = [];    // in the order they were added (for "Sort by date" on just these)

  const report = (count, name) => {
    if (typeof onProgress !== 'function') return;
    try { onProgress(count, total, name); } catch (err) { console.error('onProgress failed', err); }
  };
  const giveUpOnRest = (from) => {
    for (let j = from; j < total; j++) failed.push(fileLabel(list[j], j));
  };

  for (let i = 0; i < total; i++) {
    if (signal && signal.aborted) { aborted = true; break; }
    const file = list[i];
    const name = fileLabel(file, i);
    lastName = name;
    report(added + failed.length, name);

    let bitmap = null;
    let decoded = false;
    let stop = false;
    try {
      if (!looksLikeImage(file)) throw new Error('Not a picture');
      const source = await readPhotoInfo(file); // file name + dates for "Sort pages"; never throws
      bitmap = await images.decodeImage(file, MAX_SIDE);
      decoded = true;

      let corners = null;
      if (detectFailures < MAX_DETECT_FAILURES) {
        try {
          const found = await cv.detectImage(bitmap);
          corners = cleanCorners(found && found.corners);
          detectFailures = 0;
        } catch (err) {
          detectFailures++;
          console.warn('Finding the page edges failed for ' + name, err);
        }
      }

      if (signal && signal.aborted) {
        aborted = true; // nothing has been saved for this photo yet
        stop = true;
      } else {
        const result = await pages.createPageFromBitmap({ docId: currentDocId, bitmap, corners: corners || fullCorners(), source });
        if (result && result.doc && result.doc.id) currentDocId = result.doc.id;
        else if (result && result.page && result.page.docId) currentDocId = result.page.docId;
        added++;
        saveFailuresInRow = 0;
        if (result && result.page && result.page.id != null) addedPageIds.push(result.page.id);
        if (source.takenAt != null) {
          if (lastTakenAt != null && source.takenAt < lastTakenAt) notInDateOrder = true;
          lastTakenAt = source.takenAt;
        }
      }
    } catch (err) {
      console.warn('Could not import ' + name, err);
      failed.push(name);
      if (isStorageFull(err)) {
        storageFull = true;
        giveUpOnRest(i + 1);
        stop = true;
      } else if (decoded) {
        saveFailuresInRow++;
        if (saveFailuresInRow >= MAX_SAVE_FAILURES_IN_ROW && i + 1 < total) {
          stoppedEarly = true;
          giveUpOnRest(i + 1);
          stop = true;
        }
      }
    } finally {
      if (bitmap) {
        try { bitmap.close(); } catch (e) { /* already closed */ }
      }
    }
    if (stop) break;
    if (i + 1 < total) await breather();
  }

  report(Math.min(total, added + failed.length), lastName);
  return { docId: currentDocId, added, failed, aborted, storageFull, stoppedEarly, notInDateOrder, addedPageIds };
}

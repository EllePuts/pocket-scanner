/* Filter screen – screen "filters" (docs/STAGE1-SPEC.md §8.2).
 *
 * The last step before a page is saved: choose how it should look (Original, Enhanced,
 * Grayscale, B&W), fine-tune Brightness and Contrast while watching a live preview, then Save.
 *
 * Params: the crop screen's params plus the chosen corners/rotation:
 *   { flow: 'new' | 'retake' | 'edit', docId, pageId, bitmap, corners, rotation, filter,
 *     brightness, contrast }
 * `bitmap` (the full-size original) belongs to the screen that started the flow: never closed
 * here. The edit flow may arrive without one (the page screen opens us directly): then a small
 * copy of the saved original is loaded just for the preview – saving re-processes the stored
 * original anyway. Retake/edit flows that don't say which look to use start from the page's own.
 *
 * Preview pipeline: the vision engine keeps a ≤ PREVIEW_SOURCE_SIDE copy of the photo
 * (cv.setPreviewSource), so each preview only warps + filters that small copy. At most one
 * preview is in flight; changes made meanwhile are merged into the next request (slider moves
 * are first collected for 120 ms), so the picture keeps up with a moving slider without queueing
 * work. A spinner appears only when an update takes longer than 300 ms. Every preview
 * ImageBitmap is drawn to one canvas and closed straight away.
 *
 * Save is the big button at the bottom, where the thumb already is: the same spot as the corner
 * editor's Next (one-handed use; the spec's top-right Save was a stretch on every page). Because of
 * that, a quick second tap on Next would land on Save, so Save ignores taps in the first half
 * second after the screen opens (app.js already ignores taps for a moment after any screen switch).
 *
 * Save: flow 'new'    → pages.createPageFromBitmap → back to the camera (or the document)
 *       flow 'retake' → pages.replacePageImage     → back to the page screen
 *       flow 'edit'   → pages.reprocessPage        → back to the page screen; the corner editor's
 *                       full-size original (params.bitmap) is handed over as `source`, so the
 *                       stored original isn't decoded a second time (pages.js uses it only if its
 *                       size matches; the page screen still owns and closes it).
 * On failure: toast "Couldn't save the page. Try again." (or, when the iPhone is full, how to free
 * space) and stay, so nothing is lost and Save can be tapped again.
 * Back hands the current filter choices to the crop screen ({ filterSettings }), so going back
 * to fix a corner and pressing Next again keeps them.
 */

import { FILTERS, DEFAULT_FILTER, FULL_CORNERS, PREVIEW_SIDE, PREVIEW_SOURCE_SIDE } from './config.js';

const FLOWS = ['new', 'retake', 'edit'];
const FILTER_IDS = FILTERS.map((f) => f.id);
const SLIDER_DELAY = 120;   // ms: collect slider moves before asking for a new preview
const SPINNER_DELAY = 300;  // ms: only show the spinner when an update is slow
const PREVIEW_PAD = 12;     // CSS px kept around the preview picture
const DOUBLE_TAP_MS = 350;  // second tap within this time = double-tap
const TAP_MS = 300;         // a press longer than this is not a tap
const TAP_SLOP = 10;        // CSS px a tap may wander
const SAVE_GUARD_MS = 500;  // Save ignores taps this soon after the screen opened (see above)
const FULL_TOAST_MS = 8000; // the "iPhone is full" advice is long: give time to read it

// ---------- pure helpers ----------
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

function sanitizeCorners(c) {
  if (!Array.isArray(c) || c.length !== 4) return null;
  const out = [];
  for (const p of c) {
    if (!p || typeof p !== 'object') return null;
    const x = Number(p[0]);
    const y = Number(p[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    out.push([clamp01(x), clamp01(y)]);
  }
  return out;
}

function normRotation(r) {
  const n = Math.round((Number(r) || 0) / 90) * 90;
  return ((n % 360) + 360) % 360;
}

/** Brightness/contrast value: whole number in −100..100 (anything else → 0). */
function clampAdj(v) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.max(-100, Math.min(100, n)) : 0;
}

/** First candidate that is a known filter id, else DEFAULT_FILTER. */
function pickFilter(...candidates) {
  for (const c of candidates) if (FILTER_IDS.includes(c)) return c;
  return DEFAULT_FILTER;
}

/** "+12", "−12" (real minus sign) or "0". */
function formatAdj(v) {
  if (v > 0) return '+' + v;
  if (v < 0) return '−' + Math.abs(v);
  return '0';
}

function usableBitmap(b) {
  return !!b && b.width > 0 && b.height > 0;
}

function closeQuietly(bitmap) {
  try { if (bitmap && typeof bitmap.close === 'function') bitmap.close(); } catch (e) { /* already closed */ }
}

// ---------- the view ----------
export function createView(root, app) {
  const { ui, cv, pages, db } = app.services;
  const { el, icon } = ui;

  // ----- state -----
  let active = false;
  let session = 0;           // bumps on every enter/leave so late async results are ignored
  let params = {};
  let flow = 'new';
  let docId = null;
  let pageId = null;
  let corners = FULL_CORNERS.map((p) => p.slice());
  let rotation = 0;
  let filter = DEFAULT_FILTER;
  let brightness = 0;
  let contrast = 0;
  let source = null;         // photo the preview engine works from (params.bitmap or ownSource)
  let ownSource = null;      // preview-size copy we loaded ourselves (edit flow); closed in leave()
  let sourceReady = false;   // the engine holds `source` right now
  let sourceChain = Promise.resolve(); // keeps setPreviewSource/clearPreviewSource in order
  let wanted = 0;            // version of the settings the screen should show
  let shown = -1;            // version currently on the canvas
  let inFlight = false;      // a preview request is out
  let collectTimer = 0;
  let busyTimer = 0;
  let failures = 0;          // preview failures in a row
  let empties = 0;           // previews that came back empty in a row
  let saving = false;
  let lookReady = false;     // the look to start from is settled (Save waits for it)
  let awaitingSource = false;// the photo for the preview is still being prepared
  let enteredAt = 0;         // performance.now() when the screen opened (Save's tap guard)

  // ----- DOM (built once; enter() only updates it) -----
  const backBtn = el('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Back', on: { click: onBack } }, icon('back'));
  const header = el('header', { class: 'topbar' }, backBtn, el('h1', { class: 'topbar-title', text: 'Filters' }));
  const saveIcon = el('span', { class: 'ed-save-icon', 'aria-hidden': 'true' }, icon('check'));
  const saveSpin = el('span', { class: 'spinner ed-save-spinner', 'aria-hidden': 'true', hidden: true });
  const saveText = el('span', { text: 'Save' });
  const saveBtn = el('button', { type: 'button', class: 'btn ed-save', on: { click: onSave } }, saveIcon, saveSpin, saveText);
  const saveBar = el('footer', { class: 'bottombar ed-filter-bar' }, saveBtn);

  const canvas = el('canvas', { class: 'ed-preview-canvas', role: 'img', 'aria-label': 'Preview of the page', hidden: true });
  const busy = el('div', { class: 'ed-preview-busy', hidden: true },
    el('div', { class: 'spinner', 'aria-hidden': 'true' }),
    el('span', { class: 'sr-only', text: 'Updating the preview' }));
  const msgText = el('p', { class: 'ed-preview-msg-text' });
  const retryBtn = el('button', { type: 'button', class: 'btn btn-secondary btn-small', text: 'Try again', on: { click: onRetry } });
  const msg = el('div', { class: 'ed-preview-msg', role: 'status', hidden: true }, msgText, retryBtn);
  const area = el('div', { class: 'ed-preview' }, canvas, busy, msg);

  const chips = FILTERS.map((f) => el('button', {
    type: 'button',
    class: 'chip ed-chip',
    'aria-pressed': 'false',
    dataset: { filter: f.id },
    text: f.label,
    on: { click: () => selectFilter(f.id) },
  }));
  const chipRow = el('div', { class: 'ed-chips', role: 'group', 'aria-label': 'Filter' }, chips);
  const brightSlider = makeSlider('ed-brightness', 'Brightness', (v) => { brightness = v; });
  const contrastSlider = makeSlider('ed-contrast', 'Contrast', (v) => { contrast = v; });
  const controls = el('div', { class: 'ed-controls' }, chipRow, brightSlider.wrap, contrastSlider.wrap);
  // Controls + Save: a panel under the preview, or a column beside it when the phone is sideways
  // (there the controls scroll if they must, and Save stays pinned at the bottom).
  const side = el('div', { class: 'ed-filter-side' }, controls, saveBar);

  root.textContent = '';
  root.classList.add('ed-filters');
  root.append(header, el('div', { class: 'ed-filter-main' }, area, side));

  const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(() => fitPreview()) : null;

  /** One labelled −100..100 slider with a Reset button; double-tapping the slider also resets it. */
  function makeSlider(id, label, assign) {
    const valueEl = el('span', { class: 'ed-slider-value', 'aria-hidden': 'true', text: '0' });
    const input = el('input', { type: 'range', id, class: 'range ed-range', min: '-100', max: '100', step: '1', value: '0' });
    const reset = el('button', { type: 'button', class: 'btn btn-ghost btn-small ed-reset', text: 'Reset', 'aria-label': 'Reset ' + label.toLowerCase() });
    const wrap = el('div', { class: 'ed-slider' },
      el('div', { class: 'ed-slider-head' },
        el('label', { class: 'ed-slider-label', for: id, text: label }),
        valueEl,
        reset),
      input);

    function show(v) {
      valueEl.textContent = formatAdj(v);
      input.setAttribute('aria-valuetext', formatAdj(v));
      reset.disabled = saving || v === 0; // hidden while there is nothing to reset (css)
    }
    function resetToZero() {
      if (saving || input.disabled || clampAdj(input.value) === 0) return;
      input.value = '0';
      assign(0);
      show(0);
      schedulePreview(0);
    }

    input.addEventListener('input', () => {
      const v = clampAdj(input.value);
      assign(v);
      show(v);
      schedulePreview(SLIDER_DELAY);
    });
    input.addEventListener('change', () => flushPreview()); // finger lifted: show the final value now
    reset.addEventListener('click', resetToZero);
    // iPhone doesn't send dblclick for a double-tap, so count quick taps ourselves.
    let downX = 0;
    let downY = 0;
    let downT = 0;
    let lastTap = 0;
    input.addEventListener('pointerdown', (e) => { downX = e.clientX; downY = e.clientY; downT = e.timeStamp; });
    input.addEventListener('pointerup', (e) => {
      const isTap = e.timeStamp - downT < TAP_MS && Math.hypot(e.clientX - downX, e.clientY - downY) < TAP_SLOP;
      if (!isTap) { lastTap = 0; return; }
      if (lastTap && e.timeStamp - lastTap < DOUBLE_TAP_MS) { lastTap = 0; resetToZero(); } else lastTap = e.timeStamp;
    });
    input.addEventListener('dblclick', resetToZero); // mouse (desktop testing)

    return {
      wrap,
      sync(v) { input.value = String(v); show(v); },
      setDisabled(on) { input.disabled = on; show(clampAdj(input.value)); },
    };
  }

  // ----- controls -----
  function syncControls() {
    for (const chip of chips) chip.setAttribute('aria-pressed', String(chip.dataset.filter === filter));
    brightSlider.sync(brightness);
    contrastSlider.sync(contrast);
  }

  function selectFilter(id) {
    if (saving || id === filter) return;
    filter = id;
    for (const chip of chips) chip.setAttribute('aria-pressed', String(chip.dataset.filter === filter));
    schedulePreview(0);
  }

  function canSave() {
    if (!lookReady) return false; // e.g. the page's own corners are still loading (edit flow)
    if (flow === 'edit') return pageId != null;
    if (!usableBitmap(params.bitmap)) return false;
    return flow === 'new' || pageId != null;
  }

  function setSaving(on) {
    saving = on;
    saveBtn.disabled = on || !canSave();
    saveBtn.setAttribute('aria-busy', String(on));
    saveIcon.hidden = on;
    saveSpin.hidden = !on;
    saveText.textContent = on ? 'Saving…' : 'Save';
    backBtn.disabled = on; // leaving mid-save would strand the result
    for (const chip of chips) chip.disabled = on;
    brightSlider.setDisabled(on);
    contrastSlider.setDisabled(on);
  }

  // ----- preview area -----
  function showBusySoon() {
    if (!busy.hidden || busyTimer) return;
    busyTimer = setTimeout(() => {
      busyTimer = 0;
      if (active) busy.hidden = false;
    }, SPINNER_DELAY);
  }

  function hideBusy() {
    clearTimeout(busyTimer);
    busyTimer = 0;
    busy.hidden = true;
  }

  function showMessage(text, canRetry) {
    msgText.textContent = text;
    retryBtn.hidden = !canRetry;
    msg.hidden = false;
  }

  function hideMessage() {
    msg.hidden = true;
  }

  /** Size the canvas (CSS px) to fit the area, keeping its shape. */
  function fitPreview() {
    if (!active || canvas.hidden || !canvas.width || !canvas.height) return;
    // The area's padding is the safe area (notch side when the phone is sideways): stay inside it.
    const cs = getComputedStyle(area);
    const aw = area.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0) - PREVIEW_PAD * 2;
    const ah = area.clientHeight - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0) - PREVIEW_PAD * 2;
    if (aw <= 0 || ah <= 0) return;
    const s = Math.min(aw / canvas.width, ah / canvas.height);
    canvas.style.width = Math.max(1, Math.floor(canvas.width * s)) + 'px';
    canvas.style.height = Math.max(1, Math.floor(canvas.height * s)) + 'px';
  }

  function drawPreview(bmp) {
    if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
      canvas.width = bmp.width;
      canvas.height = bmp.height;
    }
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bmp, 0, 0);
    closeQuietly(bmp); // the canvas has the pixels now; free the bitmap straight away
    canvas.hidden = false;
    hideMessage();
    fitPreview();
  }

  // ----- preview pipeline -----
  /** Run engine source commands strictly one after another, so a late setPreviewSource can never
   *  land after the clearPreviewSource of leave() and leave the photo in the engine's memory. */
  function queueSourceOp(fn) {
    const run = sourceChain.then(fn);
    sourceChain = run.then(() => {}, () => {});
    return run;
  }

  /** Ask for a preview of the current settings. delay 0 = as soon as possible (chips, reset).
   *  Otherwise changes are collected for `delay` ms; further moves don't restart the timer, so the
   *  preview keeps updating while the finger is still sliding (but never floods the engine). */
  function schedulePreview(delay) {
    wanted++;
    if (source || awaitingSource) showBusySoon(); // no spinner when there is nothing to preview

    if (delay > 0) {
      if (!collectTimer) collectTimer = setTimeout(() => { collectTimer = 0; pump(); }, delay);
      return;
    }
    flushPreview();
  }

  function flushPreview() {
    if (collectTimer) { clearTimeout(collectTimer); collectTimer = 0; }
    pump();
  }

  /** Send one preview request for the latest settings, unless one is already out (when that one
   *  comes back, pump runs again if the settings changed in the meantime). */
  async function pump() {
    if (!active || inFlight || !source) return;
    if (shown >= wanted) { hideBusy(); return; }
    const s = session;
    const version = wanted;
    const request = {
      corners: corners.map((p) => [p[0], p[1]]),
      rotation, filter, brightness, contrast,
      side: PREVIEW_SIDE,
    };
    inFlight = true;
    let bmp = null;
    let error = null;
    try {
      if (!sourceReady) {
        const src = source;
        await queueSourceOp(() => cv.setPreviewSource(src));
        if (s === session && src === source) sourceReady = true;
      }
      if (s === session) bmp = await cv.preview(request);
    } catch (err) {
      error = err;
    }
    if (s !== session) { closeQuietly(bmp); return; } // screen left: inFlight belongs to a new visit
    inFlight = false;
    if (error) { previewFailed(error); return; }
    if (!bmp) {
      // The engine client dropped it in favour of a newer request (latest wins): ask again, but
      // never loop forever on an engine that keeps answering with nothing.
      if (++empties > 2) { previewFailed(new Error('The preview came back empty')); return; }
    } else {
      empties = 0;
      failures = 0;
      if (version > shown) {
        drawPreview(bmp);
        shown = version;
      } else {
        closeQuietly(bmp);
      }
    }
    if (shown < wanted) pump();
    else hideBusy();
  }

  function previewFailed(err) {
    console.warn('Pocket Scanner: preview failed', err);
    // The engine may have been restarted (time-out, crash) and forgotten the photo: send it again.
    sourceReady = false;
    failures++;
    if (failures === 1) { pump(); return; } // one quiet retry
    hideBusy();
    showMessage('Couldn\'t show a preview. You can still save the page.', true);
  }

  function onRetry() {
    failures = 0;
    empties = 0;
    sourceReady = false;
    hideMessage();
    schedulePreview(0);
  }

  function onVisibility() {
    // iPhone may drop canvas contents while the app is in the background: ask for a fresh one.
    if (document.visibilityState !== 'visible' || !active || !source || saving) return;
    shown = -1;
    schedulePreview(0);
  }

  // ----- navigation -----
  function onBack() {
    if (saving) return;
    app.back({ filterSettings: { filter, brightness, contrast } });
  }

  /** The failure message: "free up space" when the iPhone is full (the photo stays on screen, so
   *  the person can make room and tap Save again), else the plain "Try again". */
  function showSaveError(err) {
    if (typeof db.isStorageFull === 'function' && db.isStorageFull(err)) {
      ui.toast(db.STORAGE_FULL_MESSAGE, { duration: FULL_TOAST_MS });
    } else {
      ui.toast('Couldn\'t save the page. Try again.');
    }
  }

  async function onSave(e) {
    // Save sits where the corner editor's Next was: a quick second tap on Next lands here. Only real
    // taps are held back (keyboard activation has detail 0, clicks made by code aren't trusted).
    if (e && e.isTrusted && e.detail > 0 && performance.now() - enteredAt < SAVE_GUARD_MS) return;
    if (saving || !active || !canSave()) return;
    const s = session;
    const look = { corners: corners.map((p) => [p[0], p[1]]), rotation, filter, brightness, contrast };
    setSaving(true);
    try {
      if (flow === 'new') {
        const args = Object.assign({ docId: docId == null ? null : docId, bitmap: params.bitmap }, look);
        if (Number.isInteger(params.insertIndex)) args.insertIndex = params.insertIndex;
        const created = await pages.createPageFromBitmap(args);
        if (s !== session) return;
        const result = {
          saved: true,
          docId: created && created.doc ? created.doc.id : docId, // a new document may have been made
          pageId: created && created.page ? created.page.id : null,
        };
        // Single-capture mode returns to the camera for the next page. A flow that didn't start
        // at the camera goes to the document (popTo replaces this screen if it isn't open).
        if (app.has('camera')) app.popTo('camera', result);
        else app.popTo('document', result);
      } else if (flow === 'retake') {
        await pages.replacePageImage(pageId, Object.assign({ bitmap: params.bitmap }, look));
        if (s !== session) return;
        app.popTo('page', { saved: true, docId, pageId }); // ids also make a fresh page screen work
      } else {
        // The corner editor's original is already decoded at full size: lend it, so only one
        // full-size photo is in memory. Never closed here – the page screen owns it.
        const options = usableBitmap(params.bitmap) ? { source: params.bitmap } : {};
        await pages.reprocessPage(pageId, look, options);
        if (s !== session) return;
        app.popTo('page', { saved: true, docId, pageId });
      }
    } catch (err) {
      console.error('Pocket Scanner: saving the page failed', err);
      if (s === session) showSaveError(err);
    } finally {
      if (s === session) setSaving(false); // after success popTo has already left this screen
    }
  }

  // ----- loading -----
  async function prepare(s, sameVisit) {
    const missingLook = params.filter == null || params.brightness == null || params.contrast == null;
    const missingGeometry = flow === 'edit' && (!sanitizeCorners(params.corners) || params.rotation == null);
    const needsPhoto = flow === 'edit' && !usableBitmap(params.bitmap);
    let page = null;
    if (pageId != null && (flow === 'edit' || flow === 'retake') && (needsPhoto || (!sameVisit && (missingLook || missingGeometry)))) {
      showBusySoon();
      try {
        page = await db.getPage(pageId);
      } catch (err) {
        console.warn('Pocket Scanner: could not read the page', err);
      }
      if (s !== session) return;
      if (page && !sameVisit) {
        // Start from the page's own look rather than the global default.
        if (params.filter == null) filter = pickFilter(page.filter, filter);
        if (params.brightness == null && page.brightness != null) brightness = clampAdj(page.brightness);
        if (params.contrast == null && page.contrast != null) contrast = clampAdj(page.contrast);
        if (flow === 'edit') {
          const saved = sanitizeCorners(page.corners);
          if (!sanitizeCorners(params.corners) && saved) corners = saved;
          if (params.rotation == null && page.rotation != null) rotation = normRotation(page.rotation);
        }
        syncControls();
      }
    }
    lookReady = true;
    setSaving(false); // Save can work from here on (it doesn't need the preview)

    let src = usableBitmap(params.bitmap) ? params.bitmap : null;
    if (!src && flow === 'edit' && page) {
      try {
        // Preview-size is plenty: the engine shrinks its copy to this size anyway.
        const own = await pages.loadOriginalBitmap(page, PREVIEW_SOURCE_SIDE);
        if (s !== session) { closeQuietly(own); return; }
        if (usableBitmap(own)) { ownSource = own; src = own; } else closeQuietly(own);
      } catch (err) {
        if (s !== session) return;
        console.warn('Pocket Scanner: could not load the photo for the preview', err);
      }
    }
    awaitingSource = false;
    if (!src) {
      hideBusy();
      showMessage(flow === 'edit'
        ? 'Couldn\'t show a preview. You can still save the page.'
        : 'This photo is no longer available. Go back and take it again.', false);
      return;
    }
    source = src;
    schedulePreview(0);
  }

  // ----- screen lifecycle -----
  function enter(p, info) {
    const s = ++session;
    active = true;
    enteredAt = performance.now();
    const nextParams = p || {};
    const sameVisit = !!(info && info.returning) && nextParams === params;
    params = nextParams;
    flow = FLOWS.includes(params.flow) ? params.flow : (params.pageId != null && !usableBitmap(params.bitmap) ? 'edit' : 'new');
    docId = params.docId == null ? null : params.docId;
    pageId = params.pageId == null ? null : params.pageId;
    if (!sameVisit) {
      corners = sanitizeCorners(params.corners) || FULL_CORNERS.map((q) => q.slice());
      rotation = normRotation(params.rotation);
      filter = pickFilter(params.filter, app.settings.get('defaultFilter', DEFAULT_FILTER));
      brightness = clampAdj(params.brightness);
      contrast = clampAdj(params.contrast);
    }

    source = null;
    sourceReady = false;
    inFlight = false;
    wanted = 0;
    shown = -1;
    failures = 0;
    empties = 0;
    lookReady = false;
    awaitingSource = true;
    clearTimeout(collectTimer);
    collectTimer = 0;
    hideBusy();
    hideMessage();
    canvas.hidden = true;
    syncControls();
    setSaving(false); // Save stays disabled until prepare() has settled the look

    if (resizeObserver) resizeObserver.observe(area);
    else window.addEventListener('resize', fitPreview);
    document.addEventListener('visibilitychange', onVisibility);
    return prepare(s, sameVisit);
  }

  function leave() {
    active = false;
    session++;
    clearTimeout(collectTimer);
    collectTimer = 0;
    hideBusy();
    if (resizeObserver) resizeObserver.disconnect();
    else window.removeEventListener('resize', fitPreview);
    document.removeEventListener('visibilitychange', onVisibility);
    // Let the engine drop its copy of the photo (queued behind any setPreviewSource still running).
    queueSourceOp(() => cv.clearPreviewSource()).catch(() => {});
    sourceReady = false;
    source = null;
    closeQuietly(ownSource);
    ownSource = null;
    inFlight = false; // a preview still out is closed when it lands (its session is over)
    canvas.width = 0; // free the canvas memory now
    canvas.height = 0;
    canvas.hidden = true;
  }

  return { enter, leave };
}

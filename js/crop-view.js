/* Corner editor – screen "crop", titled "Crop" like the page screen's button (docs/STAGE1-SPEC.md §8.1).
 *
 * Shows the photo with the page outline found by edge detection. The user drags the 4 corner
 * handles – or the 4 handles in the middle of the sides, which slide that whole side – until the
 * outline sits on the page. While a handle moves, a magnifier loupe shows the spot under it.
 * Auto re-runs edge detection, Full photo selects the whole picture, Rotate turns the page a
 * quarter turn clockwise and Next opens the filter screen.
 *
 * Rotate turns what is shown (photo, outline, handles and loupe), so the person sees the page the
 * way it will be saved – a "90°" badge alone went unnoticed and pages were saved sideways. Only
 * the view turns: corners stay in the photo's own (unturned) coordinates, as the spec requires,
 * and finger positions are mapped back through the turn.
 * Auto, Full photo and Rotate ignore taps in the first half second after the screen opens: an
 * extra tap meant for the camera's shutter (or the page screen's Crop button) lands on them.
 *
 * Params: { flow: 'new' | 'retake' | 'edit', docId, pageId, bitmap, corners, rotation = 0,
 *           filter, brightness, contrast }
 *   bitmap  – the full-size original. It belongs to the screen that opened us (camera or page
 *             screen): we never close it, and we stop using it in leave().
 *   corners – [[x, y] × 4], normalized 0..1 in the photo, ordered TL, TR, BR, BL.
 * Coming back from the filter screen (info.returning) keeps the user's corners and rotation, and
 * the filter choices it hands back ({ filterSettings }), so Next → Back → Next loses nothing.
 *
 * Drawing (memory and speed matter on iPhone):
 *  - One display-size copy of the photo (about the canvas size in device pixels) is made per
 *    visit with images.scaleBitmap and painted on the "base" canvas only when the layout changes.
 *    It is never turned itself: the canvas turns it while drawing, so Rotate costs no new copy.
 *  - The dimmed surroundings, the outline and the handles live on a second "overlay" canvas that
 *    is redrawn at most once per animation frame while something moves.
 *  - Only the loupe reads from the full-size photo, so the detail it shows is real.
 *  - Canvas sizes are capped, and every canvas is freed (width = height = 0) on leave.
 * Phone held sideways: css/editor.css moves the tools into a column on the right.
 */

import { FULL_CORNERS } from './config.js';

// ---------- tuning ----------
const PAD = 24;                 // CSS px kept free around the photo so handles on its edges stay reachable
const CORNER_R = 12;            // visible corner circle: 24 px
const HIT_R = 28;               // touch radius around a handle (56 px target; spec minimum 48)
const EDGE_HIT_BIAS = 1.15;     // edge handles count as a bit further away, so corners win close calls
const EDGE_HANDLE_MIN = 72;     // hide a side's middle handle when the side is shorter than this (CSS px)
const LOUPE_SIZE = 120;         // CSS px (keep in step with .ed-loupe in css/editor.css)
const LOUPE_ZOOM = 2.5;         // loupe magnification relative to how big the photo is shown
const LOUPE_GAP = 40;           // CSS px between the finger and the loupe
const LOUPE_MARGIN = 8;         // CSS px the loupe keeps from the stage edges
const MAX_CANVAS_PIXELS = 3e6;  // per canvas, in device pixels (two stage-sized canvases exist)
const MAX_DISPLAY_SIDE = 2048;  // long-edge cap of the display copy of the photo
const MIN_AREA = 0.004;         // smallest outline accepted, as a fraction of the photo's area
const ANIM_MS = 180;            // Auto / Full photo glide time
const TURN_MS = 220;            // Rotate: the picture swings round this fast
const SPINNER_DELAY = 250;      // only show "Opening the photo…" when it is actually slow
const GHOST_TAP_MS = 500;       // Auto, Full photo and Rotate ignore taps this soon after the screen opens

const HINTS = {
  ok: 'Drag the circles to the corners of the page.',
  invalid: 'The outline is crossed or bent. Put each circle on a corner of the page.',
  small: 'The outline is too small. Drag the corners further apart.',
};

// How the page is turned, in words (VoiceOver; the picture itself shows it).
const TURN_WORDS = { 0: 'Not turned', 90: 'Turned right', 180: 'Upside down', 270: 'Turned left' };

// ---------- pure helpers ----------
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Copy + check corners: 4 finite [x, y] pairs, clamped to 0..1. Anything else gives null. */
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

/** 0, 90, 180 or 270 (clockwise). */
function normRotation(r) {
  const n = Math.round((Number(r) || 0) / 90) * 90;
  return ((n % 360) + 360) % 360;
}

// The picture on screen is the photo turned `rot` degrees clockwise. These map between the two;
// both sides are normalized 0..1 (on screen: relative to the turned picture's box).
/** Point in the photo → the same point on the turned picture. */
function turnPoint(u, v, rot) {
  switch (rot) {
    case 90: return [1 - v, u];
    case 180: return [1 - u, 1 - v];
    case 270: return [v, 1 - u];
    default: return [u, v];
  }
}

/** Point on the turned picture → the same point in the photo (undoes turnPoint). */
function unturnPoint(s, t, rot) {
  switch (rot) {
    case 90: return [t, 1 - s];
    case 180: return [1 - s, 1 - t];
    case 270: return [1 - t, s];
    default: return [s, t];
  }
}

/** A movement on the turned picture → the same movement in the photo (a direction only turns back). */
function unturnVector(x, y, rot) {
  switch (rot) {
    case 90: return [y, -x];
    case 180: return [-x, -y];
    case 270: return [-y, x];
    default: return [x, y];
  }
}

function prefersReducedMotion() {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** A closed (or missing) ImageBitmap reports width/height 0. */
function usableBitmap(b) {
  return !!b && b.width > 0 && b.height > 0;
}

function closeQuietly(bitmap) {
  try { if (bitmap && typeof bitmap.close === 'function') bitmap.close(); } catch (e) { /* already closed */ }
}

/** Filter choices handed back by the filter screen; only well-formed values survive. */
function sanitizeFilterSettings(s) {
  if (!s || typeof s !== 'object') return null;
  const out = {};
  if (typeof s.filter === 'string' && s.filter) out.filter = s.filter;
  for (const key of ['brightness', 'contrast']) {
    const v = Math.round(Number(s[key]));
    if (Number.isFinite(v)) out[key] = Math.max(-100, Math.min(100, v));
  }
  return out;
}

/**
 * 'ok', 'invalid' (crossed, bent inwards or mirrored – the page would come out broken or as a
 * mirror image) or 'small'. Works in normalized coordinates: scaling x and y by the (positive)
 * photo size never flips the sign of a cross product, so the answer is the same as in pixels.
 */
function quadState(c) {
  let twiceArea = 0;
  for (let i = 0; i < 4; i++) {
    const p = c[i];
    const q = c[(i + 1) % 4];
    const r = c[(i + 2) % 4];
    // TL → TR → BR → BL runs clockwise on screen (y points down), which makes every turn's cross
    // product positive. A zero or negative one means a straight, crossed or dented outline.
    const cross = (q[0] - p[0]) * (r[1] - q[1]) - (q[1] - p[1]) * (r[0] - q[0]);
    if (!(cross > 1e-9)) return 'invalid';
    twiceArea += p[0] * q[1] - q[0] * p[1];
  }
  return twiceArea / 2 < MIN_AREA ? 'small' : 'ok';
}

function tracePolygon(ctx, pts) {
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
  ctx.closePath();
}

// ---------- the view ----------
export function createView(root, app) {
  const { ui, cv, images, pages, db } = app.services;
  const { el, icon } = ui;

  // ----- state -----
  let active = false;
  let session = 0;            // bumps on every enter/leave so late async results are ignored
  let params = {};            // params object of the current visit (same object = same visit)
  let corners = FULL_CORNERS.map((p) => p.slice());
  let rotation = 0;
  let filterSettings = null;  // filter choices handed back by the filter screen, kept for Next
  let editCount = 0;          // bumps on every change by the user (a slow Auto must not undo a drag)
  let bitmap = null;          // the full-size photo in use (params.bitmap or ownBitmap)
  let ownBitmap = null;       // full-size photo we loaded ourselves (edit flow fallback); we close it
  let display = null;         // display-size copy of the photo, or === bitmap when it is small already
  let displayOwned = false;   // true when `display` is our own copy (closed by us)
  let displayFor = 0;         // the long edge requested for `display` (stops endless re-requests)
  let displayJob = 0;         // id of the copy being made (0 = none)
  let jobSeq = 0;
  let ready = false;          // photo + layout + display copy ready: drawing and dragging allowed
  let layout = null;          // { w, h, dpr, scale, rot, imgX, imgY, dispW, dispH } in CSS px; the
                              // img*/disp* box is the picture as shown (turned by rot)
  let colors = null;
  let baseDirty = true;
  let raf = 0;
  let drag = null;            // the handle being dragged (see onPointerDown)
  let anim = null;            // { from, to, t0 } while corners glide after Auto / Full photo
  let turnAnims = [];         // the canvases' swing after Rotate (Web Animations)
  let autoBusy = false;
  let lastValidity = null;
  let statusTimer = 0;
  let enteredAt = 0;          // performance.now() when the screen opened (see tooSoon)

  // ----- DOM (built once; enter() only updates it) -----
  function toolButton(iconName, label, onClick) {
    const text = el('span', { class: 'ed-tool-label', text: label });
    const btn = el('button', { type: 'button', class: 'tool-btn ed-tool', on: { click: onClick } }, icon(iconName), text);
    return { btn, text };
  }

  const backBtn = el('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Back', on: { click: () => app.back() } },
    icon('back'));
  const header = el('header', { class: 'topbar' }, backBtn, el('h1', { class: 'topbar-title', text: 'Crop' }));

  const baseCanvas = el('canvas', { class: 'ed-crop-canvas', 'aria-hidden': 'true' });
  const overlay = el('canvas', { class: 'ed-crop-canvas ed-crop-overlay', role: 'img' });
  const loupe = el('canvas', { class: 'ed-loupe', 'aria-hidden': 'true', hidden: true });
  const statusSpin = el('div', { class: 'spinner', 'aria-hidden': 'true' });
  const statusText = el('p', { class: 'ed-status-text' });
  const status = el('div', { class: 'ed-status', role: 'status', hidden: true }, statusSpin, statusText);
  const stage = el('div', { class: 'ed-crop-stage' }, baseCanvas, overlay, loupe, status);

  const hint = el('p', { class: 'ed-hint', 'aria-live': 'polite' });
  // Says "Turned right" etc. to VoiceOver after Rotate (sighted people see the picture turn).
  const turnNote = el('p', { class: 'sr-only', role: 'status' });
  const auto = toolButton('auto', 'Auto', onAuto);
  const full = toolButton('photos', 'Full photo', onFull);
  const rot = toolButton('rotate', 'Rotate', onRotate);
  const nextBtn = el('button', { type: 'button', class: 'btn ed-next', on: { click: onNext } },
    el('span', { text: 'Next' }), icon('chevron-right'));
  const bar = el('footer', { class: 'bottombar ed-crop-bar' }, auto.btn, full.btn, rot.btn, nextBtn);

  root.textContent = '';
  root.classList.add('ed-crop');
  root.append(header, stage, hint, bar, turnNote);

  // Pointer events on the overlay; the stage has touch-action: none (css/editor.css), so a drag
  // never scrolls or zooms the page, and pointer capture keeps the drag alive outside the canvas.
  overlay.addEventListener('pointerdown', onPointerDown);
  overlay.addEventListener('pointermove', onPointerMove);
  overlay.addEventListener('pointerup', onPointerUp);
  overlay.addEventListener('pointercancel', onPointerUp);
  overlay.addEventListener('lostpointercapture', onLostCapture);

  const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(() => relayout()) : null;
  const schemeQuery = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  // ----- colours (theme variables + photo-overlay colours defined in css/editor.css) -----
  function readColors() {
    const cs = getComputedStyle(stage);
    const v = (name, fallback) => (cs.getPropertyValue(name) || '').trim() || fallback;
    colors = {
      line: v('--accent', '#2563eb'),
      bad: v('--bad', '#dc2626'),
      scrim: v('--ed-scrim', 'rgba(0, 0, 0, 0.45)'),
      handle: v('--ed-handle', '#ffffff'),
      halo: v('--ed-halo', 'rgba(0, 0, 0, 0.35)'),
      loupeBg: v('--ed-loupe-bg', '#000000'),
    };
  }

  function onSchemeChange() {
    if (!active) return;
    readColors();
    scheduleDraw();
  }

  function listenScheme(on) {
    if (!schemeQuery) return;
    if (typeof schemeQuery.addEventListener === 'function') {
      schemeQuery[on ? 'addEventListener' : 'removeEventListener']('change', onSchemeChange);
    } else if (typeof schemeQuery.addListener === 'function') {
      schemeQuery[on ? 'addListener' : 'removeListener'](onSchemeChange); // older Safari
    }
  }

  function onVisibility() {
    // iPhone may drop canvas contents while the app is in the background: paint again.
    if (document.visibilityState === 'visible' && active && ready) {
      baseDirty = true;
      scheduleDraw();
    }
  }

  // ----- status panel over the stage (loading / errors) -----
  function showStatus(text, spinner, delay = 0) {
    clearTimeout(statusTimer);
    statusTimer = 0;
    const show = () => {
      statusTimer = 0;
      statusText.textContent = text;
      statusSpin.hidden = !spinner;
      status.hidden = false;
    };
    if (delay > 0) statusTimer = setTimeout(show, delay);
    else show();
  }

  function hideStatus() {
    clearTimeout(statusTimer);
    statusTimer = 0;
    status.hidden = true;
  }

  // ----- layout -----
  function computeLayout() {
    const w = stage.clientWidth;
    const h = stage.clientHeight;
    if (!w || !h || !bitmap) return null;
    // The stage's padding is the safe area (notch side and home bar in landscape); keep the photo
    // inside it.
    const cs = getComputedStyle(stage);
    const padL = PAD + (parseFloat(cs.paddingLeft) || 0);
    const padR = PAD + (parseFloat(cs.paddingRight) || 0);
    const padT = PAD + (parseFloat(cs.paddingTop) || 0);
    const padB = PAD + (parseFloat(cs.paddingBottom) || 0);
    const availW = Math.max(1, w - padL - padR);
    const availH = Math.max(1, h - padT - padB);
    // Fit the picture as it is shown: a quarter turn swaps its width and height.
    const rot = rotation;
    const sideways = rot === 90 || rot === 270;
    const shownW = sideways ? bitmap.height : bitmap.width;
    const shownH = sideways ? bitmap.width : bitmap.height;
    const scale = Math.min(availW / shownW, availH / shownH); // CSS px per photo px
    const dispW = shownW * scale;
    const dispH = shownH * scale;
    // Sharp on Retina screens, but never more than MAX_CANVAS_PIXELS per canvas.
    let dpr = Math.min(window.devicePixelRatio || 1, 3);
    dpr = Math.max(1, Math.min(dpr, Math.sqrt(MAX_CANVAS_PIXELS / (w * h))));
    return {
      w, h, dpr, scale, rot, dispW, dispH,
      imgX: padL + (availW - dispW) / 2,
      imgY: padT + (availH - dispH) / 2,
    };
  }

  /** Re-measure the stage; resize the canvases and redraw when anything changed. */
  function relayout() {
    if (!active || !bitmap) return;
    const next = computeLayout();
    if (!next) return; // hidden or zero-sized; the ResizeObserver calls again when it has a size
    if (layout && next.w === layout.w && next.h === layout.h && next.dpr === layout.dpr &&
      next.scale === layout.scale && next.rot === layout.rot && next.imgX === layout.imgX && next.imgY === layout.imgY) return;
    if (drag) endDrag(); // the photo moved under the finger: stop the drag rather than jump
    layout = next;
    const pw = Math.round(next.w * next.dpr);
    const ph = Math.round(next.h * next.dpr);
    for (const c of [baseCanvas, overlay]) {
      if (c.width !== pw) c.width = pw;
      if (c.height !== ph) c.height = ph;
      c.style.width = next.w + 'px';
      c.style.height = next.h + 'px';
    }
    const ls = Math.round(LOUPE_SIZE * Math.min(window.devicePixelRatio || 1, 3));
    if (loupe.width !== ls) loupe.width = ls;
    if (loupe.height !== ls) loupe.height = ls;
    readColors();
    baseDirty = true;
    ensureDisplay();
    scheduleDraw();
  }

  // ----- display-size copy of the photo -----
  function releaseDisplay() {
    if (display && displayOwned) closeQuietly(display);
    display = null;
    displayOwned = false;
    displayFor = 0;
  }

  function markReady() {
    if (!ready) {
      ready = true;
      hideStatus();
      updateControls();
    }
    baseDirty = true;
    scheduleDraw();
  }

  /** Make sure `display` is big enough for the current layout (one scale per visit, normally). */
  function ensureDisplay() {
    if (!layout || !bitmap) return;
    const longEdge = Math.max(bitmap.width, bitmap.height);
    const need = Math.max(1, Math.min(MAX_DISPLAY_SIDE, Math.ceil(Math.max(layout.dispW, layout.dispH) * layout.dpr)));
    if (display) {
      const have = Math.max(display.width, display.height);
      // Already the full photo, or close enough (up to 10% upscaling is invisible), or we already
      // asked for this size and got what the scaler could give: keep it.
      if (display === bitmap || have >= need * 0.9 || displayFor >= need) { markReady(); return; }
    }
    if (need >= longEdge * 0.9) {
      // The photo itself is about display size: draw it directly instead of copying it.
      releaseDisplay();
      display = bitmap;
      displayOwned = false;
      markReady();
      return;
    }
    if (displayJob) return; // a copy is on its way; when it lands the size is checked again
    const job = ++jobSeq;
    const source = bitmap;
    displayJob = job;
    // displayJob is reset on enter/leave and job ids never repeat, so a late result from an
    // earlier visit can never be taken for the current one.
    const isCurrent = () => job === displayJob && active && source === bitmap;
    Promise.resolve()
      .then(() => images.scaleBitmap(source, need))
      .then((copy) => {
        if (!isCurrent()) { closeQuietly(copy); return; }
        displayJob = 0;
        if (!usableBitmap(copy)) {
          closeQuietly(copy);
          useFullPhotoForDisplay(new Error('The display copy came back empty'));
          return;
        }
        releaseDisplay();
        display = copy;
        displayOwned = true;
        displayFor = need;
        markReady();
        ensureDisplay(); // the stage may have grown while we waited
      }, (err) => {
        if (!isCurrent()) return;
        displayJob = 0;
        useFullPhotoForDisplay(err);
      })
      .catch((err) => console.error('Pocket Scanner: drawing the photo failed', err));
  }

  /** Fallback when no copy can be made: draw the full photo (slower to paint, still correct). */
  function useFullPhotoForDisplay(err) {
    console.warn('Pocket Scanner: no display copy of the photo; drawing the full photo instead', err);
    releaseDisplay();
    display = bitmap;
    displayOwned = false;
    markReady();
  }

  // ----- drawing -----
  function scheduleDraw() {
    if (!raf && active) raf = requestAnimationFrame(frame);
  }

  function frame(now) {
    raf = 0;
    if (!active || !ready || !layout) return;
    if (anim) stepAnimation(typeof now === 'number' ? now : performance.now());
    if (drag) applyDrag();
    if (baseDirty) drawBase();
    drawOverlay();
    if (drag) drawLoupe();
    updateValidity();
    if (anim) scheduleDraw();
  }

  /** Stage position (CSS px) of a normalized point in the photo, on the picture as shown (turned). */
  function toStage(p) {
    const [s, t] = turnPoint(p[0], p[1], layout.rot);
    return { x: layout.imgX + s * layout.dispW, y: layout.imgY + t * layout.dispH };
  }

  /** Stage position (CSS px) → normalized point in the photo, kept inside the photo. */
  function fromStage(x, y) {
    return unturnPoint(clamp01((x - layout.imgX) / layout.dispW), clamp01((y - layout.imgY) / layout.dispH), layout.rot);
  }

  function drawBase() {
    baseDirty = false;
    const L = layout;
    const ctx = baseCanvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, baseCanvas.width, baseCanvas.height);
    ctx.setTransform(baseCanvas.width / L.w, 0, 0, baseCanvas.height / L.h, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    // Turn the (unturned) photo about the centre of its box on the stage.
    const pw = bitmap.width * L.scale;
    const ph = bitmap.height * L.scale;
    ctx.translate(L.imgX + L.dispW / 2, L.imgY + L.dispH / 2);
    if (L.rot) ctx.rotate((L.rot * Math.PI) / 180);
    ctx.drawImage(display || bitmap, -pw / 2, -ph / 2, pw, ph);
  }

  function edgeHandleShown(a, b) {
    return Math.hypot(b.x - a.x, b.y - a.y) >= EDGE_HANDLE_MIN;
  }

  function drawOverlay() {
    const L = layout;
    const ctx = overlay.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, overlay.width, overlay.height);
    ctx.setTransform(overlay.width / L.w, 0, 0, overlay.height / L.h, 0, 0);
    const pts = corners.map(toStage);
    const lineColor = quadState(corners) === 'ok' ? colors.line : colors.bad;

    // Dim the photo outside the outline (even-odd: photo rectangle minus the outline).
    ctx.beginPath();
    ctx.rect(L.imgX, L.imgY, L.dispW, L.dispH);
    tracePolygon(ctx, pts);
    ctx.fillStyle = colors.scrim;
    ctx.fill('evenodd');

    // Outline: a dark halo under the coloured line keeps it visible on light and dark surfaces.
    ctx.beginPath();
    tracePolygon(ctx, pts);
    ctx.lineJoin = 'round';
    ctx.lineWidth = 5;
    ctx.strokeStyle = colors.halo;
    ctx.stroke();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = lineColor;
    ctx.stroke();

    for (let i = 0; i < 4; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % 4];
      if (edgeHandleShown(a, b)) drawEdgeHandle(ctx, a, b, !!drag && drag.kind === 'edge' && drag.index === i, lineColor);
    }
    for (let i = 0; i < 4; i++) {
      drawCornerHandle(ctx, pts[i], !!drag && drag.kind === 'corner' && drag.index === i, lineColor);
    }
  }

  function drawCornerHandle(ctx, p, isActive, lineColor) {
    // The handle being dragged becomes a bigger, hollow ring: the loupe shows the detail.
    const r = isActive ? CORNER_R + 4 : CORNER_R;
    ctx.beginPath();
    ctx.arc(p.x, p.y, r + 2.5, 0, Math.PI * 2);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = colors.halo;
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    if (!isActive) {
      ctx.globalAlpha = 0.35; // see-through, so the page corner under the circle stays visible
      ctx.fillStyle = colors.handle;
      ctx.fill();
      ctx.globalAlpha = 1;
    }
    ctx.lineWidth = 3;
    ctx.strokeStyle = lineColor;
    ctx.stroke();
  }

  function drawEdgeHandle(ctx, a, b, isActive, lineColor) {
    // A small pill lying along the side, in the middle of it.
    const half = isActive ? 16 : 13;
    const r = 4;
    ctx.save();
    ctx.translate((a.x + b.x) / 2, (a.y + b.y) / 2);
    ctx.rotate(Math.atan2(b.y - a.y, b.x - a.x));
    ctx.beginPath();
    ctx.moveTo(-half + r, -r);
    ctx.lineTo(half - r, -r);
    ctx.arc(half - r, 0, r, -Math.PI / 2, Math.PI / 2);
    ctx.lineTo(-half + r, r);
    ctx.arc(-half + r, 0, r, Math.PI / 2, Math.PI * 1.5);
    ctx.closePath();
    ctx.fillStyle = isActive ? lineColor : colors.handle;
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = lineColor;
    ctx.stroke();
    ctx.restore();
  }

  /** Where the dragged handle is, in photo pixels (the loupe's centre). */
  function handlePhotoPoint(d) {
    const W = bitmap.width;
    const H = bitmap.height;
    if (d.kind === 'corner') return { x: corners[d.index][0] * W, y: corners[d.index][1] * H };
    return {
      x: ((corners[d.a][0] + corners[d.b][0]) / 2) * W,
      y: ((corners[d.a][1] + corners[d.b][1]) / 2) * H,
    };
  }

  function drawLoupe() {
    const L = layout;
    const d = drag;
    const size = loupe.width;            // device px
    if (!size) return;
    const k = size / LOUPE_SIZE;         // device px per CSS px
    const ctx = loupe.getContext('2d');
    const h = handlePhotoPoint(d);
    const zoom = LOUPE_ZOOM * L.scale * k; // device px per photo px inside the loupe
    const half = size / 2 / zoom;          // photo px from the centre to the rim
    const c = size / 2;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, size, size);
    ctx.save();
    ctx.beginPath();
    ctx.arc(c, c, c, 0, Math.PI * 2);
    ctx.clip();
    ctx.fillStyle = colors.loupeBg; // shows beyond the photo's edges
    ctx.fillRect(0, 0, size, size);
    // Photo coordinates from here on: the handle at the loupe's centre, turned like the picture on
    // the stage. (A quarter turn maps the square around the handle onto itself, so the source
    // rectangle below is the same whatever the rotation.)
    ctx.translate(c, c);
    if (L.rot) ctx.rotate((L.rot * Math.PI) / 180);
    // Clip the source rectangle to the photo ourselves: Safari can draw nothing at all when the
    // source rectangle reaches outside the image.
    const x0 = Math.max(0, h.x - half);
    const y0 = Math.max(0, h.y - half);
    const x1 = Math.min(bitmap.width, h.x + half);
    const y1 = Math.min(bitmap.height, h.y + half);
    if (x1 > x0 && y1 > y0) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, x0, y0, x1 - x0, y1 - y0,
        (x0 - h.x) * zoom, (y0 - h.y) * zoom, (x1 - x0) * zoom, (y1 - y0) * zoom);
    }
    // The outline, magnified, so it can be lined up exactly with the paper's edge.
    ctx.beginPath();
    tracePolygon(ctx, corners.map((p) => ({ x: (p[0] * bitmap.width - h.x) * zoom, y: (p[1] * bitmap.height - h.y) * zoom })));
    ctx.lineJoin = 'round';
    ctx.lineWidth = 2 * k;
    ctx.strokeStyle = quadState(corners) === 'ok' ? colors.line : colors.bad;
    ctx.stroke();
    ctx.restore();

    // Crosshair (gap in the middle so the exact spot stays visible): dark under light.
    const arm = 14 * k;
    const gap = 4 * k;
    ctx.lineCap = 'round';
    for (const [width, color] of [[4 * k, colors.halo], [1.5 * k, colors.handle]]) {
      ctx.beginPath();
      ctx.moveTo(c - arm, c); ctx.lineTo(c - gap, c);
      ctx.moveTo(c + gap, c); ctx.lineTo(c + arm, c);
      ctx.moveTo(c, c - arm); ctx.lineTo(c, c - gap);
      ctx.moveTo(c, c + gap); ctx.lineTo(c, c + arm);
      ctx.lineWidth = width;
      ctx.strokeStyle = color;
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.arc(c, c, c - 1.5 * k, 0, Math.PI * 2);
    ctx.lineWidth = 3 * k;
    ctx.strokeStyle = colors.handle;
    ctx.stroke();

    // Above the finger, so the finger doesn't hide it; below when there is no room at the top.
    let x = d.fingerX - LOUPE_SIZE / 2;
    let y = d.fingerY - LOUPE_GAP - LOUPE_SIZE;
    if (y < LOUPE_MARGIN) y = d.fingerY + LOUPE_GAP;
    x = Math.max(LOUPE_MARGIN, Math.min(L.w - LOUPE_SIZE - LOUPE_MARGIN, x));
    y = Math.max(LOUPE_MARGIN, Math.min(L.h - LOUPE_SIZE - LOUPE_MARGIN, y));
    loupe.style.transform = 'translate3d(' + Math.round(x) + 'px, ' + Math.round(y) + 'px, 0)';
    loupe.hidden = false;
  }

  // ----- corner animation (Auto / Full photo) -----
  function animateTo(target) {
    anim = { from: corners.map((p) => p.slice()), to: target.map((p) => p.slice()), t0: performance.now() };
    scheduleDraw();
  }

  function stepAnimation(now) {
    const t = Math.min(1, Math.max(0, (now - anim.t0) / ANIM_MS));
    const e = 1 - Math.pow(1 - t, 3); // ease-out
    const { from, to } = anim;
    corners = from.map((p, i) => [p[0] + (to[i][0] - p[0]) * e, p[1] + (to[i][1] - p[1]) * e]);
    if (t >= 1) {
      corners = to;
      anim = null;
    }
  }

  function finishAnimation() {
    if (!anim) return;
    corners = anim.to;
    anim = null;
  }

  // ----- dragging -----
  function hitTest(x, y) {
    const pts = corners.map(toStage);
    let best = null;
    let bestDist = HIT_R;
    for (let i = 0; i < 4; i++) {
      const dist = Math.hypot(pts[i].x - x, pts[i].y - y);
      if (dist <= bestDist) { best = { kind: 'corner', index: i, x: pts[i].x, y: pts[i].y }; bestDist = dist; }
    }
    for (let i = 0; i < 4; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % 4];
      if (!edgeHandleShown(a, b)) continue;
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      const dist = Math.hypot(mx - x, my - y) * EDGE_HIT_BIAS;
      if (dist < bestDist) { best = { kind: 'edge', index: i, x: mx, y: my }; bestDist = dist; }
    }
    return best;
  }

  function onPointerDown(e) {
    if (!ready || !layout || drag) return; // one finger at a time
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    finishTurn(); // the canvases must sit still where the finger lands
    const rect = overlay.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    finishAnimation();
    const hit = hitTest(x, y);
    if (!hit) return;
    e.preventDefault();
    try { overlay.setPointerCapture(e.pointerId); } catch (err) { /* capture is a nicety, not required */ }
    const d = { pointerId: e.pointerId, rect, kind: hit.kind, index: hit.index, startX: x, startY: y, fingerX: x, fingerY: y };
    if (hit.kind === 'corner') {
      // Keep the finger's offset from the handle centre, so the handle doesn't jump to the finger.
      d.offX = hit.x - x;
      d.offY = hit.y - y;
    } else {
      // A side moves along its own normal; work in photo pixels so "normal" is truly perpendicular.
      const W = bitmap.width;
      const H = bitmap.height;
      d.a = hit.index;
      d.b = (hit.index + 1) % 4;
      d.ax = corners[d.a][0] * W;
      d.ay = corners[d.a][1] * H;
      d.bx = corners[d.b][0] * W;
      d.by = corners[d.b][1] * H;
      const len = Math.hypot(d.bx - d.ax, d.by - d.ay);
      d.free = !(len > 1e-6); // a zero-length side has no direction: just follow the finger
      d.nx = d.free ? 0 : -(d.by - d.ay) / len;
      d.ny = d.free ? 0 : (d.bx - d.ax) / len;
    }
    drag = d;
    editCount++;
    scheduleDraw();
  }

  function onPointerMove(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    e.preventDefault();
    drag.fingerX = e.clientX - drag.rect.left;
    drag.fingerY = e.clientY - drag.rect.top;
    scheduleDraw(); // the move itself is applied once per frame in frame()
  }

  function onPointerUp(e) {
    if (!drag || e.pointerId !== drag.pointerId) return;
    // pointercancel may carry no usable position: keep the last applied one.
    if (e.type === 'pointerup') {
      drag.fingerX = e.clientX - drag.rect.left;
      drag.fingerY = e.clientY - drag.rect.top;
      if (ready && layout) applyDrag();
    }
    endDrag();
  }

  function onLostCapture(e) {
    if (drag && e.pointerId === drag.pointerId) endDrag();
  }

  function endDrag() {
    const d = drag;
    if (!d) return;
    drag = null; // cleared first: releasing capture fires lostpointercapture, which re-enters here
    try {
      if (overlay.hasPointerCapture && overlay.hasPointerCapture(d.pointerId)) overlay.releasePointerCapture(d.pointerId);
    } catch (err) { /* already released */ }
    loupe.hidden = true;
    scheduleDraw();
  }

  /** Move the dragged handle to follow the finger (clamped inside the photo). */
  function applyDrag() {
    const d = drag;
    const L = layout;
    if (d.kind === 'corner') {
      corners[d.index] = fromStage(d.fingerX + d.offX, d.fingerY + d.offY);
      return;
    }
    // Side: slide both of its corners along the side's normal by how far the finger moved across
    // the side. Each corner is clamped on its own, so a side pushed against the photo's border
    // pivots and ends up flush with it instead of stopping short. The finger moves on the turned
    // picture: turn its movement back into the photo first.
    const W = bitmap.width;
    const H = bitmap.height;
    let [mx, my] = unturnVector((d.fingerX - d.startX) / L.scale, (d.fingerY - d.startY) / L.scale, L.rot);
    if (!d.free) {
      const t = mx * d.nx + my * d.ny;
      mx = t * d.nx;
      my = t * d.ny;
    }
    corners[d.a] = [clamp01((d.ax + mx) / W), clamp01((d.ay + my) / H)];
    corners[d.b] = [clamp01((d.bx + mx) / W), clamp01((d.by + my) / H)];
  }

  // ----- controls -----
  function updateValidity() {
    const v = quadState(corners);
    if (v !== lastValidity) { // only touch the live region when the message really changes
      lastValidity = v;
      hint.textContent = HINTS[v];
      hint.classList.toggle('ed-hint-bad', v !== 'ok');
    }
    nextBtn.disabled = !ready || v !== 'ok';
  }

  function updateControls() {
    auto.btn.disabled = !ready || autoBusy;
    full.btn.disabled = !ready;
    rot.btn.disabled = !ready;
    updateValidity();
  }

  function updateRotation() {
    const words = TURN_WORDS[rotation];
    rot.btn.dataset.rotation = String(rotation); // also a stable hook for tests
    rot.btn.setAttribute('aria-label', rotation ? 'Rotate. Page ' + words.toLowerCase() + '.' : 'Rotate');
    overlay.setAttribute('aria-label', 'Photo with the page outline' + (rotation ? ', ' + words.toLowerCase() : '') +
      '. Drag the circles to the corners of the page.');
  }

  function setAutoBusy(on) {
    autoBusy = on;
    auto.text.textContent = on ? 'Finding…' : 'Auto';
    auto.btn.setAttribute('aria-busy', String(on));
    updateControls();
  }

  /**
   * An extra tap meant for the screen before (the camera's shutter sits on Rotate, the page
   * screen's Crop on Auto) must not turn the page or move the outline. app.js already ignores taps
   * for 350 ms after a screen switch; these tools wait a little longer. Only real taps count
   * (keyboard activation has detail 0, clicks made by code aren't trusted).
   */
  function tooSoon(e) {
    return !!e && e.isTrusted && e.detail > 0 && performance.now() - enteredAt < GHOST_TAP_MS;
  }

  function onAuto(e) {
    if (tooSoon(e) || !ready || autoBusy) return;
    runAuto();
  }

  async function runAuto() {
    const s = session;
    const edits = editCount;
    const source = bitmap;
    setAutoBusy(true);
    let result = null;
    let failed = false;
    try {
      result = await cv.detectImage(source);
    } catch (err) {
      failed = true;
      console.warn('Pocket Scanner: edge detection failed', err);
    }
    if (s !== session) return; // screen left meanwhile
    setAutoBusy(false);
    if (editCount !== edits) return; // the user moved a handle meanwhile: keep their work
    const found = result && sanitizeCorners(result.corners);
    if (found) {
      editCount++;
      animateTo(found);
      return;
    }
    ui.toast(failed
      ? 'Couldn\'t look for the page edges. Drag the corners yourself.'
      : 'Couldn\'t find the page edges. Drag the corners yourself.');
  }

  function onFull(e) {
    if (tooSoon(e) || !ready) return;
    editCount++;
    animateTo(FULL_CORNERS);
  }

  function onRotate(e) {
    if (tooSoon(e) || !ready || !layout) return;
    finishTurn();
    const prevScale = layout.scale;
    rotation = (rotation + 90) % 360;
    updateRotation();
    turnNote.textContent = TURN_WORDS[rotation];
    relayout(); // the turned picture gets its own fit (a quarter turn swaps width and height)
    // Paint the turned picture now, so the swing below starts from it rather than from the old frame.
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    frame(performance.now());
    animateTurn(prevScale);
  }

  /** Swing both canvases from the old orientation and size into the new one (purely visual). */
  function animateTurn(prevScale) {
    if (!layout || typeof baseCanvas.animate !== 'function' || prefersReducedMotion()) return;
    const origin = (layout.imgX + layout.dispW / 2) + 'px ' + (layout.imgY + layout.dispH / 2) + 'px';
    const k = prevScale / layout.scale;
    const frames = [
      { transformOrigin: origin, transform: 'rotate(-90deg) scale(' + k + ')' },
      { transformOrigin: origin, transform: 'none' },
    ];
    turnAnims = [baseCanvas, overlay].map((c) => {
      try { return c.animate(frames, { duration: TURN_MS, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' }); } catch (e) { return null; }
    }).filter(Boolean);
  }

  function finishTurn() {
    for (const a of turnAnims) { try { a.finish(); } catch (e) { /* already over */ } }
    turnAnims = [];
  }

  function onNext() {
    finishAnimation();
    if (!ready || quadState(corners) !== 'ok') return;
    // Everything the opener gave us (flow, ids, bitmap, look) + the corners/rotation chosen here,
    // + filter choices remembered from an earlier visit to the filter screen.
    app.navigate('filters', Object.assign({}, params, filterSettings || {}, {
      corners: corners.map((p) => [p[0], p[1]]),
      rotation,
    }));
  }

  // ----- loading the photo -----
  async function prepare(s, sameVisit) {
    let source = usableBitmap(params.bitmap) ? params.bitmap : null;
    const missingGeometry = !sameVisit && (!sanitizeCorners(params.corners) || params.rotation == null);
    // Edit flow: fill in whatever the page screen didn't hand over (or already closed) from the
    // saved page, so editing starts from the page's real corners.
    if (params.flow === 'edit' && params.pageId != null && (!source || missingGeometry)) {
      showStatus('Opening the photo…', true, SPINNER_DELAY);
      try {
        const page = await db.getPage(params.pageId);
        if (s !== session) return;
        if (!page) throw new Error('This page no longer exists');
        if (missingGeometry && editCount === 0) {
          const saved = sanitizeCorners(page.corners);
          if (!sanitizeCorners(params.corners) && saved) corners = saved;
          if (params.rotation == null && page.rotation != null) rotation = normRotation(page.rotation);
          updateRotation();
          updateValidity();
        }
        if (!source) {
          const own = await pages.loadOriginalBitmap(page);
          if (s !== session) { closeQuietly(own); return; }
          ownBitmap = own;
          source = own;
        }
      } catch (err) {
        if (s !== session) return;
        console.warn('Pocket Scanner: could not open the page photo', err);
        if (!source) {
          showStatus('Couldn\'t open the photo. Go back and try again.', false);
          return;
        }
      }
    }
    if (!usableBitmap(source)) {
      showStatus('This photo is no longer available. Go back and take it again.', false);
      return;
    }
    bitmap = source;
    relayout(); // sizes the canvases, makes the display copy, draws
    if (!ready) showStatus('Opening the photo…', true, SPINNER_DELAY);
  }

  // ----- screen lifecycle -----
  function enter(p, info) {
    const s = ++session;
    active = true;
    enteredAt = performance.now();
    const nextParams = p || {};
    const sameVisit = !!(info && info.returning) && nextParams === params;
    params = nextParams;
    if (!sameVisit) {
      corners = sanitizeCorners(params.corners) || FULL_CORNERS.map((q) => q.slice());
      rotation = normRotation(params.rotation);
      filterSettings = null;
      editCount = 0;
    }
    const handedBack = info && info.result && info.result.filterSettings;
    if (handedBack) filterSettings = sanitizeFilterSettings(handedBack);

    ready = false;
    layout = null;
    drag = null;
    anim = null;
    finishTurn();
    lastValidity = null;
    displayJob = 0;
    loupe.hidden = true;
    turnNote.textContent = '';
    hideStatus();
    setAutoBusy(false);
    updateRotation();
    updateControls();
    readColors();

    if (resizeObserver) resizeObserver.observe(stage);
    else window.addEventListener('resize', relayout);
    document.addEventListener('visibilitychange', onVisibility);
    listenScheme(true);
    return prepare(s, sameVisit);
  }

  function leave() {
    finishAnimation(); // keep the final corners in case we come back
    finishTurn();
    active = false;
    session++;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    endDrag();
    hideStatus();
    if (resizeObserver) resizeObserver.disconnect();
    else window.removeEventListener('resize', relayout);
    document.removeEventListener('visibilitychange', onVisibility);
    listenScheme(false);
    displayJob = 0; // a copy still being made is closed when it lands
    releaseDisplay();
    closeQuietly(ownBitmap);
    ownBitmap = null;
    bitmap = null;  // the opener's photo: never closed here, only no longer used
    ready = false;
    layout = null;
    for (const c of [baseCanvas, overlay, loupe]) { c.width = 0; c.height = 0; } // free canvas memory now
    loupe.hidden = true;
  }

  return { enter, leave };
}

/* Page screen (screen 'page'): one page of a document, big.
 *
 * - Shows the processed page fitted to the screen. Pinch with two fingers to zoom (1× to 4×, around
 *   the spot between the fingers); double-tap toggles 2× zoom at the tapped spot (or back to fit).
 *   While zoomed, drag to look around. Not zoomed: swipe left/right (or the ‹ › buttons, or the
 *   arrow keys on a desktop) for the next/previous page. Title "Page 3 of 12".
 * - The ‹ › buttons fade out 1.5 s after a page appears, so they don't cover its text; tapping the
 *   page brings them back. They are hidden while zoomed. Faded buttons stay in the accessibility
 *   tree (VoiceOver can still use them) and show again when they get keyboard focus. A tap that
 *   brings them back never also presses them: they take no taps for a moment (armNav), and a tap
 *   whose finger went down while they were out of sight is a tap on the page (onNavClick), so a
 *   tap or double tap (zoom) near the edge never turns the page.
 * - Actions: Crop (opens the corner editor with the original photo), Filters (filter screen
 *   directly), Rotate, Retake (camera), Picture (share the page as a JPG; download as fallback),
 *   Delete. Rotate, Delete and a saved edit or retake each show a toast with Undo, which undoes
 *   exactly that change. When an older toast's Undo was refused while the change was saving ("That
 *   can't be undone any more."), the change's toast waits until that message has been up for 2 s
 *   (document-view.js reportChange), so it can be read. ⋯: Move earlier / Move later.
 *
 * iPhone notes:
 * - The share sheet only opens when navigator.share() is called straight from the tap, so the
 *   page's JPEG Blob is kept ready and the File is built synchronously in the tap handler.
 * - Memory: only one full-size picture is decoded at a time. The <img> is swapped only after the
 *   next picture has decoded, and the old object URL is revoked. Leaving the screen frees the
 *   picture. The original bitmap loaded for Crop/Filters is owned here: it is closed when this
 *   screen is entered again (info.returning) or when we leave without handing it over.
 * - Zoom changes the image's real size (not a CSS scale), so text stays sharp when zoomed. Only
 *   while the fingers are still pinching is a cheap CSS scale used; the real size is set when they
 *   lift.
 *
 * Contract: docs/STAGE1-SPEC.md §9.3.
 */

import { FULL_CORNERS, MAX_SIDE, PREVIEW_SOURCE_SIDE } from './config.js';
import { actionSheet, reportChange, toastFailure, undoAction, undoTarget } from './document-view.js';

const ZOOM = 2;             // double-tap zoom
const MAX_ZOOM = 4;         // pinch zoom limit
const SNAP_TO_FIT = 1.05;   // a pinch that ends below this zoom goes back to fit
const NAV_FADE_MS = 1500;   // the ‹ › buttons fade out this long after a page appears or a tap
const NAV_FADE_OUT_MS = 300; // ...over this long (css/library.css); they can be tapped until it ends
const NAV_ARMING_MS = 350;  // ‹ › brought back by a tap on the page take no taps this long
const PRESS_MEMORY_MS = 1000; // a click this long after its press still counts as that press's
const DOUBLE_TAP_MS = 320;
const DOUBLE_TAP_PX = 30;
const TAP_SLOP = 10;        // px a finger may move and still count as a tap
const VIEW_PADDING = 12;    // px around the fitted page
const SPINNER_DELAY = 200;  // ms before a spinner appears (avoids a flash for quick loads)

export function createView(root, app) {
  const { db, pages, share, ui, undo } = app.services;
  const { el, icon } = ui;

  // ---------- state ----------
  let params = null;        // the screen stack's params object: kept pointing at the page shown
  let docId = null;
  let doc = null;
  let pageIds = [];
  let index = -1;
  let currentId = null;     // id of the page shown (or being loaded)
  let page = null;          // its record
  let shownKey = null;      // blobs.processed key of the picture on screen
  let shownPageId = null;   // id of the page whose picture is on screen
  let blob = null;          // its JPEG (also used for the JPG share File)
  let url = null;           // object URL of the <img>
  let natural = { w: 0, h: 0 };
  let preparedFile = null;  // the JPG File for the share sheet
  let preparedBlob = null;
  let active = false;
  let session = 0;          // bumped on enter/leave so late async results are dropped
  let loadTicket = 0;       // bumped on every page load (latest wins)
  let busy = false;         // an action (rotate, delete, opening an editor…) is running
  let loading = false;
  let spinnerTimer = 0;
  let refreshTimer = 0;
  let editBitmap = null;    // original handed to the crop/filters screen (we close it)
  let editHandedOff = false;
  let editUndoSeq = 0;      // newest undo step of this document when an edit/retake started
  let navTimer = 0;
  let navArmTimer = 0;
  // The newest press (finger or mouse) on the viewer: where it went down, and whether ‹ › were out
  // of reach then (faded, hidden while zoomed, or just coming back). See onNavClick().
  let lastPress = { target: null, navHidden: false, at: -Infinity };

  // Zoom/pan: the picture's top-left corner (x, y) inside the viewer, and its size fitW/fitH × scale.
  // sized = the scale the <img> has its real size for (it differs from scale only while pinching).
  const view = { scale: 1, sized: 1, x: 0, y: 0, fitW: 0, fitH: 0, cw: 0, ch: 0, dragX: 0 };

  // ---------- layout (built once) ----------
  const title = el('h1', { class: 'topbar-title center', text: 'Page' });
  const moreBtn = el('button', { class: 'icon-btn', type: 'button', 'aria-label': 'More options', on: { click: openMenu } }, icon('more'));
  const header = el('header', { class: 'topbar' },
    el('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Back to pages', on: { click: () => app.back() } }, icon('back')),
    title, moreBtn);

  let img = makeImg();
  const message = el('p', { class: 'lib-viewer-msg muted', hidden: true });
  const spinner = el('div', { class: 'lib-viewer-busy', hidden: true, role: 'status', 'aria-label': 'Loading' }, el('div', { class: 'spinner' }));
  const prevBtn = el('button', {
    class: 'icon-btn lib-nav-btn lib-nav-prev', type: 'button', 'aria-label': 'Previous page', on: { click: (e) => onNavClick(e, -1) },
  }, icon('chevron-left'));
  const nextBtn = el('button', {
    class: 'icon-btn lib-nav-btn lib-nav-next', type: 'button', 'aria-label': 'Next page', on: { click: (e) => onNavClick(e, 1) },
  }, icon('chevron-right'));
  const viewer = el('div', { class: 'lib-viewer' }, img, message, spinner, prevBtn, nextBtn);

  const cropBtn = toolButton('crop', 'Crop', () => openEditor('crop'));
  const filtersBtn = toolButton('sliders', 'Filters', () => openEditor('filters'));
  const rotateBtn = toolButton('rotate', 'Rotate', onRotate);
  const retakeBtn = toolButton('retake', 'Retake', onRetake);
  const jpgBtn = toolButton('share', 'Picture', onShareJpg);
  const deleteBtn = toolButton('trash', 'Delete', onDelete);
  deleteBtn.classList.add('lib-tool-danger');
  jpgBtn.setAttribute('aria-label', 'Share this page as a picture');
  const actionButtons = [cropBtn, filtersBtn, rotateBtn, retakeBtn, jpgBtn, deleteBtn];
  const footer = el('footer', { class: 'bottombar lib-page-actions' }, ...actionButtons);

  root.textContent = '';
  root.append(header, viewer, footer);

  function toolButton(iconName, label, onClick) {
    return el('button', { class: 'tool-btn', type: 'button', on: { click: onClick } }, icon(iconName), el('span', { text: label }));
  }

  function makeImg() {
    return el('img', { class: 'lib-photo', alt: '', draggable: 'false', hidden: true });
  }

  // ---------- chrome: title, buttons, spinner ----------
  function updateChrome() {
    const n = pageIds.length;
    title.textContent = n && index >= 0 ? 'Page ' + (index + 1) + ' of ' + n : 'Page';
    prevBtn.disabled = busy || index <= 0;
    nextBtn.disabled = busy || index < 0 || index >= n - 1;
    prevBtn.hidden = nextBtn.hidden = n <= 1;
    const ready = !!page && !busy;
    for (const b of actionButtons) b.disabled = !ready;
    jpgBtn.disabled = !ready || !blob;
    moreBtn.disabled = busy || n <= 1;
    img.alt = index >= 0 ? 'Page ' + (index + 1) : '';
  }

  function setBusy(on) {
    busy = on;
    updateChrome();
    updateSpinner();
  }

  /** Loading a picture: the spinner appears only if it takes longer than SPINNER_DELAY. */
  function setLoading(on) {
    clearTimeout(spinnerTimer);
    spinnerTimer = 0;
    loading = false;
    if (on) {
      spinnerTimer = setTimeout(() => {
        spinnerTimer = 0;
        loading = true;
        updateSpinner();
      }, SPINNER_DELAY);
    }
    updateSpinner();
  }

  function updateSpinner() {
    spinner.hidden = !(busy || loading);
  }

  function showMessage(text) {
    message.textContent = text;
    message.hidden = !text;
  }

  /**
   * Show the ‹ › buttons, then fade them out after NAV_FADE_MS so they don't cover the page. While
   * they fade (lib-nav-fading) they can still be tapped, as long as they can be seen; once invisible
   * (lib-nav-faded) taps go to the page. With reduced motion they vanish at once, so no fading stage.
   */
  function showNav() {
    clearTimeout(navTimer);
    viewer.classList.remove('lib-nav-fading', 'lib-nav-faded');
    navTimer = setTimeout(() => {
      const fadeOut = reducedMotion() ? 0 : NAV_FADE_OUT_MS;
      if (!fadeOut) {
        navTimer = 0;
        viewer.classList.add('lib-nav-faded');
        return;
      }
      viewer.classList.add('lib-nav-fading');
      navTimer = setTimeout(() => {
        navTimer = 0;
        viewer.classList.add('lib-nav-faded');
        viewer.classList.remove('lib-nav-fading');
      }, fadeOut);
    }, NAV_FADE_MS);
  }

  /** Keep the ‹ › buttons visible (no fading), e.g. while a page loads or can't be shown. */
  function keepNav() {
    clearTimeout(navTimer);
    navTimer = 0;
    viewer.classList.remove('lib-nav-fading', 'lib-nav-faded');
  }

  /** True while ‹ › can't be tapped: faded, hidden while zoomed, or just brought back (armNav). */
  function navOutOfReach() {
    const c = viewer.classList;
    return c.contains('lib-nav-faded') || c.contains('lib-zoomed') || c.contains('lib-nav-arming');
  }

  /**
   * ‹ › that a tap on the page brings back take no taps for NAV_ARMING_MS (class lib-nav-arming,
   * css/library.css): that tap's own click, and the second tap of a double tap (zoom), must reach
   * the page, not the button that has just appeared under the finger. They show at once.
   */
  function armNav() {
    clearTimeout(navArmTimer);
    viewer.classList.add('lib-nav-arming');
    navArmTimer = setTimeout(() => {
      navArmTimer = 0;
      viewer.classList.remove('lib-nav-arming');
    }, NAV_ARMING_MS);
  }

  function disarmNav() {
    clearTimeout(navArmTimer);
    navArmTimer = 0;
    viewer.classList.remove('lib-nav-arming');
  }

  /**
   * ‹ › tapped. A real tap (a pointer click: trusted, detail > 0) whose finger went down on the page
   * while the buttons were out of reach is a tap on the page, not on the button: it brought them
   * back (onTap) and must not also turn the page, even when its click arrives after armNav's moment
   * (a slow tap, or a late click on the iPhone). Keyboard and VoiceOver activation (detail 0) and a
   * tap that went down on the button itself always work.
   */
  function onNavClick(e, delta) {
    const p = lastPress;
    const fromPage = p.navHidden && p.target !== e.currentTarget && performance.now() - p.at < PRESS_MEMORY_MS;
    if (e.isTrusted && e.detail > 0 && fromPage) return;
    go(delta);
  }

  // ---------- loading ----------
  function scheduleRefresh(delay = 120) {
    if (!active) return;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = 0;
      refresh();
    }, delay);
  }

  /** Re-read the document, then show the current page (or its neighbour if it went away). */
  async function refresh({ reload = false } = {}) {
    if (!active) return;
    const my = session;
    let record;
    try {
      record = await db.getDoc(docId);
    } catch (err) {
      console.error('Pocket Scanner: loading the document failed', err);
      if (my === session && !url) {
        setLoading(false);
        showMessage('Couldn\'t open this page. Go back and try again.');
      }
      return;
    }
    if (my !== session) return;
    if (!record) {
      ui.toast('This document no longer exists.');
      app.home();
      return;
    }
    doc = record;
    pageIds = (record.pageIds || []).slice();
    if (!pageIds.length) {
      app.back(); // the document screen shows "No pages yet"
      return;
    }
    let i = pageIds.indexOf(currentId);
    if (i < 0) i = clamp(index, 0, pageIds.length - 1); // our page went away: show its neighbour
    await showIndex(i, { reload });
  }

  /** Show page number i (0-based). Reloads the picture only if it changed (or reload is set). */
  async function showIndex(i, { reload = false } = {}) {
    const id = pageIds[i];
    const samePage = !!page && page.id === id && id === currentId;
    index = i;
    currentId = id;
    if (params) params.pageId = id; // coming back to this screen shows this page, not the first one
    const ticket = ++loadTicket;
    const my = session;
    if (!samePage) {
      // Another page: the old picture fades out while the next one loads.
      page = null;
      img.classList.add('lib-leaving');
      view.scale = 1;
      view.dragX = 0;
      viewer.classList.remove('lib-zoomed');
      lastTap = null;
    }
    updateChrome();

    let record;
    try {
      record = await db.getPage(id);
    } catch (err) {
      console.error('Pocket Scanner: loading the page failed', err);
      record = null;
    }
    if (ticket !== loadTicket || my !== session) return;
    if (!record) {
      setLoading(false);
      showMessage('Couldn\'t load this page. Go back and try again.');
      keepNav();
      updateChrome();
      return;
    }
    page = record;
    const key = (record.blobs && record.blobs.processed) || String(record.updatedAt || '');
    if (!reload && samePage && url && key === shownKey) {
      updateChrome();
      prepareFile();
      return;
    }

    setLoading(true);
    let picture = null;
    try {
      picture = await pages.getProcessedBlob(record);
    } catch (err) {
      console.error('Pocket Scanner: loading the picture failed', err);
    }
    if (ticket !== loadTicket || my !== session) return;
    if (!picture) {
      setLoading(false);
      showMessage('This page\'s picture is missing. Try Retake.');
      keepNav();
      updateChrome();
      return;
    }
    await display(picture, key, ticket, my);
  }

  /** Decode the picture off-screen, then swap it in and free the previous one. */
  async function display(picture, key, ticket, my) {
    const nextUrl = URL.createObjectURL(picture);
    const next = makeImg();
    next.src = nextUrl;
    try {
      await whenDecoded(next);
    } catch (err) {
      next.removeAttribute('src');
      URL.revokeObjectURL(nextUrl);
      if (ticket === loadTicket && my === session) {
        setLoading(false);
        showMessage('Couldn\'t show this page. Try again.');
        keepNav();
        updateChrome();
      }
      return;
    }
    if (ticket !== loadTicket || my !== session) {
      next.removeAttribute('src');
      URL.revokeObjectURL(nextUrl);
      return;
    }
    const old = img;
    const oldUrl = url;
    const anotherPage = shownPageId !== currentId;
    img = next;
    url = nextUrl;
    blob = picture;
    shownKey = key;
    shownPageId = currentId;
    natural = { w: next.naturalWidth, h: next.naturalHeight };
    next.hidden = false;
    old.replaceWith(next);
    old.removeAttribute('src');
    if (oldUrl) URL.revokeObjectURL(oldUrl);
    showMessage('');
    resetZoom();
    setLoading(false);
    prepareFile();
    updateChrome();
    // A page appeared: show ‹ › for a moment, then get them off its text. (Not when the same page
    // is only redrawn, e.g. after Rotate.)
    if (anotherPage) showNav();
  }

  function releasePicture() {
    img.removeAttribute('src');
    img.hidden = true;
    img.classList.remove('lib-leaving', 'lib-animating');
    if (url) URL.revokeObjectURL(url);
    url = null;
    shownKey = null;
    shownPageId = null;
    blob = null;
    natural = { w: 0, h: 0 };
    view.fitW = view.fitH = 0;
  }

  /** The JPG for the share sheet, built synchronously (it only wraps the Blob we already have). */
  function prepareFile() {
    if (!blob || !doc || index < 0) {
      preparedFile = null;
      preparedBlob = null;
      return null;
    }
    // Shorten a long document name first: safeFileName() caps the whole name at 80 characters, which
    // would cut off ' - page N' and give every page the same file name. (Same as export-view.js;
    // Array.from counts characters, so a character is never split into broken halves.)
    const base = Array.from(doc.name || 'Scan').slice(0, 60).join('').trim() || 'Scan';
    const name = share.safeFileName(base + ' - page ' + (index + 1), 'jpg');
    if (!preparedFile || preparedBlob !== blob || preparedFile.name !== name) {
      preparedFile = new File([blob], name, { type: 'image/jpeg' });
      preparedBlob = blob;
    }
    return preparedFile;
  }

  // ---------- fit, zoom and pan ----------
  function layout() {
    view.cw = viewer.clientWidth;
    view.ch = viewer.clientHeight;
    if (!view.cw || !view.ch || !natural.w || !natural.h) return;
    const s = Math.min((view.cw - VIEW_PADDING * 2) / natural.w, (view.ch - VIEW_PADDING * 2) / natural.h);
    view.fitW = Math.max(1, natural.w * s);
    view.fitH = Math.max(1, natural.h * s);
    apply(false);
  }

  function resetZoom() {
    view.scale = 1;
    view.dragX = 0;
    viewer.classList.remove('lib-zoomed');
    layout();
  }

  /** Keep the picture on screen: centred on an axis where it fits, no gaps where it is bigger. */
  function clampView() {
    const w = view.fitW * view.scale;
    const h = view.fitH * view.scale;
    view.x = w <= view.cw ? (view.cw - w) / 2 : clamp(view.x, view.cw - w, 0);
    view.y = h <= view.ch ? (view.ch - h) / 2 : clamp(view.y, view.ch - h, 0);
  }

  /**
   * Put the picture where `view` says. live (only while two fingers pinch): scale the picture with a
   * cheap CSS transform instead of changing its real size, which would redraw it on every finger
   * move; endPinch() then sets the real size.
   */
  function apply(animate, live = false) {
    if (!view.fitW) return;
    clampView();
    img.classList.toggle('lib-animating', !!animate);
    const move = 'translate3d(' + (view.x + view.dragX) + 'px,' + view.y + 'px,0)';
    if (live) {
      img.style.transform = move + ' scale(' + view.scale / view.sized + ')'; // transform-origin: 0 0
      return;
    }
    // The real size changes with the zoom (sharp text); panning only moves it (cheap).
    view.sized = view.scale;
    img.style.width = view.fitW * view.scale + 'px';
    img.style.height = view.fitH * view.scale + 'px';
    img.style.transform = move;
  }

  /** Double-tap: 2× zoom keeping the tapped spot under the finger, or back to fit. */
  function toggleZoom(px, py) {
    if (!view.fitW) return;
    if (view.scale > 1) {
      view.scale = 1;
    } else {
      const w = view.fitW * view.scale;
      const h = view.fitH * view.scale;
      const u = clamp((px - view.x) / w, 0, 1);
      const v = clamp((py - view.y) / h, 0, 1);
      view.scale = ZOOM;
      view.x = px - u * w * ZOOM;
      view.y = py - v * h * ZOOM;
    }
    viewer.classList.toggle('lib-zoomed', view.scale > 1);
    apply(true);
  }

  // ---------- gestures: tap / double-tap, pinch, pan when zoomed, swipe for next/previous ----------
  // Pointer events + `touch-action: none` on the viewer (css/library.css): one code path for touch
  // and mouse, and iPhone neither scrolls nor zooms the page while we handle the fingers.
  const gesture = { id: null, x0: 0, y0: 0, t0: 0, startX: 0, startY: 0, mode: null }; // one finger
  const fingers = new Map(); // pointerId -> { x, y } (client px) of every finger down on the picture
  const pinch = { active: false, d0: 1, s0: 1, u: 0, v: 0, left: 0, top: 0 };
  let lastTap = null;

  // Safari's own pinch events: never let them zoom the whole app while the page is pinched.
  viewer.addEventListener('gesturestart', (e) => e.preventDefault());
  viewer.addEventListener('gesturechange', (e) => e.preventDefault());

  viewer.addEventListener('pointerdown', (e) => {
    // Every press, also one on ‹ ›: where it went down and whether ‹ › were out of reach (onNavClick).
    lastPress = { target: e.target.closest('.lib-nav-btn'), navHidden: navOutOfReach(), at: performance.now() };
    if (e.target.closest('button')) return; // the ‹ › buttons handle themselves
    if ((e.pointerType === 'mouse' && e.button !== 0) || !view.fitW) return;
    if (fingers.size >= 2) return; // a third finger changes nothing
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try {
      viewer.setPointerCapture(e.pointerId);
    } catch (err) { /* not critical */ }
    if (fingers.size === 2) {
      startPinch();
      return;
    }
    gesture.id = e.pointerId;
    gesture.x0 = e.clientX;
    gesture.y0 = e.clientY;
    gesture.t0 = performance.now();
    gesture.startX = view.x;
    gesture.startY = view.y;
    gesture.mode = null;
  });

  viewer.addEventListener('pointermove', (e) => {
    const finger = fingers.get(e.pointerId);
    if (!finger) return;
    finger.x = e.clientX;
    finger.y = e.clientY;
    if (pinch.active) {
      movePinch();
      return;
    }
    if (e.pointerId !== gesture.id) return;
    const dx = e.clientX - gesture.x0;
    const dy = e.clientY - gesture.y0;
    if (!gesture.mode) {
      if (Math.hypot(dx, dy) <= TAP_SLOP) return;
      gesture.mode = view.scale > 1 ? 'pan' : (Math.abs(dx) > Math.abs(dy) ? 'swipe' : 'none');
    }
    if (gesture.mode === 'pan') {
      view.x = gesture.startX + dx;
      view.y = gesture.startY + dy;
      apply(false);
    } else if (gesture.mode === 'swipe') {
      const canGo = !busy && (dx < 0 ? index < pageIds.length - 1 : index > 0);
      view.dragX = canGo ? dx : dx * 0.25; // resist at the first/last page
      apply(false);
    }
  });

  viewer.addEventListener('pointerup', (e) => {
    if (!fingers.delete(e.pointerId)) return;
    if (pinch.active) {
      endPinch();
      return;
    }
    if (e.pointerId !== gesture.id) return;
    const dx = e.clientX - gesture.x0;
    const dt = performance.now() - gesture.t0;
    const mode = gesture.mode;
    gesture.id = null;
    gesture.mode = null;
    if (!mode) {
      onTap(e.clientX, e.clientY);
      return;
    }
    if (mode === 'swipe') {
      const dir = dx < 0 ? 1 : -1; // finger to the left: next page
      const target = index + dir;
      const enough = Math.abs(dx) > Math.max(60, view.cw * 0.2) || (Math.abs(dx) > 40 && dt < 300);
      if (enough && !busy && target >= 0 && target < pageIds.length) {
        // Slide the current page out while the next one loads.
        img.classList.add('lib-leaving');
        view.dragX = dir > 0 ? -view.cw : view.cw;
        apply(false);
        showIndex(target);
      } else {
        view.dragX = 0;
        apply(true);
      }
    }
  });

  viewer.addEventListener('pointercancel', (e) => {
    if (!fingers.delete(e.pointerId)) return;
    if (pinch.active) endPinch();
    else if (e.pointerId === gesture.id) endGesture();
  });

  function endGesture() {
    gesture.id = null;
    gesture.mode = null;
    if (view.dragX) {
      view.dragX = 0;
      apply(true);
    }
  }

  /** A second finger came down: pinch zoom around the spot between the two fingers. */
  function startPinch() {
    const [a, b] = fingers.values();
    const r = viewer.getBoundingClientRect();
    gesture.id = null; // the one-finger gesture (tap, pan or swipe) is over
    gesture.mode = null;
    lastTap = null;
    view.dragX = 0;    // a swipe that had just begun snaps back
    pinch.active = true;
    pinch.left = r.left;
    pinch.top = r.top;
    pinch.d0 = Math.max(10, Math.hypot(b.x - a.x, b.y - a.y));
    pinch.s0 = view.scale;
    // Where between the fingers the picture is (as a fraction of its size): that spot stays under
    // them, also when they move together (which pans).
    const mx = (a.x + b.x) / 2 - r.left;
    const my = (a.y + b.y) / 2 - r.top;
    pinch.u = (mx - view.x) / (view.fitW * view.scale);
    pinch.v = (my - view.y) / (view.fitH * view.scale);
  }

  function movePinch() {
    const [a, b] = fingers.values();
    const d = Math.max(10, Math.hypot(b.x - a.x, b.y - a.y));
    const s = clamp(pinch.s0 * d / pinch.d0, 1, MAX_ZOOM);
    view.scale = s;
    view.x = (a.x + b.x) / 2 - pinch.left - pinch.u * view.fitW * s;
    view.y = (a.y + b.y) / 2 - pinch.top - pinch.v * view.fitH * s;
    viewer.classList.toggle('lib-zoomed', s > 1);
    apply(false, true);
  }

  /** A finger lifted: the pinch is over. A finger still down carries on panning (never a tap or swipe). */
  function endPinch() {
    pinch.active = false;
    apply(false); // the real size again: looks the same, but the text is sharp
    if (view.scale !== 1 && view.scale < SNAP_TO_FIT) {
      view.scale = 1; // almost back to fit: go all the way
      apply(true);
    }
    viewer.classList.toggle('lib-zoomed', view.scale > 1);
    const rest = fingers.entries().next();
    if (rest.done) return;
    const [id, p] = rest.value;
    gesture.id = id;
    gesture.x0 = p.x;
    gesture.y0 = p.y;
    gesture.t0 = performance.now();
    gesture.startX = view.x;
    gesture.startY = view.y;
    gesture.mode = view.scale > 1 ? 'pan' : 'none';
  }

  function onTap(x, y) {
    // A tap on the page brings the ‹ › buttons back for a moment. If they were out of sight (faded,
    // or hidden while zoomed), they take no taps at first (armNav), so this tap's click, or the
    // second tap of a double tap, doesn't press the button that appears under the finger.
    if (viewer.classList.contains('lib-nav-faded') || viewer.classList.contains('lib-zoomed')) armNav();
    showNav();
    const now = performance.now();
    if (lastTap && now - lastTap.t < DOUBLE_TAP_MS && Math.hypot(x - lastTap.x, y - lastTap.y) < DOUBLE_TAP_PX) {
      lastTap = null;
      const r = viewer.getBoundingClientRect();
      toggleZoom(x - r.left, y - r.top);
    } else {
      lastTap = { t: now, x, y };
    }
  }

  function go(delta) {
    const i = index + delta;
    if (busy || i < 0 || i >= pageIds.length) return;
    showNav(); // keep ‹ › visible while the next page loads, for the next tap
    showIndex(i);
  }

  // Re-fit when the viewer changes size (rotation to landscape, iPad split view…).
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(() => {
      if (active && (viewer.clientWidth !== view.cw || viewer.clientHeight !== view.ch)) resetZoom();
    }).observe(viewer);
  } else {
    window.addEventListener('resize', () => { if (active) resetZoom(); });
  }

  // Arrow keys on a desktop keyboard.
  const overlayRoot = document.getElementById('overlay-root');
  function onKey(e) {
    if (!active || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    if (overlayRoot && overlayRoot.children.length) return; // a dialog or sheet is open
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      go(-1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      go(1);
    }
  }

  // ---------- actions ----------
  /** Crop / Filters: load the original photo, then open the editor with flow 'edit'. */
  async function openEditor(screen) {
    if (busy || !page) return;
    const target = page;
    const my = session;
    setBusy(true);
    let bitmap;
    try {
      // Crop's magnifier wants full resolution. Filters only previews (≤ PREVIEW_SOURCE_SIDE) and
      // saves by re-processing the stored original, so a smaller copy is enough and far lighter.
      bitmap = await pages.loadOriginalBitmap(target, screen === 'crop' ? MAX_SIDE : PREVIEW_SOURCE_SIDE);
    } catch (err) {
      console.error('Pocket Scanner: loading the original photo failed', err);
      if (my === session) {
        setBusy(false);
        ui.toast('Couldn\'t open the original photo. Try again.');
      }
      return;
    }
    if (my !== session || currentId !== target.id) {
      closeBitmap(bitmap); // the person moved on meanwhile
      if (my === session) setBusy(false);
      return;
    }
    setBusy(false);
    closeEditBitmap();
    editBitmap = bitmap;
    editHandedOff = true; // leave() must not close it: the editor uses it until we come back
    rememberUndoPoint();
    app.navigate(screen, {
      flow: 'edit',
      docId,
      pageId: target.id,
      bitmap,
      corners: target.corners || FULL_CORNERS,
      rotation: target.rotation || 0,
      filter: target.filter,
      brightness: target.brightness || 0,
      contrast: target.contrast || 0,
    });
  }

  function closeEditBitmap() {
    closeBitmap(editBitmap);
    editBitmap = null;
    editHandedOff = false;
  }

  /** Sequence number of the newest undo step of this document (0 = none). */
  function undoSeq() {
    const top = undo && typeof undo.peek === 'function' ? undo.peek(docId) : null;
    return top ? top.seq : 0;
  }

  /** Before Crop / Filters / Retake: note the newest undo step of this document, so that coming back
   *  with { saved: true } can tell whether the save really added a step (an unchanged edit doesn't). */
  function rememberUndoPoint() {
    editUndoSeq = undoSeq();
  }

  /** "Page saved" after an edit or retake, with an Undo for exactly that change when there is one. */
  function toastSaved() {
    const target = undoTarget(app, docId);
    const fresh = !!target && target.seq > editUndoSeq && (target.label === 'Edit page' || target.label === 'Retake');
    if (fresh) ui.toast('Page saved', { actionLabel: 'Undo', onAction: undoAction(app, target), duration: 6000 });
    else ui.toast('Page saved', { duration: 2000 });
  }

  async function onRotate() {
    if (busy || !page) return;
    const id = page.id;
    const pageDocId = docId;
    const my = session;
    const startedAt = performance.now();
    setBusy(true);
    let target;
    try {
      await pages.rotatePage(id, 90);
      // Exactly this turn, taken before anything else can be saved (a toast's Undo never undoes
      // another change).
      target = undoTarget(app, pageDocId, 'Rotate');
    } catch (err) {
      console.error('Pocket Scanner: rotating the page failed', err);
      if (my === session) {
        setBusy(false);
        toastFailure(app, err, 'Couldn\'t rotate the page. Try again.');
      }
      return;
    }
    if (my === session && currentId === id) await showIndex(index, { reload: true });
    if (my !== session) return;
    setBusy(false);
    // Undo right where the thumb is (the document's Undo button is far away, top right). An older
    // toast's Undo tapped while this turn was saving says "That can't be undone any more.": that
    // stays readable first (reportChange).
    if (target) reportChange(app, startedAt, 'Page turned', { actionLabel: 'Undo', onAction: undoAction(app, target), duration: 5000 }, target);
  }

  function onRetake() {
    if (busy || !currentId) return;
    rememberUndoPoint();
    app.navigate('camera', { mode: 'retake', docId, pageId: currentId });
  }

  /** JPG: the share sheet must open straight from the tap, so nothing here waits for anything. */
  function onShareJpg() {
    const file = prepareFile();
    if (!file) {
      ui.toast('The page is still loading. Try again in a moment.');
      return;
    }
    let canShare = false;
    try {
      canShare = share.canShareFiles([file]);
    } catch (err) {
      canShare = false;
    }
    if (!canShare) {
      saveFile(file, false);
      return;
    }
    let sharing;
    try {
      sharing = share.shareFiles([file], { title: file.name });
    } catch (err) {
      console.error(err);
      saveFile(file, true);
      return;
    }
    Promise.resolve(sharing).catch((err) => {
      console.error('Pocket Scanner: sharing the JPG failed', err);
      saveFile(file, true);
    });
  }

  function saveFile(file, afterShareError) {
    try {
      share.download(file);
      if (afterShareError) ui.toast('Sharing didn\'t work, so the picture was downloaded instead.');
    } catch (err) {
      console.error(err);
      ui.toast('Couldn\'t save the picture. Try again.');
    }
  }

  async function onDelete() {
    if (busy || !currentId) return;
    const id = currentId;
    const pageDocId = docId;
    const my = session;
    const before = undoSeq();
    const startedAt = performance.now();
    setBusy(true);
    try {
      await pages.removePage(pageDocId, id);
    } catch (err) {
      console.error('Pocket Scanner: deleting the page failed', err);
      if (my === session) {
        setBusy(false);
        toastFailure(app, err, 'Couldn\'t delete the page. Try again.');
      }
      return;
    }
    // Exactly this deletion: never a change saved meanwhile, and never an older deletion when the
    // page turned out to be gone already (then nothing new was saved, so there is nothing to undo).
    const found = undoTarget(app, pageDocId, 'Delete page');
    const target = found && found.seq > before ? found : null;
    if (my !== session) return;
    setBusy(false);
    app.back();
    reportChange(app, startedAt, 'Page deleted',
      target ? { actionLabel: 'Undo', onAction: undoAction(app, target), duration: 6000 } : { duration: 3000 }, target);
  }

  function openMenu() {
    if (busy || pageIds.length < 2 || index < 0) return;
    actionSheet(app, 'Page ' + (index + 1) + ' of ' + pageIds.length, [
      { icon: 'chevron-left', label: 'Move earlier', disabled: index <= 0, onClick: () => movePage(-1) },
      { icon: 'chevron-right', label: 'Move later', disabled: index >= pageIds.length - 1, onClick: () => movePage(1) },
    ]);
  }

  async function movePage(delta) {
    const from = index;
    const to = index + delta;
    if (busy || to < 0 || to >= pageIds.length || pageIds[from] !== currentId) return;
    const my = session;
    const startedAt = performance.now();
    setBusy(true);
    try {
      await pages.movePage(docId, from, to);
      if (my !== session) return;
      const ids = pageIds.slice();
      const [id] = ids.splice(from, 1);
      ids.splice(to, 0, id);
      pageIds = ids;
      index = to;
      prepareFile(); // the file name has the page number in it
      reportChange(app, startedAt, 'Moved to page ' + (to + 1), { duration: 2500 });
    } catch (err) {
      console.error('Pocket Scanner: moving the page failed', err);
      if (my === session) toastFailure(app, err, 'Couldn\'t move the page. Try again.');
    } finally {
      if (my === session) setBusy(false); // also updates the title
    }
  }

  // ---------- events ----------
  const onDocEvent = (data) => {
    if (!data || !data.docId || data.docId === docId) scheduleRefresh();
  };
  const onPageEvent = (data) => {
    if (!data || data.pageId === currentId) scheduleRefresh();
  };

  // ---------- screen life cycle ----------
  return {
    enter(p, info) {
      // The crop/filters screen is finished with the original we lent it (or it is stale).
      closeEditBitmap();
      params = p || {};
      if (!params.docId || !params.pageId) {
        app.back();
        return;
      }
      active = true;
      session++;
      if (params.docId !== docId) {
        doc = null;
        pageIds = [];
        index = -1;
      }
      docId = params.docId;
      currentId = params.pageId;
      page = null;
      busy = false;
      view.scale = 1;
      view.dragX = 0;
      viewer.classList.remove('lib-zoomed');
      lastTap = null;
      lastPress = { target: null, navHidden: false, at: -Infinity };
      disarmNav();
      keepNav(); // visible while the page loads; display() starts the fade
      showMessage('');
      updateChrome();
      setLoading(true);
      app.on('doc-changed', onDocEvent);
      app.on('docs-changed', onDocEvent);
      app.on('page-changed', onPageEvent);
      document.addEventListener('keydown', onKey);
      // Back from Filters (edit) or the camera (retake) after saving. An Undo on that toast undoes
      // the save; the 'page-changed' event it sends makes this screen show the old picture again.
      if (info && info.returning && info.result && info.result.saved) toastSaved();
      refresh({ reload: true }); // leave() freed the picture, so always load it again
    },

    leave() {
      active = false;
      session++;
      loadTicket++;
      clearTimeout(refreshTimer);
      refreshTimer = 0;
      setLoading(false);
      app.off('doc-changed', onDocEvent);
      app.off('docs-changed', onDocEvent);
      app.off('page-changed', onPageEvent);
      document.removeEventListener('keydown', onKey);
      gesture.id = null;
      gesture.mode = null;
      fingers.clear();
      pinch.active = false;
      lastTap = null;
      disarmNav();
      keepNav();
      if (!editHandedOff) closeEditBitmap();
      // Free the full-size picture while another screen (maybe the editor with its own) is open.
      releasePicture();
      preparedFile = null;
      preparedBlob = null;
      busy = false;
    },
  };
}

// ---------- helpers ----------
function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function reducedMotion() {
  try {
    return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  } catch (err) {
    return false;
  }
}

function closeBitmap(bitmap) {
  try {
    if (bitmap && typeof bitmap.close === 'function') bitmap.close();
  } catch (err) { /* already closed */ }
}

/** Resolves once the image has loaded and (where supported) decoded; rejects if it can't be read. */
function whenDecoded(image) {
  return new Promise((resolve, reject) => {
    const loaded = () => (image.naturalWidth ? resolve() : reject(new Error('The picture is empty')));
    if (image.complete && image.naturalWidth) {
      resolve();
      return;
    }
    image.onload = loaded;
    image.onerror = () => reject(new Error('The picture could not be read'));
  }).then(() => (typeof image.decode === 'function' ? image.decode().catch(() => {}) : undefined));
}

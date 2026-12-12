/* Shared UI toolkit used by every screen. See docs/STAGE1-SPEC.md §5.2. Styles: css/ui.css (prefix ui-).
 *
 * - el(), icon(): build DOM without innerHTML (safe with any text, fine with the CSP).
 * - toast(): one short message at a time at the bottom, above the safe area and above the visible
 *   screen's bottom bar / floating button, with an optional action (e.g. Undo). Hides by itself;
 *   the timer pauses while a finger is on it.
 * - confirm(), prompt(), progress(), sheet() (+ choose(), an extra for 3 choices): modal overlays
 *   in #overlay-root. role="dialog" + aria-modal, focus moves inside (prompt focuses its field
 *   synchronously, still inside the tap, so iPhone shows the keyboard), Tab stays inside, Escape /
 *   backdrop tap cancel, the screens behind become inert, and focus goes back afterwards. Overlays
 *   follow the visual viewport so the on-screen keyboard never covers a dialog. A closing overlay
 *   keeps swallowing taps for a moment, so a quick second tap (a double tap on "Delete") never
 *   lands on the screen underneath.
 * - keepAwake(): Screen Wake Lock shared by all callers (reference counted), re-acquired when the
 *   app comes back to the foreground or on the next tap; never throws.
 * - formatDate(), formatBytes(): '12 Dec 2026, 14:30', '850 KB' / '1.2 MB'.
 *
 * Nothing touches the DOM at import time.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';
const SVG_TAGS = new Set(['svg', 'g', 'path', 'circle', 'ellipse', 'rect', 'line', 'polyline', 'polygon',
  'use', 'defs', 'symbol', 'clipPath', 'mask', 'linearGradient', 'radialGradient', 'stop']);
const CLOSE_ANIMATION_MS = 240; // a little longer than the CSS transitions (0.2–0.25 s)
// A closed dialog or sheet stays (fading, then invisible) and swallows taps for this long, so the
// second tap of a quick double tap can't reach the screen underneath (same time as app.js's guard).
const CLOSE_GUARD_MS = 350;
const LIFT_GUARD_MS = 200;      // a tap still in progress keeps it until just after the finger lifts
const MAX_CLOSE_HOLD_MS = 3000; // but never longer (a lost pointerup must not block the app)

let idCounter = 0;
const nextId = (part) => 'ui-' + (++idCounter) + '-' + part;
const isNode = (value) => typeof Node !== 'undefined' && value instanceof Node;

function reducedMotion() {
  try {
    return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  } catch (e) {
    return false;
  }
}

/** #overlay-root / #toast-root exist in index.html; create them if a page doesn't have them. */
function ensureRoot(id) {
  let root = document.getElementById(id);
  if (!root) {
    root = document.createElement('div');
    root.id = id;
    if (id === 'toast-root') root.setAttribute('aria-live', 'polite');
    document.body.appendChild(root);
  }
  return root;
}

/** Calls a callback without letting its errors (or rejected promise) break our code. */
function safeCall(fn, ...args) {
  if (typeof fn !== 'function') return;
  try {
    const result = fn(...args);
    if (result && typeof result.catch === 'function') result.catch((err) => console.error(err));
  } catch (err) {
    console.error(err);
  }
}

// ---------------------------------------------------------------------------------------------
// el() and icon()
// ---------------------------------------------------------------------------------------------

function applyAttr(node, key, value) {
  switch (key) {
    case 'class':
    case 'className':
      if (value == null || value === false) return;
      node.setAttribute('class', Array.isArray(value) ? value.filter(Boolean).join(' ') : String(value));
      return;
    case 'text':
      if (value != null && value !== false) node.textContent = String(value);
      return;
    case 'html': // avoid: only for trusted, fixed markup
      if (value != null && value !== false) node.innerHTML = String(value);
      return;
    case 'dataset':
      if (value && typeof value === 'object') {
        for (const name of Object.keys(value)) {
          const v = value[name];
          if (v != null && v !== false) node.dataset[name] = String(v);
        }
      }
      return;
    case 'style':
      if (value == null || value === false) return;
      if (typeof value === 'string') {
        node.style.cssText = value;
        return;
      }
      for (const prop of Object.keys(value)) {
        const v = value[prop];
        if (v == null || v === false) continue;
        if (prop.includes('-')) node.style.setProperty(prop, String(v)); // '--var' or 'background-color'
        else node.style[prop] = String(v);
      }
      return;
    case 'on':
      if (value && typeof value === 'object') {
        for (const type of Object.keys(value)) {
          const handler = value[type];
          if (typeof handler === 'function') node.addEventListener(type, handler);
          else if (Array.isArray(handler) && typeof handler[0] === 'function') node.addEventListener(type, handler[0], handler[1]);
        }
      }
      return;
    default:
      if (value == null || value === false) return;
      node.setAttribute(key, value === true ? '' : String(value));
  }
}

function appendChildren(parent, children) {
  for (const child of children) {
    if (child == null || child === false || child === true) continue;
    if (Array.isArray(child)) appendChildren(parent, child);
    else if (isNode(child)) parent.appendChild(child);
    else if (typeof child === 'object' && typeof child[Symbol.iterator] === 'function') appendChildren(parent, Array.from(child));
    else parent.appendChild(document.createTextNode(String(child)));
  }
}

/**
 * Creates an element. attrs: class (string or array), text, html (avoid), dataset {…},
 * style (string or object; '--custom' properties allowed), on {event: fn | [fn, options]};
 * any other key becomes an attribute (true → "", null/undefined/false → skipped).
 * Children: strings/numbers become text; null/undefined/false skipped; arrays flattened.
 * SVG tags (svg, path, circle, …) are created in the SVG namespace.
 * Shorthand: el('p', 'Hello') / el('div', childNode) treats the second argument as a child.
 */
export function el(tag, attrs, ...children) {
  const node = SVG_TAGS.has(tag) ? document.createElementNS(SVG_NS, tag) : document.createElement(tag);
  if (attrs != null && (typeof attrs !== 'object' || isNode(attrs) || Array.isArray(attrs))) {
    children.unshift(attrs);
  } else if (attrs) {
    for (const key of Object.keys(attrs)) applyAttr(node, key, attrs[key]);
  }
  appendChildren(node, children);
  return node;
}

/** <svg class="icon"><use href="#i-NAME"></use></svg> using the sprite in index.html. */
export function icon(name, className = '') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', className ? 'icon ' + className : 'icon');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', '#i-' + name);
  use.setAttributeNS(XLINK_NS, 'xlink:href', '#i-' + name); // older WebKit only reads xlink:href
  svg.appendChild(use);
  return svg;
}

// ---------------------------------------------------------------------------------------------
// Toast
// ---------------------------------------------------------------------------------------------

let currentToast = null; // { node, close(immediate, tapped, reason), pause, resume, hasAction }
// While a sheet or dialog is open, toasts are hidden (and their time stands still) instead of
// floating over the panel's buttons; they come back when it closes. Progress dialogs don't count:
// they are centred and leave the toast's place free.
let toastsHeld = false;

/**
 * Height (from the bottom of the window) of the visible screen's bottom controls: its <footer> /
 * .bottombar (e.g. the camera's shutter row), a floating .fab, or anything marked data-toast-above.
 * Only elements in the lower half count, so a toast never covers what the user needs to tap next.
 */
function bottomObstruction() {
  const viewport = window.innerHeight || document.documentElement.clientHeight || 0;
  let lift = 0;
  const nodes = document.querySelectorAll(
    '.screen:not([hidden]) footer, .screen:not([hidden]) .bottombar, .screen:not([hidden]) .fab, ' +
    '.screen:not([hidden]) [data-toast-above]');
  nodes.forEach((node) => {
    const rect = node.getBoundingClientRect();
    if (!rect.width || !rect.height) return; // hidden
    const fromBottom = viewport - rect.top;
    if (fromBottom > lift && fromBottom < viewport * 0.5) lift = fromBottom;
  });
  return Math.round(lift);
}

/**
 * Shows a short message at the bottom (replacing any toast already showing).
 * Options: actionLabel + onAction (a button such as "Undo"; runs once), duration in ms (default
 * 4000; 0 or Infinity = until closed), onClose(reason) – called once when the toast goes away, with
 * reason 'action' (its button was tapped), 'tap' (the message was tapped), 'timeout', 'replaced'
 * (a newer toast took its place), 'screen' (a toast with a button, closed by a screen switch, see
 * screenChanged()) or 'closed' (handle.close()). Tapping the message hides it.
 * Taps in the first 350 ms after a toast appears are ignored: the second tap of a quick double tap
 * on one toast's button must not hit the button of the toast that replaced it (e.g. "Sort by date"
 * followed by "Pages sorted · Undo" in the same place).
 * Returns { close(immediate) }.
 */
export function toast(message, { actionLabel, onAction, duration = 4000, onClose } = {}) {
  if (typeof document === 'undefined') return { close() {} };
  if (currentToast) currentToast.close(true, false, 'replaced');

  const root = ensureRoot('toast-root');
  root.classList.toggle('ui-toasts-held', toastsHeld); // a toast made while a sheet is open waits
  const text = el('span', { class: 'ui-toast-text', text: message == null ? '' : String(message) });
  const node = el('div', { class: 'ui-toast' }, text);
  const hasTimer = Number.isFinite(duration) && duration > 0;
  // An action needs time to be read and tapped.
  let remaining = hasTimer ? Math.max(duration, actionLabel ? 3000 : 1500) : 0;
  let timer = null;
  let startedAt = 0;
  let closed = false;
  let visibleSince = performance.now();

  // tapped: closed by a tap on the toast itself. Then it stays (fading, then invisible) for the same
  // guard time as a closed dialog, so the second tap of a double tap can't reach what is underneath.
  const close = (immediate = false, tapped = false, reason = 'closed') => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    if (currentToast && currentToast.node === node) currentToast = null;
    node.classList.remove('ui-open');
    if (immediate === true || (reducedMotion() && !tapped)) node.remove();
    else setTimeout(() => node.remove(), tapped ? CLOSE_GUARD_MS : CLOSE_ANIMATION_MS);
    if (typeof onClose === 'function') safeCall(() => onClose(reason));
  };
  const start = () => {
    if (!hasTimer || closed || toastsHeld) return; // held: the clock runs again when it shows
    clearTimeout(timer);
    startedAt = Date.now();
    timer = setTimeout(() => close(false, false, 'timeout'), remaining);
  };
  const pause = () => {
    if (!hasTimer || closed || timer === null) return;
    clearTimeout(timer);
    timer = null;
    remaining = Math.max(1200, remaining - (Date.now() - startedAt));
  };
  const tooNew = (e) => e.isTrusted && e.detail > 0 && performance.now() - visibleSince < CLOSE_GUARD_MS;

  if (actionLabel) {
    const button = el('button', { type: 'button', class: 'ui-toast-action', text: actionLabel });
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      if (closed || tooNew(e)) return; // a double tap on "Undo" must not undo twice
      close(false, true, 'action');
      safeCall(onAction);
    });
    node.appendChild(button);
    node.classList.add('ui-toast-has-action');
  }
  text.addEventListener('click', (e) => { if (!tooNew(e)) close(false, true, 'tap'); });
  node.addEventListener('pointerenter', pause);
  node.addEventListener('pointerleave', start);
  node.addEventListener('focusin', pause);
  node.addEventListener('focusout', start);

  node.style.setProperty('--ui-toast-lift', bottomObstruction() + 'px');
  root.appendChild(node);
  void node.offsetWidth; // apply the hidden state first so the slide-in runs
  node.classList.add('ui-open');
  start();
  currentToast = {
    node,
    close,
    pause,
    resume: () => { visibleSince = performance.now(); start(); },
    hasAction: !!actionLabel,
  };
  // close(true) removes it at once (no fade), e.g. when the screen under it changes.
  return { close: (immediate) => close(immediate === true) };
}

/** Hide (true) or show again (false) the toasts while a sheet or dialog is open. */
function holdToasts(hold) {
  if (hold === toastsHeld) return;
  toastsHeld = hold;
  const root = document.getElementById('toast-root');
  if (root) root.classList.toggle('ui-toasts-held', hold);
  if (currentToast) {
    if (hold) currentToast.pause();
    else currentToast.resume();
  }
}

/**
 * Call on every screen switch (js/app.js does). A toast WITH a button ("Page saved · Undo") belongs
 * to the screen it was made on, so it is closed (reason 'screen'): on the next screen it would cover
 * controls, and its action could act behind the back of an open editor. Toasts without a button stay
 * (e.g. "Undone. …" shown just before going Home) and are lifted above the new screen's bottom bar.
 */
export function screenChanged() {
  if (typeof document === 'undefined') return;
  if (currentToast && currentToast.hasAction) currentToast.close(true, false, 'screen');
  const relift = () => {
    if (currentToast) currentToast.node.style.setProperty('--ui-toast-lift', bottomObstruction() + 'px');
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(relift);
  else setTimeout(relift, 16);
}

/** True while a sheet or dialog (including a progress dialog) is open, not counting one that is
 *  only fading out. */
export function isModalOpen() {
  return overlays.length > 0;
}

// ---------------------------------------------------------------------------------------------
// Modal overlay plumbing (shared by confirm, prompt, progress and sheet)
// ---------------------------------------------------------------------------------------------

const overlays = []; // open overlays, top-most last
let inertedScreens = null; // screens WE made inert (never undo someone else's inert)
let keysOn = false;
let viewportOn = false;

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), ' +
  'select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function focusables(container) {
  return Array.from(container.querySelectorAll(FOCUSABLE))
    .filter((n) => n.offsetWidth || n.offsetHeight || n.getClientRects().length);
}

function focusInto(panel, preferred) {
  const target = preferred && preferred.isConnected && !preferred.disabled ? preferred : (focusables(panel)[0] || panel);
  try {
    target.focus({ preventScroll: true });
  } catch (e) {
    try { target.focus(); } catch (e2) { /* ignore */ }
  }
}

function isTextField(node) {
  if (!node || !node.tagName) return false;
  if (node.isContentEditable || node.tagName === 'TEXTAREA' || node.tagName === 'SELECT') return true;
  return node.tagName === 'INPUT' &&
    !['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'file', 'color', 'image'].includes(node.type);
}

function trapTab(e, panel) {
  const items = focusables(panel);
  if (!items.length) {
    e.preventDefault();
    panel.focus();
    return;
  }
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  if (e.shiftKey) {
    if (active === first || !panel.contains(active)) { e.preventDefault(); last.focus(); }
  } else if (active === last || !panel.contains(active)) {
    e.preventDefault();
    first.focus();
  }
}

function onOverlayKey(e) {
  const top = overlays[overlays.length - 1];
  if (!top) return;
  if (e.key === 'Escape' || e.key === 'Esc') {
    e.preventDefault();
    e.stopPropagation();
    if (top.onEscape) top.onEscape();
  } else if (e.key === 'Tab') {
    trapTab(e, top.panel);
  }
}

function listenKeys(on) {
  if (on === keysOn) return;
  keysOn = on;
  if (on) document.addEventListener('keydown', onOverlayKey, true);
  else document.removeEventListener('keydown', onOverlayKey, true);
}

/** Fits #overlay-root to the visible area, so the keyboard (or pinch zoom) never hides a dialog. */
function fitToViewport() {
  const vv = window.visualViewport;
  const root = document.getElementById('overlay-root');
  if (!vv || !root) return;
  const shrunk = vv.height < window.innerHeight - 1 || vv.width < window.innerWidth - 1 || vv.offsetTop > 0.5 || vv.offsetLeft > 0.5;
  if (shrunk) {
    Object.assign(root.style, {
      top: vv.offsetTop + 'px', left: vv.offsetLeft + 'px', height: vv.height + 'px', width: vv.width + 'px', bottom: 'auto', right: 'auto',
    });
  } else {
    resetViewportFit();
  }
}

function resetViewportFit() {
  const root = document.getElementById('overlay-root');
  if (root) Object.assign(root.style, { top: '', left: '', height: '', width: '', bottom: '', right: '' });
}

function trackViewport(on) {
  const vv = window.visualViewport;
  if (!vv || on === viewportOn) return;
  viewportOn = on;
  if (on) {
    vv.addEventListener('resize', fitToViewport);
    vv.addEventListener('scroll', fitToViewport);
    fitToViewport();
  } else {
    vv.removeEventListener('resize', fitToViewport);
    vv.removeEventListener('scroll', fitToViewport);
    resetViewportFit();
  }
}

/** Screens behind a dialog are inert (no taps, VoiceOver or Tab); only the top overlay is active. */
function syncModalState() {
  const open = overlays.length > 0;
  if (open && !inertedScreens) {
    inertedScreens = [];
    document.querySelectorAll('body > .screen').forEach((screen) => {
      if (!screen.hasAttribute('inert')) {
        screen.setAttribute('inert', '');
        inertedScreens.push(screen);
      }
    });
  } else if (!open && inertedScreens) {
    inertedScreens.forEach((screen) => screen.removeAttribute('inert'));
    inertedScreens = null;
  }
  overlays.forEach((entry, i) => {
    if (i === overlays.length - 1) entry.overlay.removeAttribute('inert');
    else entry.overlay.setAttribute('inert', '');
  });
  listenKeys(open);
  trackViewport(open);
  holdToasts(overlays.some((entry) => entry.holdsToasts));
}

/** iOS can leave the page shifted after the keyboard closes; our screens never scroll the page. */
function resetPageScroll() {
  if (window.scrollX || window.scrollY) window.scrollTo(0, 0);
}

function restoreFocus(entry) {
  const top = overlays[overlays.length - 1];
  if (top) {
    if (!top.panel.contains(document.activeElement)) focusInto(top.panel);
    return;
  }
  const prev = entry.previousFocus;
  if (!prev || prev === document.body || !prev.isConnected || typeof prev.focus !== 'function') return;
  if (isTextField(prev)) return; // re-focusing a text field would pop the iPhone keyboard up again
  try { prev.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
}

/**
 * Mounts panel in a new overlay (with backdrop) and makes it the active modal.
 * Returns an entry whose close() returns true the first time and false afterwards.
 */
function openModal(panel, { variant, onEscape = null, onBackdrop = null, className = '', holdsToasts = true }) {
  const root = ensureRoot('overlay-root');
  const backdrop = el('div', { class: 'ui-backdrop' });
  const overlay = el('div', { class: ['ui-overlay', 'ui-overlay-' + variant, className] }, backdrop, panel);
  const entry = { overlay, panel, onEscape, previousFocus: document.activeElement, closed: false, close: null, holdsToasts };

  // A backdrop tap cancels only if it STARTED on the backdrop. That ignores the stray click iOS
  // can deliver right after the tap that opened the overlay, and drags that end outside the panel.
  let pressedBackdrop = false;
  backdrop.addEventListener('pointerdown', () => { pressedBackdrop = true; });
  panel.addEventListener('pointerdown', () => { pressedBackdrop = false; });
  backdrop.addEventListener('click', (e) => {
    const tapped = pressedBackdrop;
    pressedBackdrop = false;
    if (entry.closed) { e.preventDefault(); e.stopPropagation(); return; } // a late tap: swallowed
    if (tapped && onBackdrop && overlays[overlays.length - 1] === entry) onBackdrop();
  });
  // Fingers on this overlay right now (see close(): a tap that began on it must also end on it).
  const pressed = new Set();
  let liftedAt = -Infinity;
  overlay.addEventListener('pointerdown', (e) => { pressed.add(e.pointerId); }, true);
  const lifted = (e) => { if (pressed.delete(e.pointerId)) liftedAt = performance.now(); };
  overlay.addEventListener('pointerup', lifted, true);
  overlay.addEventListener('pointercancel', lifted, true);
  // A drag on the backdrop must not scroll anything behind it.
  backdrop.addEventListener('touchmove', (e) => { if (e.cancelable) e.preventDefault(); }, { passive: false });

  // A toast still showing (e.g. "Pages sorted · Undo") would float over this panel's buttons:
  // syncModalState() hides it while the panel is open (holdToasts) and shows it again afterwards.
  root.appendChild(overlay);
  overlays.push(entry);
  syncModalState();
  void overlay.offsetWidth; // apply the closed state first so the opening transition runs
  overlay.classList.add('ui-open');

  entry.close = () => {
    if (entry.closed) return false;
    entry.closed = true;
    const index = overlays.indexOf(entry);
    if (index >= 0) overlays.splice(index, 1);
    const active = document.activeElement;
    const hadFocus = !!active && overlay.contains(active);
    if (hadFocus && typeof active.blur === 'function') active.blur(); // also hides the keyboard
    overlay.classList.remove('ui-open');
    // Its buttons can't be pressed again and VoiceOver skips it, but the overlay is NOT made inert:
    // its backdrop keeps catching (and ignoring) taps until it is removed. An inert overlay would let
    // a quick second tap fall through to the screen underneath (Safari skips inert content).
    panel.setAttribute('inert', '');
    syncModalState();
    const closedAt = performance.now();
    const removeWhenSafe = () => {
      const now = performance.now();
      const holding = pressed.size > 0 && now - closedAt < MAX_CLOSE_HOLD_MS;
      const wait = Math.max(closedAt + CLOSE_GUARD_MS, liftedAt + LIFT_GUARD_MS) - now;
      if (holding || wait > 0) { setTimeout(removeWhenSafe, holding ? 50 : wait); return; }
      overlay.remove();
    };
    setTimeout(removeWhenSafe, CLOSE_GUARD_MS); // also with reduced motion: it is invisible at once, but still guards
    if (hadFocus || !document.activeElement || document.activeElement === document.body) restoreFocus(entry);
    if (hadFocus && isTextField(active)) {
      setTimeout(resetPageScroll, 60);
      setTimeout(resetPageScroll, 400); // after the keyboard has slid away
    }
    return true;
  };
  return entry;
}

/** The centred dialog box used by confirm, prompt and progress. */
function dialogPanel({ title, message, content = null, actions = null, label, className = '' }) {
  const titleId = nextId('title');
  const messageId = nextId('message');
  const panel = el('div', {
    class: ['ui-dialog', className],
    role: 'dialog',
    'aria-modal': 'true',
    tabindex: '-1',
    'aria-labelledby': title ? titleId : null,
    'aria-label': title ? null : label,
    'aria-describedby': message ? messageId : null,
  },
  title ? el('h2', { class: 'ui-dialog-title', id: titleId, text: title }) : null,
  message ? el('p', { class: 'ui-dialog-message', id: messageId, text: message }) : null,
  content,
  actions ? el('div', { class: 'ui-dialog-actions' }, actions) : null);
  return { panel, titleId, messageId };
}

// ---------------------------------------------------------------------------------------------
// confirm / prompt
// ---------------------------------------------------------------------------------------------

/**
 * Asks a yes/no question. Resolves true (confirm button) or false (cancel, Escape, backdrop).
 * danger: true makes the confirm button red (e.g. "Delete").
 */
export function confirm({ title = '', message = '', confirmLabel = 'OK', cancelLabel = 'Cancel', danger = false } = {}) {
  if (typeof document === 'undefined') return Promise.resolve(false);
  return new Promise((resolve) => {
    const cancelButton = el('button', { type: 'button', class: 'btn btn-secondary', text: cancelLabel });
    const okButton = el('button', { type: 'button', class: danger ? 'btn btn-danger' : 'btn', text: confirmLabel });
    const { panel } = dialogPanel({ title, message, actions: [cancelButton, okButton], label: 'Please confirm' });
    let modal = null;
    const finish = (answer) => {
      if (modal && modal.close()) resolve(answer);
    };
    modal = openModal(panel, { variant: 'center', onEscape: () => finish(false), onBackdrop: () => finish(false) });
    cancelButton.addEventListener('click', () => finish(false));
    okButton.addEventListener('click', () => finish(true));
    focusInto(panel, cancelButton); // the safe choice comes first
  });
}

/**
 * Asks for a line of text (e.g. a new name). Resolves the trimmed text, or null when cancelled.
 * The Save button stays disabled while the field is empty (extra option allowEmpty: true allows it).
 * Call it straight from a tap handler: the field is focused synchronously so iPhone shows the keyboard.
 */
export function prompt({
  title = '', message = '', value = '', placeholder = '', confirmLabel = 'Save', cancelLabel = 'Cancel',
  maxLength = 120, allowEmpty = false,
} = {}) {
  if (typeof document === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    const limit = Number.isFinite(maxLength) && maxLength > 0 ? Math.floor(maxLength) : null;
    const input = el('input', {
      class: 'input ui-dialog-input',
      type: 'text',
      maxlength: limit ? String(limit) : null,
      placeholder: placeholder || null,
      autocomplete: 'off',
      autocapitalize: 'sentences',
      enterkeyhint: 'done',
    });
    const initial = value == null ? '' : String(value);
    input.value = limit ? initial.slice(0, limit) : initial;
    const cancelButton = el('button', { type: 'button', class: 'btn btn-secondary', text: cancelLabel });
    const saveButton = el('button', { type: 'button', class: 'btn', text: confirmLabel });
    const { panel, titleId } = dialogPanel({ title, message, content: input, actions: [cancelButton, saveButton], label: placeholder || 'Enter text' });
    if (title) input.setAttribute('aria-labelledby', titleId);
    else input.setAttribute('aria-label', placeholder || 'Text');

    const sync = () => { saveButton.disabled = !allowEmpty && !input.value.trim(); };
    let modal = null;
    const finish = (answer) => {
      if (modal && modal.close()) resolve(answer);
    };
    const submit = () => {
      if (!saveButton.disabled) finish(input.value.trim());
    };
    input.addEventListener('input', sync);
    // No <form>: the CSP blocks form submission. Enter / the keyboard's Done key submits instead.
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        submit();
      }
    });
    cancelButton.addEventListener('click', () => finish(null));
    saveButton.addEventListener('click', submit);
    sync();

    modal = openModal(panel, { variant: 'center', onEscape: () => finish(null), onBackdrop: () => finish(null) });
    // Synchronous focus, still inside the user's tap: otherwise iPhone won't show the keyboard.
    focusInto(panel, input);
    try { input.select(); } catch (e) { /* ignore */ }
  });
}

/**
 * Asks the user to pick one of several actions (extra, not in the spec: confirm() has only two).
 * choices: [{ id, label, primary, danger }] in the order shown – side by side for two, stacked (top
 * to bottom) for three or more. The primary choice is filled and gets the focus. cancelId: what
 * Escape and a backdrop tap mean; null (default) = they do nothing, the user must pick.
 * Resolves the chosen id.
 */
export function choose({ title = '', message = '', choices = [], cancelId = null } = {}) {
  if (typeof document === 'undefined') return Promise.resolve(cancelId);
  return new Promise((resolve) => {
    const list = (Array.isArray(choices) ? choices : []).filter((c) => c && c.label);
    const buttons = list.map((c) => el('button', {
      type: 'button',
      class: c.danger ? 'btn btn-danger' : c.primary ? 'btn' : 'btn btn-secondary',
      text: c.label,
    }));
    const { panel } = dialogPanel({
      title, message, actions: buttons, label: 'Please choose', className: buttons.length > 2 ? 'ui-dialog-stacked' : '',
    });
    let modal = null;
    const finish = (id) => {
      if (modal && modal.close()) resolve(id);
    };
    const cancel = cancelId == null ? null : () => finish(cancelId);
    modal = openModal(panel, { variant: 'center', onEscape: cancel, onBackdrop: cancel });
    buttons.forEach((b, i) => b.addEventListener('click', () => finish(list[i].id)));
    const primary = list.findIndex((c) => c.primary);
    focusInto(panel, buttons[primary >= 0 ? primary : 0]);
  });
}

// ---------------------------------------------------------------------------------------------
// progress
// ---------------------------------------------------------------------------------------------

/**
 * Modal progress overlay for long jobs. Blocks taps at once but fades in after ~150 ms, so quick
 * jobs don't flash a dialog. Returns { update(text, fraction), close() }:
 *   update(text, fraction 0..1): text null/undefined keeps the current text; fraction omitted keeps
 *   the bar as it is, null shows a moving "busy" bar.
 * cancellable: shows Cancel (Escape works too); onCancel runs once and the button shows
 * "Stopping…" until the caller calls close().
 */
export function progress({ title = 'Working…', cancellable = false, onCancel, cancelLabel = 'Cancel' } = {}) {
  if (typeof document === 'undefined') return { update() {}, close() {} };
  const text = el('p', { class: 'ui-progress-text', 'aria-live': 'polite' });
  const fill = el('div', { class: 'ui-progress-fill' });
  const bar = el('div', { class: 'ui-progress-bar ui-indeterminate', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100' }, fill);
  const cancelButton = cancellable ? el('button', { type: 'button', class: 'btn btn-secondary', text: cancelLabel }) : null;
  const { panel, titleId } = dialogPanel({
    title: title || 'Working…',
    content: [bar, text],
    actions: cancelButton ? [cancelButton] : null,
    className: 'ui-progress',
  });
  bar.setAttribute('aria-labelledby', titleId);

  let closed = false;
  let cancelled = false;
  const requestCancel = () => {
    if (!cancellable || cancelled || closed) return;
    cancelled = true;
    cancelButton.disabled = true;
    cancelButton.textContent = 'Stopping…';
    safeCall(onCancel);
  };
  if (cancelButton) cancelButton.addEventListener('click', requestCancel);
  const modal = openModal(panel, {
    variant: 'center',
    className: 'ui-overlay-progress',
    onEscape: requestCancel, // does nothing unless cancellable
    onBackdrop: null, // a stray tap must never hide a running job
    holdsToasts: false, // centred, so a toast at the bottom (e.g. a failed batch save) stays visible
  });
  focusInto(panel, cancelButton || panel);

  return {
    update(message, fraction) {
      if (closed) return;
      if (message != null) text.textContent = String(message);
      if (fraction === null) {
        bar.classList.add('ui-indeterminate');
        bar.removeAttribute('aria-valuenow');
        fill.style.transform = '';
      } else if (typeof fraction === 'number' && Number.isFinite(fraction)) {
        const f = Math.min(1, Math.max(0, fraction));
        bar.classList.remove('ui-indeterminate');
        fill.style.transform = 'scaleX(' + f.toFixed(4) + ')';
        bar.setAttribute('aria-valuenow', String(Math.round(f * 100)));
      }
    },
    close() {
      if (closed) return;
      closed = true;
      modal.close();
    },
  };
}

// ---------------------------------------------------------------------------------------------
// sheet
// ---------------------------------------------------------------------------------------------

/** Swipe the sheet down by its header to close it (like iOS sheets). */
function enableSwipeDown(panel, handle, onDismiss) {
  let pointerId = null;
  let startY = 0;
  let offset = 0;
  let lastY = 0;
  let lastTime = 0;
  let velocity = 0; // px per ms, positive = downwards

  handle.addEventListener('pointerdown', (e) => {
    if (pointerId !== null) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target.closest('button, a, input, select, textarea')) return; // the close button stays a button
    pointerId = e.pointerId;
    startY = lastY = e.clientY;
    lastTime = performance.now();
    offset = 0;
    velocity = 0;
    try { handle.setPointerCapture(pointerId); } catch (err) { /* ignore */ }
    panel.classList.add('ui-dragging');
  });
  handle.addEventListener('pointermove', (e) => {
    if (e.pointerId !== pointerId) return;
    const now = performance.now();
    if (now > lastTime) velocity = (e.clientY - lastY) / (now - lastTime);
    lastY = e.clientY;
    lastTime = now;
    offset = Math.max(0, e.clientY - startY);
    panel.style.transform = offset ? 'translateY(' + offset + 'px)' : '';
  });
  const end = (e, cancelled) => {
    if (e.pointerId !== pointerId) return;
    pointerId = null;
    panel.classList.remove('ui-dragging');
    // Clearing the inline transform lets the CSS transition carry the sheet either back up or,
    // when dismissed, from where the finger left it down out of view.
    panel.style.transform = '';
    if (performance.now() - lastTime > 120) velocity = 0; // the finger stopped before letting go: not a flick
    const farEnough = offset > Math.min(140, panel.offsetHeight * 0.3);
    const flicked = velocity > 0.5 && offset > 24;
    if (!cancelled && (farEnough || flicked)) onDismiss();
  };
  handle.addEventListener('pointerup', (e) => end(e, false));
  handle.addEventListener('pointercancel', (e) => end(e, true));
}

/**
 * Bottom sheet with a title, a close button and your content (Element or text).
 * Closes on backdrop tap, Escape, the X button, or swiping it down by its header.
 * onClose(reason) runs once however it closes: reason 'dismiss' (the user) or 'close' (close()).
 * Returns { close(), element }.
 */
export function sheet({ title = '', content = null, onClose } = {}) {
  if (typeof document === 'undefined') return { close() {}, element: null };
  const titleId = nextId('title');
  const closeButton = el('button', { type: 'button', class: 'icon-btn ui-sheet-close', 'aria-label': 'Close' }, icon('x'));
  const header = el('div', { class: 'ui-sheet-header' },
    el('div', { class: 'ui-sheet-grabber', 'aria-hidden': 'true' }),
    el('div', { class: 'ui-sheet-titlebar' },
      el('h2', { class: 'ui-sheet-title', id: titleId, text: title || '' }),
      closeButton));
  const body = el('div', { class: 'ui-sheet-body' },
    typeof content === 'string' ? el('p', { class: 'ui-sheet-text', text: content }) : content);
  const panel = el('div', {
    class: 'ui-sheet',
    role: 'dialog',
    'aria-modal': 'true',
    tabindex: '-1',
    'aria-labelledby': title ? titleId : null,
    'aria-label': title ? null : 'Options',
  }, header, body);

  let closed = false;
  let modal = null;
  const finish = (reason) => {
    if (closed) return;
    closed = true;
    if (modal) modal.close();
    safeCall(onClose, reason);
  };
  modal = openModal(panel, { variant: 'sheet', onEscape: () => finish('dismiss'), onBackdrop: () => finish('dismiss') });
  closeButton.addEventListener('click', () => finish('dismiss'));
  enableSwipeDown(panel, header, () => finish('dismiss'));
  focusInto(panel, closeButton);
  return { close: () => finish('close'), element: panel };
}

// ---------------------------------------------------------------------------------------------
// keepAwake (Screen Wake Lock)
// ---------------------------------------------------------------------------------------------

const awake = { holders: 0, sentinel: null, pending: null, pendingSince: 0, listening: false };
/** A request that hasn't answered after this long no longer blocks a new attempt. */
const WAKE_REQUEST_STALE_MS = 5000;

function wakeLockApi() {
  return typeof navigator !== 'undefined' && navigator.wakeLock && typeof navigator.wakeLock.request === 'function'
    ? navigator.wakeLock : null;
}

/** Requests the lock if someone holds keepAwake and we don't have it. request() runs synchronously. */
function acquireWakeLock() {
  const api = wakeLockApi();
  if (!api || awake.holders === 0 || awake.sentinel) return Promise.resolve(!!awake.sentinel);
  if (awake.pending && Date.now() - awake.pendingSince < WAKE_REQUEST_STALE_MS) return awake.pending;
  if (document.visibilityState !== 'visible') return Promise.resolve(false);
  let request;
  try {
    request = api.request('screen');
  } catch (err) {
    return Promise.resolve(false);
  }
  const pending = Promise.resolve(request).then((sentinel) => {
    if (awake.pending === pending) awake.pending = null;
    if (!sentinel) return false;
    // Everyone let go while we waited, or an earlier/later request already got a lock:
    // give this one back so the screen can never stay on by mistake.
    if (awake.holders === 0 || awake.sentinel) {
      sentinel.release().catch(() => {});
      return !!awake.sentinel;
    }
    awake.sentinel = sentinel;
    // The phone drops the lock when the app goes to the background; we ask again on return.
    sentinel.addEventListener('release', () => { if (awake.sentinel === sentinel) awake.sentinel = null; });
    return true;
  }, () => {
    if (awake.pending === pending) awake.pending = null;
    return false;
  });
  awake.pending = pending;
  awake.pendingSince = Date.now();
  return pending;
}

function onWakeVisibility() {
  if (document.visibilityState === 'visible' && awake.holders > 0 && !awake.sentinel) acquireWakeLock();
}
/** iPhone may refuse without a fresh tap, so any later tap retries while the lock is wanted. */
function onWakeTap() {
  if (awake.holders > 0 && !awake.sentinel) acquireWakeLock();
}

function listenWake(on) {
  if (on === awake.listening) return;
  awake.listening = on;
  if (on) {
    document.addEventListener('visibilitychange', onWakeVisibility);
    document.addEventListener('click', onWakeTap, true);
  } else {
    document.removeEventListener('visibilitychange', onWakeVisibility);
    document.removeEventListener('click', onWakeTap, true);
  }
}

/**
 * Keeps the screen on (e.g. during a long import or export). Call it from a tap. Resolves to a
 * release() function (call it when done; safe to call twice). Never throws or rejects: without
 * Wake Lock support it does nothing. Several callers can hold it at once.
 */
export function keepAwake() {
  const noop = () => {};
  try {
    if (!wakeLockApi() || typeof document === 'undefined') return Promise.resolve(noop);
    let released = false;
    awake.holders++;
    listenWake(true);
    const attempt = acquireWakeLock(); // synchronous request(): still inside the tap
    const release = () => {
      if (released) return;
      released = true;
      awake.holders = Math.max(0, awake.holders - 1);
      if (awake.holders === 0) {
        listenWake(false);
        const sentinel = awake.sentinel;
        awake.sentinel = null;
        if (sentinel) sentinel.release().catch(() => {});
      }
    };
    // Don't keep the caller waiting if the phone is slow to answer.
    const shortWait = new Promise((resolve) => setTimeout(resolve, 1500));
    return Promise.race([attempt, shortWait]).then(() => release, () => release);
  } catch (err) {
    return Promise.resolve(noop);
  }
}

// ---------------------------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------------------------

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad2 = (n) => (n < 10 ? '0' : '') + n;

/** '12 Dec 2026, 14:30' in local time ('' for missing/invalid input). Accepts a timestamp or Date. */
export function formatDate(timestamp) {
  if (timestamp == null || timestamp === '') return '';
  const d = timestamp instanceof Date ? timestamp : new Date(timestamp);
  if (Number.isNaN(d.getTime())) return '';
  return d.getDate() + ' ' + MONTHS[d.getMonth()] + ' ' + d.getFullYear() + ', ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

const trimZero = (s) => s.replace(/\.0$/, '');

/**
 * '850 KB', '1.2 MB', '35 MB'… Uses 1 KB = 1000 bytes, like the iPhone's Files app, so sizes match
 * what the user sees there. Anything under 1 KB shows as '1 KB'; 0 or invalid shows '0 KB'.
 */
export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 KB';
  if (n < 1000) return '1 KB';
  const kb = Math.round(n / 1000);
  if (kb < 1000) return kb + ' KB';
  const mb = n / 1e6;
  if (mb < 99.95) return trimZero((Math.round(mb * 10) / 10).toFixed(1)) + ' MB';
  if (Math.round(mb) < 1000) return Math.round(mb) + ' MB';
  return trimZero((Math.round(n / 1e8) / 10).toFixed(1)) + ' GB';
}

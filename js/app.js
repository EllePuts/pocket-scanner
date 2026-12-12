/* Pocket Scanner app shell: starts the app, switches screens and connects the parts.
 *
 * Screens are switched in memory (no URL changes), because changing the URL in a Home Screen
 * web app makes iPhone ask for camera permission again.
 *
 * Each view module exports createView(root, app) -> { enter(params, info), leave() }.
 * info = { returning: boolean, result?: any } (returning = we came back to this screen).
 * See docs/STAGE1-SPEC.md §11. */

import * as events from './events.js';

const SCREENS = ['home', 'document', 'page', 'camera', 'crop', 'filters', 'export', 'settings'];
const VIEW_MODULES = {
  home: './home-view.js',
  document: './document-view.js',
  page: './page-view.js',
  camera: './camera-view.js',
  crop: './crop-view.js',
  filters: './filter-view.js',
  export: './export-view.js',
  settings: './settings-view.js',
};
const SETTING_KEYS = ['defaultFilter', 'autoCapture', 'captureMode', 'fullResCapture', 'pageSize', 'exportQuality',
  'offlineReadyShown'];

// ---------- diagnostics (shown in Settings → Copy diagnostics) ----------
const recentErrors = [];
function recordError(message, detail) {
  recentErrors.push({ time: new Date().toISOString(), message: String(message), detail: detail ? String(detail).slice(0, 600) : '' });
  if (recentErrors.length > 30) recentErrors.shift();
}
window.addEventListener('error', (e) => recordError(e.message, e.error && e.error.stack));
window.addEventListener('unhandledrejection', (e) => {
  const r = e.reason;
  recordError(r && r.message ? r.message : r, r && r.stack);
});

// ---------- ghost-tap guard ----------
// On a phone, a quick second tap (or a tap whose finger went down on the previous screen) can land
// on whatever control the NEW screen has in the same place: Filters "Save" turned on the camera's
// Batch switch, a double tap on Delete opened the Export screen. So for a short moment after every
// screen switch, taps are ignored. Only real (trusted) pointer clicks are affected: keyboard
// activation (detail 0) and clicks made by code (element.click(), e.g. opening the photo picker)
// always go through.
const TAP_GUARD_MS = 350;        // taps right after a switch are ignored
const PRESS_BEFORE_MS = 1000;    // a press that began this soon before a switch...
const PRESS_LATE_MS = 1500;      // ...is ignored if its click comes within this time after it
let switchedAt = -Infinity;
let lastPressAt = -Infinity;
window.addEventListener('pointerdown', (e) => { if (e.isTrusted) lastPressAt = performance.now(); }, true);
window.addEventListener('click', (e) => {
  if (!e.isTrusted || e.detail === 0) return;
  const now = performance.now();
  const sinceSwitch = now - switchedAt;
  const tooSoon = sinceSwitch >= 0 && sinceSwitch < TAP_GUARD_MS;
  const pressedBefore = lastPressAt < switchedAt && switchedAt - lastPressAt < PRESS_BEFORE_MS && sinceSwitch < PRESS_LATE_MS;
  if (tooSoon || pressedBefore) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }
}, true);
/** Start the guard (called on every screen switch). */
function guardTaps() { switchedAt = performance.now(); }

/** js/ui.js, once loaded (for isModalOpen). */
let uiModule = null;

/** A dialog or sheet from js/ui.js is open. One that is fading out doesn't count: it stays in the
 *  page for a moment to swallow late taps, but the screen switch it led to must still get focus. */
function dialogOpen() {
  if (uiModule && typeof uiModule.isModalOpen === 'function') return uiModule.isModalOpen();
  const root = document.getElementById('overlay-root');
  return !!root && Array.from(root.children).some((node) =>
    !node.hasAttribute('inert') && !(node.lastElementChild && node.lastElementChild.hasAttribute('inert')));
}

function isShown(node) {
  return !!node && !node.hidden && !!(node.offsetWidth || node.offsetHeight || node.getClientRects().length);
}

// ---------- focus after a screen switch ----------
// The button that was tapped has just disappeared with the old screen, so VoiceOver would be left
// on nothing and wouldn't say that a new screen opened. Focus moves to the new screen's heading
// instead (on the camera: its close button). Not when a dialog is open or the screen moved focus
// itself (e.g. the camera's help panel), and never into a text field (no keyboard pops up).
function focusScreen(root) {
  const active = document.activeElement;
  if (active && active !== document.body && root.contains(active)) return; // the screen did it
  if (dialogOpen()) return;
  const panel = root.querySelector('[aria-modal="true"]');
  if (isShown(panel)) return; // the screen's own full-screen panel handles its focus
  let target = root.querySelector('h1, .topbar-title');
  if (!isShown(target)) target = Array.from(root.querySelectorAll('header button')).find((b) => isShown(b) && !b.disabled);
  if (!target) return;
  if (!target.matches('a[href], button, input, select, textarea, [tabindex]')) target.setAttribute('tabindex', '-1');
  try { target.focus({ preventScroll: true }); } catch (e) { /* not focusable */ }
}

function splashText(text) {
  const el = document.getElementById('splash-text');
  if (el) el.textContent = text;
}

async function start() {
  // Load every module first, so a broken file shows a clear message instead of a blank screen.
  let services;
  let config;
  let isImporting = () => false;
  const factories = {};
  try {
    const [db, pages, undo, cv, images, importer, share, ui, camera, configModule] = await Promise.all([
      import('./db.js'), import('./pages.js'), import('./undo.js'), import('./cv-client.js'),
      import('./images.js'), import('./importer.js'), import('./share.js'), import('./ui.js'), import('./camera.js'),
      import('./config.js'),
    ]);
    services = { db, pages, undo, cv, images, importer, share, ui, camera };
    uiModule = ui;
    config = configModule;
    const loaded = await Promise.all(SCREENS.map((name) => import(VIEW_MODULES[name])));
    SCREENS.forEach((name, i) => { factories[name] = loaded[i].createView; });
    const documentView = loaded[SCREENS.indexOf('document')];
    if (typeof documentView.isImporting === 'function') isImporting = documentView.isImporting;
  } catch (err) {
    recordError(err && err.message, err && err.stack);
    splashText('Pocket Scanner could not start: ' + (err && err.message ? err.message : err) +
      '. Close the app fully and open it again. If this keeps happening, tell us.');
    console.error(err);
    // A new version may fix this, so its "Update" card may show right here on the start-up screen.
    if (window.PWA && window.PWA.setUpdateGate) window.PWA.setUpdateGate(() => true);
    return;
  }

  // ---------- settings (cached so screens can read them instantly) ----------
  const settingsCache = new Map();
  await Promise.all(SETTING_KEYS.map(async (key) => {
    try {
      const value = await services.db.getSetting(key, undefined);
      if (value !== undefined) settingsCache.set(key, value);
    } catch (err) { recordError('Reading setting ' + key + ' failed', err && err.message); }
  }));
  const settings = {
    get(key, fallback) { return settingsCache.has(key) ? settingsCache.get(key) : fallback; },
    async set(key, value) {
      settingsCache.set(key, value);
      try { await services.db.setSetting(key, value); } catch (err) { recordError('Saving setting ' + key + ' failed', err && err.message); }
    },
  };

  // ---------- navigation ----------
  const roots = {};
  for (const name of SCREENS) roots[name] = document.getElementById('screen-' + name);
  const views = new Map();
  const stack = []; // [{ name, params }]

  function getView(name) {
    if (!views.has(name)) {
      if (!factories[name]) throw new Error('Unknown screen: ' + name);
      views.set(name, factories[name](roots[name], app));
    }
    return views.get(name);
  }
  function top() { return stack[stack.length - 1]; }
  let firstScreen = true;
  function activate(entry, info) {
    guardTaps();
    // A toast with a button (e.g. "Page saved · Undo") belongs to the screen it was made on.
    try { if (services.ui.screenChanged) services.ui.screenChanged(); } catch (e) { /* ignore */ }
    for (const name of SCREENS) roots[name].hidden = name !== entry.name;
    try {
      const result = getView(entry.name).enter(entry.params || {}, info);
      if (result && typeof result.catch === 'function') {
        result.catch((err) => { recordError('Opening ' + entry.name + ' failed', err && err.stack); console.error(err); });
      }
    } catch (err) {
      recordError('Opening ' + entry.name + ' failed', err && err.stack);
      console.error(err);
    }
    // At start-up nothing had focus yet, so there is nothing to move.
    if (!firstScreen) focusScreen(roots[entry.name]);
    firstScreen = false;
    // js/pwa.js shows the "new version" card only on Home.
    try { window.dispatchEvent(new CustomEvent('pocketscanner:screen', { detail: { name: entry.name } })); } catch (e) { /* ignore */ }
  }
  function deactivate(entry) {
    if (!entry || !views.has(entry.name)) return;
    try { views.get(entry.name).leave(); } catch (err) { recordError('Leaving ' + entry.name + ' failed', err && err.stack); }
  }

  const app = {
    services,
    settings,
    on: events.on,
    off: events.off,
    emit: events.emit,
    get current() { const t = top(); return t ? t.name : null; },
    /** Ignore taps for a moment, e.g. right after a sheet or dialog closed (see the ghost-tap guard). */
    guardTaps,
    has(name) { return stack.some((e) => e.name === name); },
    navigate(name, params = {}) {
      deactivate(top());
      stack.push({ name, params });
      activate(top(), { returning: false });
    },
    replace(name, params = {}) {
      deactivate(stack.pop());
      stack.push({ name, params });
      activate(top(), { returning: false });
    },
    back(result) {
      if (stack.length <= 1) { app.home(); return; }
      deactivate(stack.pop());
      activate(top(), { returning: true, result });
    },
    popTo(name, result) {
      let index = -1;
      for (let i = stack.length - 1; i >= 0; i--) if (stack[i].name === name) { index = i; break; }
      if (index === -1) { app.replace(name, result || {}); return; }
      deactivate(top());
      stack.length = index + 1;
      activate(top(), { returning: true, result });
    },
    home() {
      deactivate(top());
      stack.length = 0;
      stack.push({ name: 'home', params: {} });
      activate(top(), { returning: false });
    },
    /** Text report for bug reports (Settings → Copy diagnostics). */
    async diagnostics() {
      const lines = ['Pocket Scanner diagnostics', 'time: ' + new Date().toISOString(), 'userAgent: ' + navigator.userAgent];
      lines.push('version: ' + config.APP_VERSION);
      try {
        const st = window.PWA ? await window.PWA.getStatus() : null;
        if (st) {
          lines.push('offline files: ' + st.cached + '/' + st.total + (st.version !== config.APP_VERSION ? ' (saved version ' + st.version + ')' : ''));
        } else if (window.PWA) {
          const first = window.PWA.firstDownload ? window.PWA.firstDownload() : null;
          lines.push('offline files: ' + (window.PWA.isIOSBrowserTab() ? 'none (Safari tab)'
            : first && first.state !== 'idle' ? first.state + ' ' + first.done + '/' + first.total : 'not saved yet'));
        }
      } catch (e) { /* ignore */ }
      lines.push('standalone: ' + (window.PWA ? window.PWA.isStandalone() : 'unknown'));
      try {
        const est = await services.db.estimate();
        lines.push('storage: ' + Math.round((est.usage || 0) / 1048576) + ' MB used, persisted: ' + est.persisted);
      } catch (e) { /* ignore */ }
      try {
        const docs = await services.db.listDocs();
        lines.push('documents: ' + docs.length + ', pages: ' + docs.reduce((n, d) => n + d.pageIds.length, 0));
      } catch (e) { /* ignore */ }
      lines.push('screen stack: ' + stack.map((e) => e.name).join(' > '));
      lines.push('recent errors: ' + (recentErrors.length ? '' : 'none'));
      for (const e of recentErrors) lines.push('  ' + e.time + ' ' + e.message + (e.detail ? ' | ' + e.detail.split('\n')[0] : ''));
      return lines.join('\n');
    },
  };
  window.__app = app; // handy for testing in a desktop browser console

  // ---------- "a new version is ready" (js/pwa.js) ----------
  // The card may show only on Home and only while nothing is being saved or imported, so an update
  // never interrupts a scan, an edit or an import.
  if (window.PWA && window.PWA.setUpdateGate) {
    window.PWA.setUpdateGate(() => app.current === 'home' && services.pages.pendingCount() === 0 && !isImporting() && !dialogOpen());
  }

  app.home();
  const splash = document.getElementById('splash');
  if (splash) splash.remove();

  // ---------- "now works offline" (once, after the first offline download) ----------
  if (window.PWA && window.PWA.on) {
    let announced = false;
    const announce = (attempt = 0) => {
      if (announced || settings.get('offlineReadyShown', false)) return;
      // Never push away another message (e.g. an Undo toast): wait until none is showing.
      const toasts = document.getElementById('toast-root');
      if (toasts && toasts.children.length) {
        if (attempt < 80) setTimeout(() => announce(attempt + 1), 1500);
        return;
      }
      announced = true;
      settings.set('offlineReadyShown', true);
      services.ui.toast('Pocket Scanner now works offline');
    };
    window.PWA.on('done', (d) => { if (!d || !d.update) announce(); });
    // The download may have finished while the screens were still loading.
    if (window.PWA.firstDownload && window.PWA.firstDownload().state === 'done') announce();
  }

  // ---------- background start-up work ----------
  setTimeout(() => {
    services.pages.cleanup().catch((err) => recordError('Cleanup failed', err && err.message));
  }, 2000);
  // Load the edge-detection engine early so the first scan is quick, but only when the offline
  // files are already saved. On the very first launch the service worker is still downloading the
  // same 11 MB file (it would come down twice), and a Safari tab saves nothing for offline use.
  // The camera screen warms the engine up itself when it opens.
  const offlineReady = 'serviceWorker' in navigator && !!navigator.serviceWorker.controller;
  const safariTab = !!(window.PWA && window.PWA.isIOSBrowserTab && window.PWA.isIOSBrowserTab());
  if (offlineReady && !safariTab) {
    setTimeout(() => {
      services.cv.warmUp().catch((err) => recordError('Engine warm-up failed', err && err.message));
    }, 800);
  }
  if (navigator.storage && navigator.storage.persist) {
    navigator.storage.persisted().then((done) => (done ? true : navigator.storage.persist())).catch(() => {});
  }
}

start();

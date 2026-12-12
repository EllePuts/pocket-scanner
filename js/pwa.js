/* PWA helpers: registers the offline service worker, retries an interrupted download,
 * keeps the screen awake during the first download, and shows the "new version" card.
 * Exposes window.PWA for other scripts (index.html and check.html).
 *
 * Events (PWA.on / PWA.off): 'progress', 'done', 'error'. Each event's data has update: true when it is
 * about a new version downloading in the background (the current version keeps working).
 * 'progress' data (from sw.js): { done, total } files, and { bytes, expectedBytes }: bytes arrived so
 * far and bytes this download fetches in all. Show progress by bytes: the libraries are almost all of
 * the download, so the file count says 86% when 3% has arrived.
 * PWA.firstDownload() tells what the first offline download is doing right now, so a screen opened
 * in the middle of it can show its state at once: { state: 'idle' | 'downloading' | 'done' | 'stopped',
 * done, total, bytes, expectedBytes }.
 *
 * "A new version is ready" card: it never covers the top bars and never interrupts work. In the app
 * (index.html) it shows at the bottom of the Home screen only, and only while nothing is being saved:
 * app.js reports screen switches (window event 'pocketscanner:screen') and says when it is safe with
 * PWA.setUpdateGate(fn). "Later" hides it until the app is opened again; "Update" reloads into the new
 * version. On other pages (check.html) it shows at the bottom of the page.
 * Test hook: PWA._simulateUpdate() shows the card without a real update (same code path); its
 * "Update" button then simply reloads the page. */
(function () {
  'use strict';
  const listeners = {};
  const attachedRegs = new WeakSet();
  const watchedWorkers = new WeakSet();
  let registration = null;
  let updateRequested = false; // set only when the user taps "Update"
  let reloading = false;
  let firstDownloadActive = false;
  let wakeLock = null;
  let lastDownloadErrorAt = 0; // when the service worker last reported a specific download error
  const firstDownload = { state: 'idle', done: 0, total: 0, bytes: 0, expectedBytes: 0 };

  function emit(type, data) {
    (listeners[type] || []).slice().forEach((fn) => {
      try { fn(data); } catch (err) { console.error(err); }
    });
  }

  function isStandalone() {
    return window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
  }
  function isIOS() {
    return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }
  /** A normal browser tab on iPhone/iPad. Its storage is separate from the Home Screen app,
   *  so we don't download the 26 MB of offline files there. */
  function isIOSBrowserTab() { return isIOS() && !isStandalone(); }

  // ---------- keep the screen on during the first big download ----------
  // iPhone only allows this right after a tap (after the first time, it can be renewed
  // without one). So we try on every download message, and also on any tap while downloading.
  document.addEventListener('click', () => { if (firstDownloadActive) wakeOn(); }, true);

  async function wakeOn() {
    if (wakeLock || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch (err) {
      wakeLock = null; // not allowed right now; not critical
    }
  }
  function wakeOff() {
    if (wakeLock) wakeLock.release().catch(() => {});
    wakeLock = null;
  }

  // ---------- "A new version is ready" card ----------
  const CARD_DELAY_MS = 700;           // after arriving on Home, so it never slides in under a tapping finger
  const CARD_TAP_GUARD_MS = 600;       // taps this soon after it appeared were meant for something else
  const CARD_RECHECK_MS = 1000;        // while an update waits (e.g. a page is still saving), look again
  const RELAUNCH_AFTER_MS = 30 * 60 * 1000; // back from the background after this long = opened again
  let update = null;       // { worker, simulated } once a new version is waiting
  let later = false;       // "Later" was tapped: hidden until the app is opened again
  let gate = null;         // in the app: () => true when the card may show (Home, nothing being saved)
  let card = null;         // { root, text, laterBtn, updateBtn }
  let screen = null;       // the app's current screen, as reported by app.js
  let cardShownAt = 0;
  let checkTimer = 0;
  let hiddenAt = 0;

  /** In the app the card waits for app.js; other pages (check.html) have no screens to wait for. */
  function inApp() { return !!document.getElementById('screen-home'); }

  function gateOpen() {
    if (!inApp()) return true;
    if (typeof gate !== 'function') return false; // app.js hasn't started yet
    try { return !!gate(); } catch (err) { return false; }
  }

  function updateReady(worker) {
    update = { worker, simulated: false };
    scheduleCardCheck(0);
  }

  function scheduleCardCheck(ms) {
    clearTimeout(checkTimer);
    checkTimer = setTimeout(refreshCard, ms);
  }

  function refreshCard() {
    checkTimer = 0;
    if (reloading) return;
    const want = !!update && !later && document.visibilityState === 'visible' && gateOpen();
    if (want) showCard(); else hideCard();
    // On Home but a page is still being saved (or a dialog is open): look again soon. Other screens
    // need no polling; coming back to Home reports a screen switch.
    if (update && !later && !want && screen === 'home' && document.visibilityState === 'visible') scheduleCardCheck(CARD_RECHECK_MS);
  }

  function makeButton(text, className, onTap) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = className;
    b.textContent = text;
    b.addEventListener('click', (e) => {
      // A real tap that lands just as the card slides in was aimed at what was there before.
      if (e.isTrusted && e.detail !== 0 && performance.now() - cardShownAt < CARD_TAP_GUARD_MS) return;
      onTap();
    });
    return b;
  }

  function buildCard() {
    const root = document.createElement('div');
    root.id = 'update-card';
    root.className = 'update-card';
    root.setAttribute('role', 'status'); // VoiceOver reads it out when the text appears
    root.setAttribute('data-toast-above', ''); // js/ui.js puts toasts above it, never on top of it
    root.hidden = true;
    const text = document.createElement('p');
    text.className = 'update-card-text';
    const actions = document.createElement('div');
    actions.className = 'update-card-actions';
    const laterBtn = makeButton('Later', 'btn btn-secondary', dismissCard);
    const updateBtn = makeButton('Update', 'btn', applyUpdate);
    actions.append(laterBtn, updateBtn);
    root.append(text, actions);
    return { root, text, laterBtn, updateBtn };
  }

  /** On the Home screen inside it (so it hides with the screen, goes inert under dialogs and toasts
   *  stay above it); otherwise (start-up error, check.html) on the page itself. */
  function cardHost() {
    const home = document.getElementById('screen-home');
    return home && !home.hidden ? home : document.body;
  }

  function showCard() {
    if (!card) card = buildCard();
    const host = cardHost();
    if (card.root.parentElement !== host) {
      if (card.root.parentElement) card.root.parentElement.classList.remove('has-update-card');
      host.appendChild(card.root);
    }
    host.classList.add('has-update-card');
    if (!card.root.hidden) return;
    card.root.hidden = false;
    cardShownAt = performance.now();
    if (!card.text.textContent) {
      // Fill the live region a moment after it appeared: text that arrives together with the
      // region itself is not always announced.
      setTimeout(() => { if (card && !card.root.hidden && !card.text.textContent) card.text.textContent = 'A new version is ready.'; }, 120);
    }
  }

  function hideCard() {
    if (!card || card.root.hidden) return;
    card.root.hidden = true;
    if (card.root.parentElement) card.root.parentElement.classList.remove('has-update-card');
  }

  function dismissCard() {
    later = true;
    hideCard();
  }

  function reload() {
    if (reloading) return;
    reloading = true;
    window.location.reload();
  }

  /** "Update": switch to the waiting version and reload, but never while something is being saved. */
  function applyUpdate() {
    if (!update || reloading) return;
    if (!gateOpen()) { hideCard(); scheduleCardCheck(CARD_RECHECK_MS); return; }
    if (card) {
      card.laterBtn.disabled = true;
      card.updateBtn.disabled = true;
      card.text.textContent = 'Updating…';
    }
    if (update.simulated) { reload(); return; }
    const worker = (registration && registration.waiting) || update.worker;
    if (!worker || worker.state === 'activated' || worker.state === 'redundant') { reload(); return; }
    updateRequested = true; // the 'controllerchange' handler reloads once the new version takes over
    try { worker.postMessage({ type: 'SKIP_WAITING' }); } catch (err) { reload(); return; }
    // If the new version doesn't take over in time, reload anyway: nothing is being saved.
    setTimeout(reload, 8000);
  }

  window.addEventListener('pocketscanner:screen', (e) => {
    screen = e && e.detail ? e.detail.name : null;
    if (screen !== 'home') { hideCard(); return; }
    if (update && !later) scheduleCardCheck(CARD_DELAY_MS);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') { hiddenAt = Date.now(); return; }
    // iOS keeps a Home Screen app open in the background for days. Coming back after a long break
    // is "opening the app again" for the person, so a postponed update is offered once more.
    if (later && hiddenAt && Date.now() - hiddenAt > RELAUNCH_AFTER_MS) later = false;
    if (update && !later) scheduleCardCheck(CARD_DELAY_MS);
  });

  // ---------- watching downloads ----------
  function watch(worker) {
    if (!worker || watchedWorkers.has(worker)) return;
    watchedWorkers.add(worker);
    let installed = false;
    worker.addEventListener('statechange', () => {
      if (worker.state === 'installed') {
        installed = true;
        if (navigator.serviceWorker.controller) updateReady(worker);
      }
      // Became redundant without ever finishing: the download failed or iOS stopped it.
      if (worker.state === 'redundant' && !installed) {
        const isUpdate = !!(registration && registration.active);
        if (!isUpdate) { firstDownloadActive = false; firstDownload.state = 'stopped'; wakeOff(); }
        // Skip if the service worker already reported the exact reason a moment ago.
        if (Date.now() - lastDownloadErrorAt > 10000) emit('error', { message: 'The download stopped', update: isUpdate });
      }
    });
  }

  function attach(reg) {
    if (attachedRegs.has(reg)) return;
    attachedRegs.add(reg);
    if (reg.waiting && navigator.serviceWorker.controller) updateReady(reg.waiting);
    watch(reg.installing);
    reg.addEventListener('updatefound', () => watch(reg.installing));
  }

  /** Register if needed (also after a failed first download), otherwise check for updates. */
  async function ensureRegistered() {
    if (!('serviceWorker' in navigator) || isIOSBrowserTab()) return null;
    let reg = await navigator.serviceWorker.getRegistration();
    if (!reg || !(reg.installing || reg.waiting || reg.active)) {
      reg = await navigator.serviceWorker.register('sw.js', { scope: './' });
      attach(reg);
    } else {
      attach(reg);
      reg.update().catch(() => {});
    }
    registration = reg;
    return reg;
  }

  function onMessage(e) {
    const d = e.data || {};
    if (d.type === 'precache-progress') {
      if (!d.update) {
        firstDownloadActive = true;
        Object.assign(firstDownload, { state: 'downloading', done: d.done || 0, total: d.total || 0,
          bytes: d.bytes || 0, expectedBytes: d.expectedBytes || 0 });
        wakeOn();
      }
      emit('progress', d);
    } else if (d.type === 'precache-done') {
      if (!d.update) { firstDownloadActive = false; firstDownload.state = 'done'; wakeOff(); }
      emit('done', d);
    } else if (d.type === 'precache-error') {
      lastDownloadErrorAt = Date.now();
      if (!d.update) { firstDownloadActive = false; firstDownload.state = 'stopped'; wakeOff(); }
      emit('error', d);
    }
  }

  async function start() {
    if (!('serviceWorker' in navigator)) return { status: 'unsupported' };
    if (isIOSBrowserTab()) return { status: 'browser-tab' };

    navigator.serviceWorker.addEventListener('message', onMessage);
    navigator.serviceWorker.startMessages();

    // Reload once when a new version takes over, but only after the user tapped "Update".
    // (The very first install also changes the controller; that needs no reload.)
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!updateRequested || reloading) return;
      reload();
    });

    // Coming back to the app: retry a stopped download, or check for a new version.
    // (Listening before the first registration, so a failed one is retried too.)
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      ensureRegistered().catch(() => {});
      if (firstDownloadActive) wakeOn();
    });
    window.addEventListener('online', () => { ensureRegistered().catch(() => {}); });

    const reg = await ensureRegistered();
    return { status: 'registered', registration: reg };
  }

  /** Ask the service worker how much is saved for offline use: { version, vendorVersion, cached, total,
   *  missing, cachedBytes, totalBytes } (null if no service worker answers). */
  async function getStatus() {
    if (!('serviceWorker' in navigator)) return null;
    const reg = registration || (await navigator.serviceWorker.getRegistration());
    const sw = navigator.serviceWorker.controller || (reg && reg.active);
    if (!sw) return null;
    return new Promise((resolve) => {
      const ch = new MessageChannel();
      const timer = setTimeout(() => resolve(null), 4000);
      ch.port1.onmessage = (e) => { clearTimeout(timer); resolve(e.data); };
      sw.postMessage({ type: 'GET_STATUS' }, [ch.port2]);
    });
  }

  /** "Try again" after a stopped download. */
  function retry() {
    if (firstDownload.state === 'stopped') Object.assign(firstDownload, { state: 'idle', done: 0, total: 0, bytes: 0, expectedBytes: 0 });
    return ensureRegistered();
  }

  window.PWA = {
    ready: start().catch((err) => ({ status: 'error', error: err })),
    on(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    off(type, fn) { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
    retry,
    /** Call from a tap: keeps the screen on until the first download finishes. */
    async keepAwake() { await wakeOn(); return !!wakeLock; },
    isAwake() { return !!wakeLock; },
    getStatus,
    firstDownload() { return Object.assign({}, firstDownload); },
    isStandalone,
    isIOSBrowserTab,
    /** The app says when the "new version" card may show: fn() -> true on Home with nothing being saved. */
    setUpdateGate(fn) { gate = typeof fn === 'function' ? fn : null; if (update && !later) scheduleCardCheck(CARD_DELAY_MS); },
    hasUpdate() { return !!update; },
    /** Tests: act as if a new version were waiting. Like a real one, it stays hidden after "Later"
     *  until the next launch. Its "Update" button simply reloads the page. */
    _simulateUpdate() { update = { worker: null, simulated: true }; scheduleCardCheck(0); return true; },
  };
})();

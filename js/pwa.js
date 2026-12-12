/* PWA helpers: registers the offline service worker, retries an interrupted download,
 * keeps the screen awake during the first download, and shows the "update available" banner.
 * Exposes window.PWA for other scripts.
 *
 * Events (PWA.on): 'progress', 'done', 'error'. Each event's data has update: true when it is
 * about a new version downloading in the background (the current version keeps working). */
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

  function emit(type, data) {
    (listeners[type] || []).forEach((fn) => {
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

  // ---------- update banner ----------
  function showUpdateBanner(worker) {
    const banner = document.getElementById('update-banner');
    const btn = document.getElementById('update-btn');
    if (!banner || !btn) return;
    banner.hidden = false;
    btn.disabled = false;
    btn.onclick = () => {
      btn.disabled = true;
      updateRequested = true;
      worker.postMessage({ type: 'SKIP_WAITING' });
    };
  }

  // ---------- watching downloads ----------
  function watch(worker) {
    if (!worker || watchedWorkers.has(worker)) return;
    watchedWorkers.add(worker);
    let installed = false;
    worker.addEventListener('statechange', () => {
      if (worker.state === 'installed') {
        installed = true;
        if (navigator.serviceWorker.controller) showUpdateBanner(worker);
      }
      // Became redundant without ever finishing: the download failed or iOS stopped it.
      if (worker.state === 'redundant' && !installed) {
        const update = !!(registration && registration.active);
        if (!update) { firstDownloadActive = false; wakeOff(); }
        // Skip if the service worker already reported the exact reason a moment ago.
        if (Date.now() - lastDownloadErrorAt > 10000) emit('error', { message: 'The download stopped', update });
      }
    });
  }

  function attach(reg) {
    if (attachedRegs.has(reg)) return;
    attachedRegs.add(reg);
    if (reg.waiting && navigator.serviceWorker.controller) showUpdateBanner(reg.waiting);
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
      if (!d.update) { firstDownloadActive = true; wakeOn(); }
      emit('progress', d);
    } else if (d.type === 'precache-done') {
      if (!d.update) { firstDownloadActive = false; wakeOff(); }
      emit('done', d);
    } else if (d.type === 'precache-error') {
      lastDownloadErrorAt = Date.now();
      if (!d.update) { firstDownloadActive = false; wakeOff(); }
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
      reloading = true;
      window.location.reload();
    });

    const reg = await ensureRegistered();

    // Coming back to the app: retry a stopped download, or check for a new version.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      ensureRegistered().catch(() => {});
      if (firstDownloadActive) wakeOn();
    });
    window.addEventListener('online', () => { ensureRegistered().catch(() => {}); });

    return { status: 'registered', registration: reg };
  }

  /** Ask the service worker how many files are saved for offline use. */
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

  window.PWA = {
    ready: start().catch((err) => ({ status: 'error', error: err })),
    on(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    retry: ensureRegistered,
    /** Call from a tap: keeps the screen on until the first download finishes. */
    async keepAwake() { await wakeOn(); return !!wakeLock; },
    isAwake() { return !!wakeLock; },
    getStatus,
    isStandalone,
    isIOSBrowserTab,
  };
})();

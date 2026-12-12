/* Pocket Scanner service worker: makes the app work offline.
 *
 * IMPORTANT: every time you change ANY app file, increase VERSION below
 * (for example 0.1.0 -> 0.1.1). That is how phones know to update.
 *
 * Two caches:
 *  - SHELL cache: the app's own small files. Re-downloaded on every VERSION change.
 *  - VENDOR cache: the big libraries (~26 MB). Only re-downloaded when
 *    VENDOR_VERSION changes, so app updates stay small on mobile data.
 */
const VERSION = '0.1.0';
const VENDOR_VERSION = '1';

const SHELL_CACHE = 'pocket-scanner-shell-' + VERSION;
const VENDOR_CACHE = 'pocket-scanner-vendor-' + VENDOR_VERSION;

const SHELL_ASSETS = [
  './',
  'index.html',
  'styles.css',
  'manifest.webmanifest',
  'js/pwa.js',
  'js/check.js',
  'js/cv-worker.js',
  'icons/apple-touch-icon-180.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-512-maskable.png',
  'icons/favicon-32.png',
];

// Library files never change unless VENDOR_VERSION is bumped.
const VENDOR_ASSETS = [
  'vendor/opencv/opencv.js',
  'vendor/tesseract/tesseract.min.js',
  'vendor/tesseract/worker.min.js',
  'vendor/tesseract-core/tesseract-core-simd-lstm.wasm.js',
  'vendor/tesseract-core/tesseract-core-lstm.wasm.js',
  'vendor/tesseract-core/tesseract-core-relaxedsimd-lstm.wasm.js',
  'vendor/lang/eng.traineddata.gz',
  'vendor/pdf-lib/pdf-lib.min.js',
];

const ALL_ASSETS = SHELL_ASSETS.concat(VENDOR_ASSETS);

async function broadcast(msg) {
  const clients = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' });
  for (const c of clients) c.postMessage(msg);
}

async function precache() {
  const shell = await caches.open(SHELL_CACHE);
  const vendor = await caches.open(VENDOR_CACHE);
  const total = ALL_ASSETS.length;
  // true when an older version is already installed (this is an update, not the first download)
  const update = !!self.registration.active;
  let done = 0;
  let bytes = 0;

  const fetchInto = async (cache, url) => {
    // 'reload' skips the browser's HTTP cache so we never store a stale file.
    const res = await fetch(new Request(url, { cache: 'reload' }));
    if (!res.ok) throw new Error('Could not download ' + url + ' (' + res.status + ')');
    const blob = await res.clone().blob();
    bytes += blob.size;
    await cache.put(url, res);
  };

  for (const url of SHELL_ASSETS) {
    await fetchInto(shell, url);
    done++;
    broadcast({ type: 'precache-progress', done, total, bytes, update });
  }
  for (const url of VENDOR_ASSETS) {
    // Skip libraries we already have (saves data on app updates and after a failed attempt).
    if (!(await vendor.match(url))) await fetchInto(vendor, url);
    done++;
    broadcast({ type: 'precache-progress', done, total, bytes, update });
  }
  // If an older version deleted our caches while we were downloading, fail so the browser retries.
  if (!(await caches.has(SHELL_CACHE)) || !(await caches.has(VENDOR_CACHE))) {
    throw new Error('Saved files were removed during the download');
  }
  broadcast({ type: 'precache-done', version: VERSION, update });
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    precache().catch(async (err) => {
      await broadcast({ type: 'precache-error', message: String(err && err.message || err), update: !!self.registration.active });
      throw err; // install fails; the page asks the browser to try again
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // Remove old versions' files. If an even newer version is already downloading,
    // leave the cleanup to it, so we never delete the cache it is filling.
    if (!self.registration.installing && !self.registration.waiting) {
      const keep = [SHELL_CACHE, VENDOR_CACHE];
      for (const key of await caches.keys()) {
        if (key.startsWith('pocket-scanner-') && !keep.includes(key)) await caches.delete(key);
      }
    }
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'SKIP_WAITING') self.skipWaiting();
  if (data.type === 'GET_STATUS' && event.ports[0]) {
    (async () => {
      let cached = 0;
      const missing = [];
      for (const url of ALL_ASSETS) {
        if (await caches.match(url)) cached++; else missing.push(url);
      }
      event.ports[0].postMessage({ version: VERSION, vendorVersion: VENDOR_VERSION, cached, total: ALL_ASSETS.length, missing });
    })();
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // the app never talks to other sites

  event.respondWith((async () => {
    // Pages (navigations) always get the cached app page, so it opens offline.
    if (req.mode === 'navigate') {
      const page = await caches.match('index.html');
      if (page) return page;
    }
    const hit = await caches.match(req, { ignoreSearch: true });
    if (hit) return hit;
    try {
      return await fetch(req);
    } catch (err) {
      if (req.mode === 'navigate') {
        return new Response('<h1>Offline</h1><p>Open Pocket Scanner once while online so it can save itself for offline use.</p>',
          { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
      throw err;
    }
  })());
});

/* Stage 0 system check: confirms the phone supports everything Pocket Scanner needs. */
(function () {
  'use strict';
  const $ = (sel) => document.querySelector(sel);
  const report = {}; // collected for "Copy report"
  const abs = (path) => new URL(path, document.baseURI).href;
  const mb = (n) => (n / 1e6).toFixed(1) + ' MB'; // 1000-based, like Settings and the Files app
  const errText = (err) => (err && (err.name && err.name !== 'Error' ? err.name + ': ' : '') + (err.message || '')) || String(err);
  /** A promise that fails after ms milliseconds (used so a test can never hang forever). */
  const timeout = (ms, message) => new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms));
  // Time limits that pause while the app is in the background (js/timers.js); loaded early so a
  // limit starts at once. Without it, a plain timer is used.
  const timersReady = import('./timers.js').catch(() => null);
  /** Rejects with a TimeoutError after ms of visible time. */
  async function limit(promise, ms, message) {
    const timers = await timersReady;
    if (timers && timers.withTimeout) return timers.withTimeout(promise, ms, { message });
    return Promise.race([promise, new Promise((_, reject) => setTimeout(() => {
      const err = new Error(message);
      err.name = 'TimeoutError';
      reject(err);
    }, ms))]);
  }

  // ---------- small UI helpers ----------
  const autoList = $('#auto-checks');
  function addCheck(key, label) {
    const li = document.createElement('li');
    li.innerHTML = '<span class="label"></span><span class="pill">…</span>';
    li.querySelector('.label').textContent = label;
    autoList.appendChild(li);
    return {
      set(state, pillText, detail) {
        const pill = li.querySelector('.pill');
        pill.className = 'pill ' + state;
        pill.textContent = pillText;
        let d = li.querySelector('.detail');
        if (detail) {
          if (!d) { d = document.createElement('span'); d.className = 'detail'; li.querySelector('.label').appendChild(d); }
          d.textContent = detail;
        } else if (d) d.remove();
        report[key] = pillText + (detail ? ' (' + detail + ')' : '');
      },
    };
  }
  function testUI(id) {
    const el = document.getElementById(id);
    const res = el.querySelector('[data-result]');
    const btn = el.querySelector('[data-run]');
    return {
      el, btn,
      set(state, text) { res.className = 'result ' + state; res.textContent = text; report[id] = text; },
    };
  }
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => { s.remove(); reject(new Error('Could not load ' + src)); };
      document.head.appendChild(s);
    });
  }

  // ---------- automatic checks ----------
  /** iOS version. Since iOS 26, Safari's "OS" field is frozen at 18.x, so prefer Safari's own version. */
  function iosVersion() {
    const ua = navigator.userAgent;
    const os = /OS (\d+)[_.](\d+)(?:[_.](\d+))? like Mac OS X/.exec(ua);
    if (!os) return null;
    const safari = /Version\/(\d+(?:\.\d+)*)/.exec(ua);
    if (safari && Number(safari[1].split('.')[0]) >= 26) return safari[1];
    if (Number(os[1]) === 18 && 'URLPattern' in window) return '26 or later (iPhone hides the exact number)';
    return os.slice(1).filter(Boolean).join('.');
  }

  function runAutoChecks() {
    report.userAgent = navigator.userAgent;
    report.screen = screen.width + 'x' + screen.height + ' @' + Math.round(devicePixelRatio * 100) / 100 + 'x';

    const ios = iosVersion();
    addCheck('device', 'Device').set(ios ? 'ok' : 'warn', ios ? 'iOS ' + ios : 'Not an iPhone', report.screen);

    const secure = addCheck('https', 'Secure connection (HTTPS)');
    secure.set(window.isSecureContext ? 'ok' : 'bad', window.isSecureContext ? 'Yes' : 'No',
      window.isSecureContext ? '' : 'Camera and offline mode need https://');

    const standalone = PWA.isStandalone();
    addCheck('homescreen', 'Opened from Home Screen').set(standalone ? 'ok' : 'warn', standalone ? 'Yes' : 'No',
      standalone ? '' : (ios ? 'See the tip above' : ''));
    $('#install-tip').hidden = standalone || !ios;
    $('#camera-help-tab').hidden = !PWA.isIOSBrowserTab(); // the Safari-tab way to allow the camera

    const share = addCheck('share', 'Share sheet with files');
    let canShareFiles = false;
    try {
      canShareFiles = !!(navigator.canShare && navigator.canShare({ files: [new File(['x'], 'test.pdf', { type: 'application/pdf' })] }));
    } catch (e) { /* unsupported */ }
    share.set(canShareFiles ? 'ok' : 'warn', canShareFiles ? 'Yes' : 'No', canShareFiles ? '' : 'Will use downloads instead');

    const features = [
      ['WebAssembly', typeof WebAssembly === 'object'],
      ['OffscreenCanvas', typeof OffscreenCanvas === 'function'],
      ['createImageBitmap', typeof createImageBitmap === 'function'],
      ['ImageCapture', 'ImageCapture' in window],
      ['WakeLock', 'wakeLock' in navigator],
      ['IndexedDB', 'indexedDB' in window],
    ];
    const missing = features.filter(([, ok]) => !ok).map(([n]) => n);
    const essentialMissing = missing.filter((n) => ['WebAssembly', 'IndexedDB', 'createImageBitmap'].includes(n));
    addCheck('features', 'Browser features').set(
      essentialMissing.length ? 'bad' : missing.length ? 'warn' : 'ok',
      essentialMissing.length ? 'Missing' : 'OK',
      missing.length ? 'Not available: ' + missing.join(', ') : 'All available'
    );

    checkIndexedDB(addCheck('indexeddb', 'Save documents on phone'));
    checkOffline(addCheck('offline', 'Works offline'));
    checkStorage(addCheck('storage', 'Storage space'));
  }

  async function checkIndexedDB(row) {
    try {
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('pocket-scanner-check', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('t');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
        setTimeout(() => reject(new Error('timed out')), 5000);
      });
      const blob = new Blob([new Uint8Array(1024)], { type: 'image/jpeg' });
      await new Promise((resolve, reject) => {
        const tx = db.transaction('t', 'readwrite');
        tx.objectStore('t').put(blob, 'b');
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
      });
      const back = await new Promise((resolve, reject) => {
        const req = db.transaction('t').objectStore('t').get('b');
        req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
      });
      db.close();
      indexedDB.deleteDatabase('pocket-scanner-check');
      row.set(back && back.size === 1024 ? 'ok' : 'bad', back && back.size === 1024 ? 'Yes' : 'Failed');
    } catch (err) {
      row.set('bad', 'Failed', errText(err));
    }
  }

  async function checkOffline(row) {
    const bar = $('#offline-bar');
    const text = $('#offline-text');
    const box = $('#offline-progress');
    const retryBtn = $('#offline-retry');
    const awakeBtn = $('#offline-awake');
    if (!('serviceWorker' in navigator)) { row.set('bad', 'No', 'Service workers not supported'); return; }
    row.set('', 'Checking…');

    awakeBtn.onclick = async () => {
      if (await PWA.keepAwake()) awakeBtn.hidden = true;
      else awakeBtn.textContent = 'Not allowed: tap the screen now and then instead';
    };

    let updateFailed = false;
    const refresh = async () => {
      const st = await PWA.getStatus();
      if (!st) return false;
      $('#app-version').textContent = 'v' + st.version;
      report.version = st.version;
      if (st.cached === st.total) {
        row.set('ok', 'Ready', updateFailed
          ? 'This version works offline. An update didn\'t finish downloading; it will try again later.'
          : 'All ' + st.total + ' files saved on this phone');
        box.hidden = true;
        retryBtn.hidden = true;
        return true;
      }
      row.set('warn', st.cached + '/' + st.total, 'Still downloading. Keep the app open on Wi-Fi.');
      return false;
    };

    retryBtn.onclick = async () => {
      retryBtn.hidden = true;
      row.set('warn', 'Retrying…', 'Keep the app open with the screen on');
      try {
        await PWA.retry();
        setTimeout(refresh, 1500);
      } catch (err) {
        row.set('bad', 'Failed', errText(err));
        retryBtn.hidden = false;
      }
    };

    PWA.on('progress', (d) => {
      box.hidden = false;
      // By size, like Settings (the libraries are 25 of the 26 MB, so counting files was far off).
      const share = d.expectedBytes > 0 ? Math.min(1, (d.bytes || 0) / d.expectedBytes) : d.done / d.total;
      bar.style.width = Math.round(Math.min(share, d.done < d.total ? 0.99 : 1) * 100) + '%';
      const amount = d.expectedBytes > 0 ? mb(d.bytes || 0) + ' of ' + mb(d.expectedBytes) : 'file ' + d.done + ' of ' + d.total;
      if (d.update) {
        text.textContent = 'Downloading an update: ' + amount;
        return; // the current version keeps working offline meanwhile
      }
      text.textContent = 'Saving for offline use: ' + amount + '. Keep the app open with the screen on.';
      row.set('warn', 'Downloading', d.done + ' of ' + d.total + ' files');
      awakeBtn.hidden = !('wakeLock' in navigator) || PWA.isAwake();
    });
    PWA.on('done', () => { updateFailed = false; awakeBtn.hidden = true; setTimeout(refresh, 300); });
    PWA.on('error', async (d) => {
      box.hidden = true;
      awakeBtn.hidden = true;
      if (d.update) { updateFailed = true; await refresh(); return; }
      row.set('bad', 'Stopped', (d.message || 'The download stopped') +
        '. Keep the app open with the screen on, then tap Try again. If that doesn\'t help, close the app fully (swipe it up in the app switcher) and open it again.');
      retryBtn.hidden = false;
    });

    const start = await PWA.ready;
    if (start.status === 'browser-tab') {
      row.set('warn', 'Home Screen only', 'Offline mode turns on in the Home Screen app');
      return;
    }
    if (start.status !== 'registered') {
      row.set('bad', 'No', start.error ? errText(start.error) : 'Could not start');
      retryBtn.hidden = start.status !== 'error';
      return;
    }
    if (!(await refresh()) && !start.registration.active) {
      row.set('warn', 'Downloading', 'First-time download in progress. Keep the app open.');
    }
  }

  async function checkStorage(row) {
    if (!navigator.storage || !navigator.storage.estimate) { row.set('warn', 'Unknown'); return; }
    try {
      const est = await navigator.storage.estimate();
      const persisted = navigator.storage.persisted ? await navigator.storage.persisted() : false;
      row.set('ok', mb(est.usage || 0) + ' used',
        'About ' + Math.round((est.quota || 0) / 1073741824) + ' GB allowed · protected: ' + (persisted ? 'yes' : 'no'));
    } catch (err) {
      row.set('warn', 'Unknown', errText(err));
    }
  }

  // ---------- Test: camera ----------
  let stream = null;
  const cam = testUI('test-camera');
  const video = $('#cam-video');
  const camBox = cam.el.querySelector('.camera-box');

  function stopCamera() {
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
    video.srcObject = null;
    camBox.hidden = true;
  }
  $('#cam-stop').onclick = stopCamera;

  cam.btn.onclick = async () => {
    $('#camera-help').hidden = true;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      cam.set('bad', 'Camera not available here. Open the app from its https:// address.');
      return;
    }
    cam.btn.disabled = true; // a second tap while waiting would open a second camera stream
    photoT.btn.disabled = true;
    cam.set('', 'Asking for permission…');
    try {
      stopCamera();
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: false,
      });
      video.srcObject = stream;
      camBox.hidden = false;
      await video.play().catch(() => {});
      const track = stream.getVideoTracks()[0];
      const s = track.getSettings();
      const caps = track.getCapabilities ? track.getCapabilities() : {};
      const bits = [s.width + '×' + s.height, s.facingMode === 'environment' ? 'back camera' : (s.facingMode || 'camera')];
      if (caps.torch) bits.push('flashlight available');
      if ('ImageCapture' in window) {
        try {
          const pc = await new ImageCapture(track).getPhotoCapabilities();
          if (pc && pc.imageWidth && pc.imageWidth.max) bits.push('full-res photo ' + pc.imageWidth.max + '×' + pc.imageHeight.max);
        } catch (e) { bits.push('full-res photo: not available'); }
      }
      cam.set('ok', 'Works: ' + bits.join(', '));
      report.cameraLabel = track.label;
    } catch (err) {
      stopCamera();
      if (err.name === 'NotAllowedError' || err.name === 'SecurityError') {
        cam.set('bad', 'Camera permission was denied.');
        $('#camera-help').hidden = false;
      } else if (err.name === 'NotFoundError' || err.name === 'OverconstrainedError') {
        cam.set('bad', 'No suitable camera found.');
      } else if (err.name === 'NotReadableError') {
        cam.set('bad', 'Camera is busy. Close other apps using the camera (FaceTime, Camera) and try again.');
      } else {
        cam.set('bad', 'Camera error: ' + errText(err));
      }
    } finally {
      cam.btn.disabled = false;
      photoT.btn.disabled = false;
    }
  };

  // ---------- Test: full-size photo (ImageCapture.takePhoto) ----------
  // The app takes its sharpest photos with takePhoto(). If that hung on this phone, every photo would
  // wait for the app's 8 s limit, so measure a real one: time, picture size, EXIF orientation.
  const PHOTO_LIMIT_MS = 8000;
  const photoT = testUI('test-photo');

  async function pictureSize(blob) {
    try {
      const bitmap = await createImageBitmap(blob);
      const size = bitmap.width + '×' + bitmap.height;
      bitmap.close();
      return size;
    } catch (e) {
      return null;
    }
  }

  /** The EXIF orientation tag (1–8) of a JPEG, or null. Only the first 128 KB is read. */
  async function exifOrientation(blob) {
    try {
      const view = new DataView(await blob.slice(0, 131072).arrayBuffer());
      if (view.getUint16(0) !== 0xFFD8) return null;
      let off = 2;
      while (off + 10 <= view.byteLength) {
        const marker = view.getUint16(off);
        if ((marker & 0xFF00) !== 0xFF00 || marker === 0xFFDA) break; // image data starts: no more headers
        if (marker === 0xFFE1 && view.getUint32(off + 4) === 0x45786966) { // APP1 "Exif"
          const tiff = off + 10;
          const little = view.getUint16(tiff) === 0x4949;
          const ifd = tiff + view.getUint32(tiff + 4, little);
          const count = view.getUint16(ifd, little);
          for (let i = 0; i < count; i++) {
            const entry = ifd + 2 + i * 12;
            if (view.getUint16(entry, little) === 0x0112) return view.getUint16(entry + 8, little);
          }
          return null;
        }
        off += 2 + view.getUint16(off + 2);
      }
    } catch (e) { /* not a JPEG header we can read */ }
    return null;
  }

  photoT.btn.onclick = async () => {
    if (!('ImageCapture' in window)) {
      photoT.set('warn', 'Not available on this phone. The app uses a picture from the video instead.');
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      photoT.set('bad', 'Camera not available here. Open the app from its https:// address.');
      return;
    }
    $('#camera-help').hidden = true;
    photoT.btn.disabled = true;
    cam.btn.disabled = true;
    photoT.set('', 'Starting the camera…');
    try {
      stopCamera(); // the camera test may still be showing its preview
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: false,
      });
      video.srcObject = stream; // like the app: the photo is taken while the preview runs
      camBox.hidden = false;
      await video.play().catch(() => {});
      await new Promise((r) => setTimeout(r, 600)); // let the exposure settle
      photoT.set('', 'Taking a full-size photo…');
      const track = stream.getVideoTracks()[0];
      const t0 = performance.now();
      let blob;
      try {
        blob = await limit(new ImageCapture(track).takePhoto(), PHOTO_LIMIT_MS, 'No photo after 8 s');
      } catch (err) {
        if (err && err.name === 'TimeoutError') {
          photoT.set('bad', 'Hung: no photo after 8 s. The app then uses a picture from the video instead.');
          return;
        }
        throw err;
      }
      const seconds = ((performance.now() - t0) / 1000).toFixed(1);
      const size = await pictureSize(blob);
      const orientation = await exifOrientation(blob);
      const bytes = blob.size >= 1048576 ? mb(blob.size) : Math.max(1, Math.round(blob.size / 1024)) + ' KB';
      photoT.set('ok', 'Works: ' + (size ? size + ', ' : '') + bytes + ' in ' + seconds + ' s' +
        (orientation ? ', EXIF orientation ' + orientation : ''));
    } catch (err) {
      if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) {
        photoT.set('bad', 'Camera permission was denied.');
        $('#camera-help').hidden = false;
      } else {
        photoT.set('bad', 'Failed: ' + errText(err));
      }
    } finally {
      stopCamera();
      photoT.btn.disabled = false;
      cam.btn.disabled = false;
    }
  };

  // ---------- Test: OpenCV (edge detection engine) ----------
  let cvWorker = null;
  let msgId = 0;
  function resetCvWorker() {
    if (cvWorker) cvWorker.terminate();
    cvWorker = null;
  }
  /** Send a command to the OpenCV worker. Never hangs: it fails after a time limit, and a broken
   *  worker is thrown away so the next try starts fresh. The limit is generous until the 11 MB
   *  engine file has arrived (slow mobile data), then 2 minutes. */
  function cvCall(cmd, data, timeoutMs = 120000, loadTimeoutMs = 300000) {
    if (!cvWorker) cvWorker = new Worker('js/cv-worker.js');
    const w = cvWorker;
    return new Promise((resolve, reject) => {
      const id = ++msgId;
      let timer = null;
      const startTimer = (ms) => {
        clearTimeout(timer);
        timer = setTimeout(() => fail(new Error('Timed out. Check your connection and try again.')), ms);
      };
      const cleanup = () => {
        clearTimeout(timer);
        w.removeEventListener('message', onMsg);
        w.removeEventListener('error', onErr);
      };
      const fail = (err) => {
        cleanup();
        if (cvWorker === w) resetCvWorker();
        reject(err);
      };
      const onMsg = (e) => {
        if (!e.data) return;
        if (e.data.type === 'script-loaded') { startTimer(timeoutMs); return; }
        if (e.data.id !== id) return;
        if (e.data.ok) { cleanup(); resolve(e.data.result); } else fail(new Error(e.data.error));
      };
      const onErr = (e) => fail(new Error(e.message || 'The engine stopped unexpectedly'));
      startTimer(loadTimeoutMs);
      w.addEventListener('message', onMsg);
      w.addEventListener('error', onErr);
      w.postMessage(Object.assign({ id, cmd }, data));
    });
  }
  const cvT = testUI('test-opencv');
  cvT.btn.onclick = async () => {
    cvT.btn.disabled = true;
    cvT.set('', 'Loading engine (about 11 MB, first time takes a few seconds)…');
    try {
      const r = await cvCall('selfTest');
      if (r.corners === 4) {
        cvT.set('ok', 'Works: OpenCV ' + (r.version || '') + ', started in ' + (r.loadMs / 1000).toFixed(1) + ' s, found the page corners in ' + r.testMs + ' ms');
      } else {
        cvT.set('warn', 'Loaded but the test page was not detected.');
      }
    } catch (err) {
      cvT.set('bad', 'Failed: ' + errText(err));
    } finally {
      cvT.btn.disabled = false;
    }
  };

  // ---------- Test: OCR ----------
  const ocrT = testUI('test-ocr');
  ocrT.btn.onclick = async () => {
    ocrT.btn.disabled = true;
    ocrT.set('', 'Starting text reader…');
    let worker = null;
    try {
      if (!window.Tesseract) await loadScript('vendor/tesseract/tesseract.min.js');
      const t0 = performance.now();
      // Tesseract.js never finishes createWorker() if the language file fails to load,
      // so we listen for its error callback and also give up after 5 minutes.
      let failStart;
      let abandoned = false;
      const startFailed = new Promise((_, reject) => { failStart = reject; });
      const created = Tesseract.createWorker('eng', 1, {
        workerPath: abs('vendor/tesseract/worker.min.js'),
        corePath: abs('vendor/tesseract-core'),
        langPath: abs('vendor/lang'),
        workerBlobURL: false,
        cacheMethod: 'none',
        gzip: true,
        errorHandler: (e) => failStart(new Error(String((e && e.message) || e))),
      });
      // If it finishes starting after we gave up, shut it down so it doesn't waste memory.
      created.then((w) => { if (abandoned) w.terminate().catch(() => {}); }, () => {});
      try {
        worker = await Promise.race([
          created,
          startFailed,
          timeout(300000, 'The text reader took too long to start. Check your connection and try again.'),
        ]);
      } catch (err) {
        abandoned = true;
        throw err;
      }
      const startMs = performance.now() - t0;
      ocrT.set('', 'Reading test text…');
      const canvas = document.createElement('canvas');
      canvas.width = 900; canvas.height = 160;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#000'; ctx.font = 'bold 64px Helvetica, Arial, sans-serif';
      ctx.fillText('Pocket Scanner 2026', 30, 105);
      const t1 = performance.now();
      const { data } = await Promise.race([worker.recognize(canvas), timeout(120000, 'Reading took too long.')]);
      const readMs = performance.now() - t1;
      const text = (data.text || '').trim();
      const good = /pocket\s*scanner\s*2026/i.test(text);
      ocrT.set(good ? 'ok' : 'warn', (good ? 'Works: ' : 'Read: ') + '"' + text + '" (start ' + (startMs / 1000).toFixed(1) + ' s, read ' + (readMs / 1000).toFixed(1) + ' s)');
    } catch (err) {
      ocrT.set('bad', 'Failed: ' + errText(err));
    } finally {
      if (worker) worker.terminate().catch(() => {});
      ocrT.btn.disabled = false;
    }
  };

  // ---------- Test: PDF + share sheet ----------
  const pdfT = testUI('test-pdf');
  const shareBtn = $('#pdf-share');
  let pdfFile = null;
  pdfT.btn.onclick = async () => {
    pdfT.btn.disabled = true;
    shareBtn.hidden = true;
    pdfT.set('', 'Making a test PDF…');
    try {
      if (!window.PDFLib) await loadScript('vendor/pdf-lib/pdf-lib.min.js');
      const { PDFDocument, StandardFonts, PageSizes, rgb } = PDFLib;
      const doc = await PDFDocument.create();
      const page = doc.addPage(PageSizes.A4);
      const font = await doc.embedFont(StandardFonts.Helvetica);
      page.drawText('Pocket Scanner test PDF', { x: 60, y: 760, size: 28, font, color: rgb(0.15, 0.39, 0.92) });
      page.drawText('If you can read this in the Files app, sharing works.', { x: 60, y: 720, size: 14, font });
      page.drawText('Made on ' + new Date().toLocaleString(), { x: 60, y: 696, size: 12, font, color: rgb(0.4, 0.4, 0.4) });
      const bytes = await doc.save();
      pdfFile = new File([bytes], 'Pocket Scanner test.pdf', { type: 'application/pdf' });
      pdfT.set('ok', 'PDF made (' + Math.round(bytes.length / 1024) + ' KB). Now tap "Share PDF…" and choose Save to Files.');
      shareBtn.hidden = false;
    } catch (err) {
      pdfT.set('bad', 'Failed: ' + errText(err));
    } finally {
      pdfT.btn.disabled = false;
    }
  };
  shareBtn.onclick = () => {
    if (!pdfFile) return;
    // share() must be the very first thing after the tap, or iPhone blocks it.
    if (navigator.canShare && navigator.canShare({ files: [pdfFile] })) {
      navigator.share({ files: [pdfFile], title: 'Pocket Scanner test' })
        .then(() => pdfT.set('ok', 'Share sheet works.'))
        .catch((err) => {
          if (err.name === 'AbortError') pdfT.set('ok', 'Share sheet opened (you closed it). That counts as working.');
          else pdfT.set('bad', 'Share failed: ' + errText(err));
        });
    } else {
      const url = URL.createObjectURL(pdfFile);
      const a = document.createElement('a');
      a.href = url; a.download = pdfFile.name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      pdfT.set('warn', 'Share sheet not supported; used a download instead.');
    }
  };

  // ---------- Test: persistent storage ----------
  const stT = testUI('test-storage');
  stT.btn.onclick = async () => {
    if (!navigator.storage || !navigator.storage.persist) { stT.set('warn', 'Not supported. Use backups to be safe.'); return; }
    try {
      const granted = await navigator.storage.persist();
      stT.set(granted ? 'ok' : 'warn', granted
        ? 'iPhone agreed to keep your documents.'
        : 'iPhone didn\'t promise. That\'s normal on iPhone; the app will remind you to back up.');
    } catch (err) {
      stT.set('warn', 'Could not ask: ' + errText(err));
    }
  };

  // ---------- Copy report ----------
  function buildReport() {
    const lines = ['Pocket Scanner system check', 'time: ' + new Date().toISOString()];
    for (const [k, v] of Object.entries(report)) lines.push(k + ': ' + v);
    return lines.join('\n');
  }
  $('#copy-report').onclick = () => {
    const text = buildReport();
    const status = $('#copy-status');
    const showManual = () => {
      // Fallback: show the report so it can be copied by hand.
      let ta = $('#report-text');
      if (!ta) {
        ta = document.createElement('textarea');
        ta.id = 'report-text';
        ta.className = 'report-text';
        ta.readOnly = true;
        ta.rows = 10;
        status.after(ta);
      }
      ta.value = text;
      ta.hidden = false;
      ta.focus();
      ta.setSelectionRange(0, ta.value.length);
      status.textContent = 'Press and hold the text below, tap Select All, then Copy.';
      status.className = 'result warn';
    };
    if (!navigator.clipboard || !navigator.clipboard.writeText) { showManual(); return; }
    // writeText is called straight away (still inside the tap), as iPhone requires.
    navigator.clipboard.writeText(text).then(() => {
      status.textContent = 'Copied! Paste it into the chat.';
      status.className = 'result ok';
      const ta = $('#report-text');
      if (ta) ta.hidden = true;
    }).catch(showManual);
  };

  runAutoChecks();
})();

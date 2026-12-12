/* Settings screen: scanning defaults, storage status, help (system check, diagnostics) and about
 * (version, offline readiness, open-source licences).
 *
 * - Switch rows are <label>s, so tapping the row's text toggles the switch too (like iPhone Settings).
 * - "Offline use" follows js/pwa.js: "Getting ready to work offline… 60% (16 MB of 27 MB)", "Ready to
 *   work offline", or, after the download stopped, a short explanation with "Try again". The percentage
 *   is by size, not by file count: the libraries are nearly all of the download.
 * - The licences open in a sheet inside the app (a Home Screen app has no Back button, so we never
 *   leave the page for a text file). */

import { FILTERS, DEFAULT_FILTER, APP_VERSION } from './config.js';

const OFFLINE_READY = 'Ready to work offline';
const OFFLINE_STOPPED = 'The offline download stopped. Keep the app open on Wi-Fi.';
const LICENSES_DIR = 'vendor/licenses/';

export function createView(root, app) {
  const { ui, db } = app.services;
  const { el, icon } = ui;

  let storageText;
  let persistBtn;
  let offlineText;
  let offlineRetry;
  let active = false;
  let visit = 0;       // bumped on enter/leave so late results from an older visit are dropped
  let idSeq = 0;

  const nextId = (part) => 'set-' + part + '-' + (++idSeq);

  /** A titled group of rows (rounded card); `note` is an optional line under it. */
  function section(title, rows, note = null) {
    return el('section', { class: 'set-section' },
      el('h2', { class: 'set-heading', text: title }),
      el('div', { class: 'set-group' }, ...rows),
      note);
  }

  /** hint: text, or an element whose text changes later. */
  function row(label, hint, control) {
    return el('div', { class: 'set-row' },
      el('div', { class: 'set-row-text' },
        el('div', { class: 'set-label', text: label }),
        typeof hint === 'string' ? el('div', { class: 'set-hint', text: hint }) : hint),
      control);
  }

  /** A row with an on/off switch. The whole row is the <label>, so it is one big tap target. */
  function switchRow(key, fallback, label, hint) {
    const hintId = hint ? nextId('hint') : null;
    const input = el('input', { type: 'checkbox', class: 'set-switch', 'aria-label': label, 'aria-describedby': hintId });
    input.checked = !!app.settings.get(key, fallback);
    input.addEventListener('change', () => app.settings.set(key, input.checked));
    return el('label', { class: 'set-row set-row-switch' },
      el('span', { class: 'set-row-text' },
        el('span', { class: 'set-label', text: label }),
        hint ? el('span', { class: 'set-hint', id: hintId, text: hint }) : null),
      input);
  }

  function segmented(key, fallback, options, label) {
    const group = el('div', { class: 'segmented set-segmented', role: 'group', 'aria-label': label });
    const current = app.settings.get(key, fallback);
    for (const opt of options) {
      const b = el('button', { type: 'button', text: opt.label, 'aria-pressed': String(opt.id === current) });
      b.addEventListener('click', () => {
        for (const other of group.children) other.setAttribute('aria-pressed', String(other === b));
        app.settings.set(key, opt.id);
      });
      group.appendChild(b);
    }
    return group;
  }

  function filterChips() {
    const wrap = el('div', { class: 'set-chips', role: 'group', 'aria-label': 'Default filter' });
    const current = app.settings.get('defaultFilter', DEFAULT_FILTER);
    for (const f of FILTERS) {
      const chip = el('button', { type: 'button', class: 'chip', text: f.label, 'aria-pressed': String(f.id === current) });
      chip.addEventListener('click', () => {
        for (const other of wrap.children) other.setAttribute('aria-pressed', String(other === chip));
        app.settings.set('defaultFilter', f.id);
      });
      wrap.appendChild(chip);
    }
    return wrap;
  }

  async function refreshStorage() {
    const my = visit;
    try {
      const est = await db.estimate();
      const docs = await db.listDocs();
      if (my !== visit) return;
      const pageCount = docs.reduce((n, d) => n + d.pageIds.length, 0);
      storageText.textContent = docs.length + (docs.length === 1 ? ' document, ' : ' documents, ') +
        pageCount + (pageCount === 1 ? ' page · ' : ' pages · ') + ui.formatBytes(est.usage || 0) + ' used';
      persistBtn.hidden = !!est.persisted;
      persistBtn.parentElement.querySelector('.set-hint').textContent = est.persisted
        ? 'Your iPhone has agreed to keep your documents.'
        : 'Ask your iPhone not to delete your documents when storage runs low.';
    } catch (err) {
      if (my === visit) storageText.textContent = 'Could not read storage information.';
    }
  }

  // ---------- offline readiness (js/pwa.js) ----------
  function showOffline(text, { retry = false } = {}) {
    if (!offlineText) return;
    offlineText.textContent = text;
    offlineRetry.hidden = !retry;
  }

  /** "12 MB", "0.8 MB": one unit for both numbers of "X MB of Y MB" (1000-based, like ui.formatBytes).
   *  A no-break space keeps a number and its "MB" on the same line. */
  function megabytes(n) {
    const mb = Math.max(0, n) / 1e6;
    return (mb >= 10 ? Math.round(mb) : Math.round(mb * 10) / 10) + '\u00a0MB';
  }

  /** p = { bytes, expectedBytes, done, total } from js/pwa.js (or null): "Getting ready to work
   *  offline… 43% (12 MB of 27 MB)". By size when the service worker tells the download's size; by file
   *  count otherwise (an older service worker). */
  function gettingReady(p) {
    let pct = null;
    let amount = '';
    if (p && p.expectedBytes > 0) {
      const bytes = Math.min(Math.max(0, p.bytes || 0), p.expectedBytes);
      pct = Math.floor((bytes / p.expectedBytes) * 100);
      amount = ' (' + megabytes(bytes) + ' of ' + megabytes(p.expectedBytes) + ')';
    } else if (p && p.total > 0) {
      pct = Math.round(((p.done || 0) / p.total) * 100);
    }
    // Never "100%" before the download has really finished.
    if (pct !== null) pct = Math.min(99, pct);
    return 'Getting ready to work offline…' + (pct === null ? '' : ' ' + pct + '%' + amount);
  }

  async function refreshOffline() {
    const my = visit;
    const pwa = window.PWA;
    if (!pwa) { showOffline('Offline use isn\'t available here.'); return; }
    if (pwa.isIOSBrowserTab()) {
      showOffline('Works offline only in the Home Screen app. In Safari, Pocket Scanner needs the internet. System check shows how to add it to your Home Screen.');
      return;
    }
    if (!('serviceWorker' in navigator)) { showOffline('This browser can\'t keep Pocket Scanner for offline use.'); return; }
    const first = pwa.firstDownload ? pwa.firstDownload() : { state: 'idle', done: 0, total: 0 };
    if (first.state === 'stopped') { showOffline(OFFLINE_STOPPED, { retry: true }); return; }
    let st = null;
    try { st = await pwa.getStatus(); } catch (e) { st = null; }
    if (my !== visit) return;
    if (st && st.total > 0 && st.cached >= st.total) { showOffline(OFFLINE_READY); return; }
    if (first.state === 'downloading') { showOffline(gettingReady(first)); return; }
    if (first.state === 'done') { showOffline(OFFLINE_READY); return; }
    if (st) {
      showOffline(gettingReady({ done: st.cached, total: st.total, bytes: st.cachedBytes, expectedBytes: st.totalBytes }));
      return;
    }
    // No progress message yet: ask the browser whether a download is under way at all (after the
    // first registration attempt has finished; a failed one leaves no registration behind).
    let reg = null;
    try {
      await pwa.ready;
      reg = await navigator.serviceWorker.getRegistration();
    } catch (e) { reg = null; }
    if (my !== visit) return;
    const latest = pwa.firstDownload ? pwa.firstDownload() : first;
    if (latest.state === 'done') showOffline(OFFLINE_READY);
    else if (latest.state === 'stopped' || !reg || !(reg.installing || reg.waiting || reg.active)) showOffline(OFFLINE_STOPPED, { retry: true });
    else showOffline(gettingReady(latest));
  }

  const onOfflineProgress = (d) => { if (active && d && !d.update) showOffline(gettingReady(d)); };
  const onOfflineDone = (d) => { if (active && (!d || !d.update)) showOffline(OFFLINE_READY); };
  const onOfflineError = (d) => { if (active && (!d || !d.update)) showOffline(OFFLINE_STOPPED, { retry: true }); };

  async function onOfflineRetry() {
    const my = visit;
    offlineRetry.disabled = true;
    showOffline(gettingReady(null));
    try {
      await window.PWA.retry();
      // The download runs in the background now; its progress messages update the text. Look again
      // in a moment in case there was nothing left to download.
      setTimeout(() => { if (my === visit) refreshOffline(); }, 2500);
    } catch (err) {
      if (my === visit) showOffline(OFFLINE_STOPPED, { retry: true });
    } finally {
      offlineRetry.disabled = false;
    }
  }

  function listenOffline(on) {
    const pwa = window.PWA;
    if (!pwa || !pwa.on || !pwa.off) return;
    const handlers = { progress: onOfflineProgress, done: onOfflineDone, error: onOfflineError };
    for (const type of Object.keys(handlers)) {
      if (on) pwa.on(type, handlers[type]);
      else pwa.off(type, handlers[type]);
    }
  }

  // ---------- open-source licences (in a sheet; never leave the app) ----------
  async function fetchText(path) {
    const res = await fetch(path);
    if (!res.ok) throw new Error('Could not load ' + path + ' (' + res.status + ')');
    return res.text();
  }

  /** README.txt lines look like "- Name 1.2 (package 1.2.3) - Apache License 2.0 - name-LICENSE.txt". */
  function parseLibraries(readme) {
    const libs = [];
    for (const line of String(readme).split(/\r?\n/)) {
      if (!line.startsWith('- ')) continue;
      const parts = line.slice(2).split(' - ').map((p) => p.trim());
      if (parts.length < 2) continue;
      const m = /^(.*?)\s*\((.*)\)$/.exec(parts[0]);
      const file = parts[2] && /^[\w.-]+\.txt$/.test(parts[2]) ? parts[2] : null;
      libs.push({ name: m ? m[1] : parts[0], detail: m ? m[2] : '', licence: parts[1], file });
    }
    return libs;
  }

  /** Licence files are wrapped at 80 characters; re-flow them into paragraphs that fit a phone. */
  function licenceParagraphs(text) {
    return String(text).split(/\r?\n\s*\r?\n/)
      .map((p) => p.replace(/\s*\r?\n\s*/g, ' ').trim())
      .filter(Boolean)
      .map((p) => el('p', { text: p }));
  }

  function libraryItem(lib) {
    const item = el('div', { class: 'set-lic-item' },
      el('h3', { class: 'set-lic-name', text: lib.name }),
      lib.detail ? el('p', { class: 'set-lic-detail', text: lib.detail }) : null,
      el('p', { class: 'set-lic-licence', text: lib.licence }));
    if (!lib.file) return item;
    const text = el('div', { class: 'set-lic-text' });
    const details = el('details', { class: 'set-lic-details' },
      el('summary', { class: 'set-lic-summary' },
        el('span', {}, 'Read the license', el('span', { class: 'sr-only', text: ' of ' + lib.name })),
        icon('chevron-right', 'set-lic-chevron')),
      text);
    let loaded = false;
    details.addEventListener('toggle', async () => {
      if (!details.open || loaded) return;
      loaded = true;
      text.replaceChildren(el('p', { class: 'set-hint', text: 'Loading…' }));
      try {
        text.replaceChildren(...licenceParagraphs(await fetchText(LICENSES_DIR + lib.file)));
      } catch (err) {
        loaded = false;
        text.replaceChildren(el('p', { class: 'set-hint', text: 'Couldn\'t load the license text. Try again later.' }));
      }
    });
    item.appendChild(details);
    return item;
  }

  async function openLicences() {
    const list = el('div', { class: 'set-lic-list' }, el('p', { class: 'set-hint', text: 'Loading…' }));
    const closeBtn = el('button', { type: 'button', class: 'btn btn-secondary btn-wide set-lic-close', text: 'Close' });
    const content = el('div', { class: 'set-lic' },
      el('p', { class: 'set-lic-intro', text: 'Pocket Scanner is built with these free, open-source libraries. They are kept on this iPhone so the app works offline.' }),
      list,
      closeBtn);
    const handle = ui.sheet({ title: 'Open-source licenses', content });
    closeBtn.addEventListener('click', () => handle.close());
    try {
      const readme = await fetchText(LICENSES_DIR + 'README.txt');
      const libs = parseLibraries(readme);
      // If the list ever changes shape, still show it as it is.
      list.replaceChildren(...(libs.length ? libs.map(libraryItem) : licenceParagraphs(readme)));
    } catch (err) {
      list.replaceChildren(el('p', { class: 'set-hint', text: 'Couldn\'t load the list. Try again later.' }));
    }
  }

  function render() {
    root.textContent = '';
    const back = el('button', { class: 'icon-btn', 'aria-label': 'Back', on: { click: () => app.back() } }, icon('back'));
    const bar = el('header', { class: 'topbar' }, back, el('h1', { class: 'topbar-title', text: 'Settings' }));

    storageText = el('div', { class: 'set-hint', text: 'Checking…' });
    persistBtn = el('button', { class: 'btn btn-small', type: 'button', text: 'Keep my data safe' });
    persistBtn.addEventListener('click', async () => {
      let granted = false;
      try { granted = navigator.storage && navigator.storage.persist ? await navigator.storage.persist() : false; } catch (e) { /* ignore */ }
      ui.toast(granted ? 'Done. Your iPhone will keep your documents.' : 'Your iPhone didn\'t promise. Export important documents as a backup.');
      refreshStorage();
    });

    offlineText = el('div', { class: 'set-hint', text: 'Checking…' });
    offlineRetry = el('button', { class: 'btn btn-small', type: 'button', text: 'Try again', hidden: true });
    offlineRetry.addEventListener('click', onOfflineRetry);

    const copyBtn = el('button', { class: 'btn btn-secondary btn-small', type: 'button', text: 'Copy' });
    copyBtn.addEventListener('click', () => {
      // Clipboard write must start inside the tap, so pass a promise of the text.
      const textPromise = app.diagnostics();
      const write = (navigator.clipboard && window.ClipboardItem)
        ? navigator.clipboard.write([new ClipboardItem({ 'text/plain': textPromise.then((t) => new Blob([t], { type: 'text/plain' })) })])
        : textPromise.then((t) => navigator.clipboard.writeText(t));
      write.then(() => ui.toast('Diagnostics copied. Paste them into the chat.'))
        .catch(async () => {
          const text = await textPromise;
          const area = el('textarea', { class: 'input set-diag', readonly: '', rows: '10' });
          area.value = text;
          ui.sheet({ title: 'Diagnostics', content: el('div', {}, el('p', { class: 'muted small', text: 'Press and hold the text, tap Select All, then Copy.' }), area) });
        });
    });

    const licencesBtn = el('button', { class: 'btn btn-secondary btn-small', type: 'button', text: 'View', 'aria-label': 'View open-source licenses' });
    licencesBtn.addEventListener('click', openLicences);

    const body = el('div', { class: 'screen-body set-body' },
      section('Scanning', [
        el('div', { class: 'set-row set-row-block' },
          el('div', { class: 'set-row-text' },
            el('div', { class: 'set-label', text: 'Filter for new pages' }),
            el('div', { class: 'set-hint', text: 'You can still change it for each page.' })),
          filterChips()),
        switchRow('autoCapture', true, 'Auto-capture', 'Takes the photo by itself when the page is steady.'),
        el('div', { class: 'set-row set-row-block' },
          el('div', { class: 'set-row-text' },
            el('div', { class: 'set-label', text: 'After each photo' }),
            el('div', { class: 'set-hint', text: 'Single: check corners and filter every time. Batch: keep shooting, fix pages later.' })),
          segmented('captureMode', 'single', [{ id: 'single', label: 'Single' }, { id: 'batch', label: 'Batch' }], 'After each photo')),
        switchRow('fullResCapture', true, 'Sharpest photos', 'Uses all the detail the camera can give. Turn off if taking a photo feels slow.'),
      ]),
      section('Storage', [
        row('On this iPhone', storageText, null),
        row('Protection', el('div', { class: 'set-hint' }), persistBtn),
      ], el('p', { class: 'set-note', text: 'Everything stays on this iPhone. Nothing is ever uploaded.' })),
      section('Help', [
        row('System check', 'Test the camera, offline use and sharing.',
          el('a', { class: 'btn btn-secondary btn-small', href: 'check.html', text: 'Open', 'aria-label': 'Open system check' })),
        row('Diagnostics report', 'Copy details to paste into a bug report.', copyBtn),
      ]),
      section('About', [
        row('Pocket Scanner', 'Version ' + APP_VERSION, null),
        row('Offline use', offlineText, offlineRetry),
        row('Open-source licenses', 'OpenCV, Tesseract.js, pdf-lib', licencesBtn),
      ]));

    root.append(bar, body);
  }

  return {
    enter() {
      active = true;
      visit++;
      render();
      refreshStorage();
      refreshOffline();
      listenOffline(true);
    },
    leave() {
      active = false;
      visit++;
      listenOffline(false);
    },
  };
}

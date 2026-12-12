/* Export screen ('export'): turns a document into a PDF, or shares its pages as pictures (JPG files).
 *
 * Params: { docId }. See docs/STAGE1-SPEC.md §10.2.
 * - File name (default: the document's name), page size (A4 / Letter / Legal / Fit to image; setting
 *   'pageSize') and quality (config EXPORT_PRESETS; setting 'exportQuality'), each preset showing an
 *   estimated file size. Choices are remembered as soon as they are tapped.
 * - Estimates are worked out after the screen opens. 'Original' = the stored page pictures' sizes added
 *   up (exact, they go in unchanged). The other presets re-encode up to 3 sample pages spread through
 *   the document (first, middle, last) exactly the way the export does, then scale up to all pages.
 * - Create PDF: progress overlay ("Page 7 of 120", Cancel) and the screen is kept awake. Pages are
 *   handled strictly one at a time (decode → re-encode → handed to the streaming PDF writer → bitmap
 *   closed), so memory stays flat even for 100+ page documents. 'Original' never decodes anything: the
 *   stored JPEGs are embedded as they are (js/pdf-writer.js references the IndexedDB Blobs).
 *   A page that fails (can't be read, or takes too long) is tried once more by itself; if it fails
 *   again the user chooses: Try again (main), Skip page, Stop.
 * - Result panel: Share PDF (share sheet; called synchronously inside the tap, as iPhone requires),
 *   Save to device (download; the only option where the share sheet is missing), Done.
 *   Sharing makes iPhone read the whole file into memory, so for a PDF over SHARE_WARN_BYTES the
 *   panel warns first and offers "Make a smaller PDF" as the main button, "Share anyway" second.
 * - Share pages as pictures: for documents of up to 30 pages, the stored processed pictures as they are
 *   (JPG files named "<name> - page N.jpg"). Plain "pictures" on screen, like the page screen's Picture.
 * - Wording: a page left out of the PDF "couldn't be added" (same words as the dialog that asked), and
 *   a PDF too big to email is sent another way (AirDrop) or kept with "Save to Files", on the options
 *   form as on the result panel.
 *
 * Memory rules followed here: at most one decoded picture at a time (estimates pause while a PDF is
 * made), every ImageBitmap is closed, nothing is kept after leaving the screen, and the scanner
 * engine (100–200 MB, js/cv-client.js) is asked to give its memory back before making or sharing. */

import { EXPORT_PRESETS, MAX_SIDE, PROCESSED_QUALITY } from './config.js';
import { createPdf, readJpegInfo } from './pdf-writer.js';
import { withTimeout } from './timers.js';

const PAGE_SIZE_OPTIONS = [
  { id: 'a4', label: 'A4', hint: 'A4 paper (21 × 29.7 cm). Wide pages are turned sideways.' },
  { id: 'letter', label: 'Letter', hint: 'US Letter paper (8.5 × 11 in). Wide pages are turned sideways.' },
  { id: 'legal', label: 'Legal', hint: 'US Legal paper (8.5 × 14 in). Wide pages are turned sideways.' },
  { id: 'fit', label: 'Fit to image', hint: 'Each page takes the shape of its scan, with no white edges.' },
];
const DEFAULT_PAGE_SIZE = 'a4';
const DEFAULT_QUALITY = 'high';
const JPG_SHARE_MAX_PAGES = 30;
const SAMPLE_PAGES = 3;                  // pages re-encoded per preset for the size estimates
const ESTIMATE_BYTES_PER_PAGE = 2048;    // PDF structure per page added to preset estimates
const PDF_BYTES_PER_PAGE = 600;          // real PDF structure per page (objects + xref), for 'Original'
const PDF_BYTES_FIXED = 1024;            // header, catalog, info, trailer
// 'Fit to image' page size: a stored page counts as a 300 dpi scan (a full-resolution capture of an
// A4 page is about 3000 px tall, so the PDF page comes out close to the real paper size), whatever
// quality is chosen; tiny pictures still get a page at least 6 inches on its long side.
const FIT_REFERENCE_DPI = 300;
const FIT_MIN_INCHES = 6;
const EMAIL_SIZE_LIMIT = 20 * 1024 * 1024;
// Sharing reads the whole PDF into the app's memory on iPhone; above this, warn before sharing.
// 1000-based, like the sizes shown (ui.formatBytes), so "151 MB" warns and "149 MB" doesn't.
const SHARE_WARN_BYTES = 150 * 1000 * 1000;
// One decode or encode (iPhone may never answer when memory is low). Pausable: only visible time
// counts, because iPhone freezes the app in the background (js/timers.js).
const STEP_TIMEOUT_MS = 60000;
const RETRY_PAUSE_MS = 400;              // before the automatic second try of a failed page
const ESTIMATE_DELAY_MS = 300;           // let the screen appear before the estimate work starts
const ESTIMATE_STOP_WAIT_MS = 3000;      // longest wait for a running estimate before making the PDF
const BLOB_LOAD_BATCH = 8;
const ESTIMATE_CACHE_SIZE = 8;

/** Remembered estimates (average re-encoded bytes per page), so re-opening the screen is instant.
 *  Key: document id + page count + page change times + stored sizes (any page change gives a new key). */
const estimateCache = new Map();

// ---------- small helpers (no view state) ----------
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pagesText = (n) => (n === 1 ? '1 page' : n + ' pages');

function closeBitmap(bitmap) {
  if (bitmap && typeof bitmap.close === 'function') {
    try { bitmap.close(); } catch (e) { /* already closed */ }
  }
}

/** Up to k page indexes spread evenly through n pages (always first and last). */
function sampleIndexes(n, k) {
  if (n <= k) return Array.from({ length: n }, (_, i) => i);
  const out = new Set();
  for (let j = 0; j < k; j++) out.add(Math.round((j * (n - 1)) / (k - 1)));
  return [...out];
}

/** dpi for 'Fit to image', so every quality gives the same physical page size (see FIT_REFERENCE_DPI). */
function fitDpi(storedLongSide, exportedLongSide) {
  if (!(exportedLongSide > 0)) return 200;
  const reference = storedLongSide > 0 ? storedLongSide : exportedLongSide;
  const inches = Math.max(FIT_MIN_INCHES, reference / FIT_REFERENCE_DPI);
  return exportedLongSide / inches;
}

function validPageSize(value) {
  return PAGE_SIZE_OPTIONS.some((o) => o.id === value) ? value : DEFAULT_PAGE_SIZE;
}
function validQuality(value) {
  return EXPORT_PRESETS.some((p) => p.id === value) ? value : DEFAULT_QUALITY;
}

function skippedText(pageNumbers) {
  if (pageNumbers.length === 1) return 'Page ' + pageNumbers[0] + " was left out because it couldn't be added.";
  return 'Pages ' + pageNumbers.join(', ') + " were left out because they couldn't be added.";
}

/** The next smaller quality (Original → High → Medium → Small), or null after Small. */
function smallerQuality(id) {
  const i = EXPORT_PRESETS.findIndex((p) => p.id === id);
  return i >= 0 && i + 1 < EXPORT_PRESETS.length ? EXPORT_PRESETS[i + 1].id : null;
}

/** "Too big to email" advice that names only qualities smaller than the one used. */
function emailHint(qualityId) {
  const smaller = [];
  for (let id = smallerQuality(qualityId); id && smaller.length < 2; id = smallerQuality(id)) {
    smaller.push(EXPORT_PRESETS.find((p) => p.id === id).label);
  }
  if (!smaller.length) return 'This file may be too big to email. Send it another way, for example with AirDrop.';
  return 'This file may be too big to email. Choose ' + smaller.join(' or ') + ' for a smaller file.';
}

export function createView(root, app) {
  const { db, pages, images, share, ui, cv } = app.services;
  const { el, icon } = ui;

  // ---------- state ----------
  let gen = 0;               // bumped on enter, leave and reload: async work from an older round stops
  let doc = null;
  let pageList = [];         // page records in document order
  let blobs = [];            // stored processed JPEG Blobs (IndexedDB handles; not read into memory)
  let blobsReady = false;
  let originalBytes = 0;     // sum of stored processed picture sizes
  let pageSize = DEFAULT_PAGE_SIZE;
  let quality = DEFAULT_QUALITY;
  let estimates = {};        // presetId -> estimated PDF bytes | 'error'
  let estimateRun = null;    // { stop: boolean, idle: Promise } while estimates are being worked out
  let job = null;            // PDF being made: { cancelled, progress, release }
  let result = null;         // finished PDF: { file, title, size, pageCount, skipped, typedName, quality }
  let resultToast = null;    // toast shown on the result panel (closed when the panel goes away)
  let sharing = false;       // a share sheet is open (a second share() call would fail)
  let jpgCache = { key: null, files: [] };
  let reloadTimer = 0;
  let jpgTimer = 0;
  let listening = false;

  // ---------- DOM references (rebuilt by each render) ----------
  let bodyEl = null;
  let bottomBar = null;
  let createBtn = null;
  let nameInput = null;
  let sizeHintEl = null;
  let warningEl = null;
  let jpgBtn = null;
  let jpgHintEl = null;
  let estimateEls = {};
  let hintEls = {};
  let optionEls = {};

  // =============================================================================================
  // Rendering
  // =============================================================================================

  function renderShell() {
    root.textContent = '';
    const back = el('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Back', on: { click: () => app.back() } }, icon('back'));
    const bar = el('header', { class: 'topbar' }, back, el('h1', { class: 'topbar-title', text: 'Export PDF' }));
    bodyEl = el('div', { class: 'screen-body exp-body' });
    createBtn = el('button', { class: 'btn btn-wide exp-create', type: 'button', disabled: true, on: { click: onCreateTap } },
      icon('file'), 'Create PDF');
    bottomBar = el('footer', { class: 'bottombar exp-bottombar' }, createBtn);
    root.append(bar, bodyEl, bottomBar);
  }

  function renderLoading() {
    bodyEl.textContent = '';
    bottomBar.hidden = false;
    createBtn.disabled = true;
    bodyEl.append(el('div', { class: 'exp-loading', role: 'status' },
      el('div', { class: 'spinner', 'aria-hidden': 'true' }),
      el('span', { class: 'sr-only', text: 'Loading the document…' })));
  }

  /** The options form. typedName keeps what the user typed when the form is rebuilt. */
  function renderForm(typedName) {
    // A toast from the result panel ("Saving…") would sit on the Create PDF button now shown again.
    closeResultToast();
    bodyEl.textContent = '';
    bodyEl.scrollTop = 0;
    bottomBar.hidden = false;
    nameInput = sizeHintEl = warningEl = jpgBtn = jpgHintEl = null;
    estimateEls = {};
    hintEls = {};
    optionEls = {};
    const n = pageList.length;
    const content = el('div', { class: 'exp-content' });

    content.append(el('div', { class: 'card exp-summary' },
      el('div', { class: 'exp-summary-icon', 'aria-hidden': 'true' }, icon('pages')),
      el('div', { class: 'exp-summary-text' },
        el('div', { class: 'exp-doc-name', text: doc.name || 'Untitled' }),
        el('div', { class: 'exp-doc-meta', text: pagesText(n) }))));

    if (!n) {
      nameInput = null;
      content.append(el('div', { class: 'empty exp-empty' },
        el('h2', { text: 'No pages yet' }),
        el('p', { text: 'Add pages to this document first, then come back to make a PDF.' })));
      bodyEl.append(content);
      createBtn.disabled = true;
      return;
    }

    // --- file name ---
    nameInput = el('input', {
      id: 'exp-file-name', class: 'input exp-name-input', type: 'text', maxlength: '80',
      autocomplete: 'off', autocapitalize: 'sentences', spellcheck: 'false', enterkeyhint: 'done',
    });
    nameInput.value = typeof typedName === 'string' ? typedName : (doc.name || '');
    nameInput.placeholder = doc.name || 'Scan';
    nameInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); nameInput.blur(); } // closes the iPhone keyboard
    });
    nameInput.addEventListener('input', () => {
      // Get the JPG files ready under the new name before the next tap (sharing can't wait).
      clearTimeout(jpgTimer);
      jpgTimer = setTimeout(prepareJpgFiles, 250);
    });
    content.append(el('section', { class: 'exp-section' },
      el('label', { class: 'field-label', for: 'exp-file-name', text: 'File name' }),
      el('div', { class: 'exp-name-row' }, nameInput, el('span', { class: 'exp-ext', 'aria-hidden': 'true', text: '.pdf' }))));

    // --- page size ---
    const group = el('div', { class: 'segmented exp-segmented', role: 'group', 'aria-labelledby': 'exp-size-label' });
    for (const opt of PAGE_SIZE_OPTIONS) {
      group.append(el('button', {
        type: 'button', text: opt.label, dataset: { size: opt.id }, 'aria-pressed': String(opt.id === pageSize),
        on: { click: () => choosePageSize(opt.id, group) },
      }));
    }
    sizeHintEl = el('p', { class: 'exp-hint', text: pageSizeHint(pageSize) });
    content.append(el('section', { class: 'exp-section' },
      el('h2', { class: 'field-label', id: 'exp-size-label', text: 'Page size' }), group, sizeHintEl));

    // --- quality ---
    const list = el('div', { class: 'exp-options', role: 'radiogroup', 'aria-labelledby': 'exp-quality-label' });
    for (const preset of EXPORT_PRESETS) {
      const radio = el('input', { type: 'radio', name: 'exp-quality', value: preset.id, class: 'exp-radio' });
      radio.checked = preset.id === quality;
      radio.addEventListener('change', () => { if (radio.checked) chooseQuality(preset.id); });
      const estimate = el('span', { class: 'exp-estimate' });
      const hint = el('span', { class: 'exp-option-hint', text: presetHint(preset) });
      const row = el('label', { class: 'exp-option' + (preset.id === quality ? ' exp-selected' : '') },
        radio,
        el('span', { class: 'exp-option-text' },
          el('span', { class: 'exp-option-label', text: preset.label }),
          hint),
        estimate);
      estimateEls[preset.id] = estimate;
      hintEls[preset.id] = hint;
      optionEls[preset.id] = row;
      list.append(row);
    }
    warningEl = el('p', { class: 'exp-warning', hidden: true });
    content.append(el('section', { class: 'exp-section' },
      el('h2', { class: 'field-label', id: 'exp-quality-label', text: 'Quality' }), list, warningEl,
      el('p', { class: 'exp-hint', text: 'Your saved pages stay as they are. Quality only changes this PDF.' })));

    // --- pages as pictures ---
    jpgBtn = el('button', { class: 'btn btn-secondary btn-wide', type: 'button', on: { click: onShareJpgTap } },
      icon('photos'), 'Share pages as pictures');
    jpgHintEl = el('p', { class: 'exp-hint' });
    content.append(el('section', { class: 'exp-section exp-jpg' }, jpgBtn, jpgHintEl));

    bodyEl.append(content);
    createBtn.disabled = !!job;
    updateEstimates();
    updateJpg();
  }

  function renderResult() {
    const r = result;
    bodyEl.textContent = '';
    bodyEl.scrollTop = 0;
    bottomBar.hidden = true;
    nameInput = null;

    let canShare = false;
    try { canShare = !!share.canShareFiles([r.file]); } catch (e) { canShare = false; }
    // Sharing makes iPhone copy the whole file into the app's memory; a very big one can make the
    // app close. Then the warning comes first and the safer choice is the main button.
    const veryBig = canShare && r.size > SHARE_WARN_BYTES;
    const smaller = veryBig ? smallerQuality(r.quality) : null;
    const button = (label, iconName, primary, onClick) => el('button', {
      class: 'btn btn-wide' + (primary ? '' : ' btn-secondary'), type: 'button', on: { click: onClick },
    }, iconName ? icon(iconName) : null, label);

    const actions = [];
    let note = null;
    if (veryBig) {
      note = el('p', { class: 'exp-warning exp-big-warning', id: 'exp-big-warning', role: 'note',
        text: 'This PDF is ' + ui.formatBytes(r.size) + '. Very big files can make the app close while sharing on iPhone.' });
      if (smaller) actions.push(button('Make a smaller PDF', 'file', true, onSmallerTap));
    } else if (r.size > EMAIL_SIZE_LIMIT) {
      note = el('p', { class: 'exp-hint', text: emailHint(r.quality) });
    }
    if (canShare) {
      const shareBtn = button(veryBig ? 'Share anyway' : 'Share PDF', 'share', !veryBig, onSharePdfTap);
      // Saving to the Files app is one of the share sheet's choices, which nothing else says.
      const shareHint = el('p', { class: 'exp-hint exp-share-hint', id: 'exp-share-hint', text: 'To keep it in the Files app, choose “Save to Files”.' });
      shareBtn.setAttribute('aria-describedby', (veryBig ? 'exp-big-warning ' : '') + 'exp-share-hint');
      actions.push(shareBtn, shareHint);
    }
    // Without a share sheet, saving is the main action (also when nothing smaller can be made).
    actions.push(button('Save to device', 'download', !canShare || (veryBig && !smaller), onSaveTap));
    actions.push(el('button', { class: 'btn btn-ghost btn-wide', type: 'button', on: { click: () => app.back() } }, 'Done'));
    const title = el('h2', { class: 'exp-result-title', tabindex: '-1', text: 'Your PDF is ready' });

    bodyEl.append(el('div', { class: 'exp-content exp-result' },
      el('div', { class: 'exp-result-icon', 'aria-hidden': 'true' }, icon('check')),
      title,
      el('p', { class: 'exp-result-name', text: r.file.name }),
      el('p', { class: 'exp-result-meta', text: pagesText(r.pageCount) + ' · ' + ui.formatBytes(r.size) }),
      r.skipped.length ? el('p', { class: 'exp-warning', text: skippedText(r.skipped) }) : null,
      note,
      el('div', { class: 'exp-result-actions' }, actions),
      el('button', { class: 'btn btn-ghost btn-small exp-change', type: 'button', on: { click: backToOptions } }, 'Change options')));
    // Move focus to the heading so screen readers announce the result.
    try { title.focus({ preventScroll: true }); } catch (e) { /* not focusable here */ }
  }

  /** Medium says "Good for email" only when it really fits in an email (EMAIL_SIZE_LIMIT). Until its
   *  estimate is known, the exact Original size tells (Medium is never bigger than Original). */
  function presetHint(preset) {
    if (preset.id !== 'medium') return preset.hint;
    const known = typeof estimates.medium === 'number' ? estimates.medium
      : (typeof estimates.original === 'number' ? estimates.original : null);
    return known !== null && known <= EMAIL_SIZE_LIMIT ? preset.hint : 'Smaller file';
  }

  function pageSizeHint(id) {
    const opt = PAGE_SIZE_OPTIONS.find((o) => o.id === id);
    return opt ? opt.hint : '';
  }

  function choosePageSize(id, group) {
    pageSize = id;
    for (const b of group.children) b.setAttribute('aria-pressed', String(b.dataset.size === id));
    if (sizeHintEl) sizeHintEl.textContent = pageSizeHint(id);
    app.settings.set('pageSize', id);
  }

  function chooseQuality(id) {
    quality = id;
    for (const [presetId, row] of Object.entries(optionEls)) row.classList.toggle('exp-selected', presetId === id);
    app.settings.set('exportQuality', id);
    updateWarning();
  }

  function updateEstimates() {
    for (const preset of EXPORT_PRESETS) {
      const hint = hintEls[preset.id];
      if (hint) hint.textContent = presetHint(preset);
      const target = estimateEls[preset.id];
      if (!target) continue;
      const value = estimates[preset.id];
      if (typeof value === 'number') {
        // 'Original' is exact (the stored pictures go in unchanged); the others are estimates.
        target.textContent = (preset.maxSide ? '≈ ' : '') + ui.formatBytes(value);
        target.classList.remove('exp-pending');
      } else {
        target.textContent = value === 'error' ? 'Size unknown' : 'Calculating…';
        target.classList.add('exp-pending');
      }
    }
    updateWarning();
  }

  function updateWarning() {
    if (!warningEl) return;
    const value = estimates[quality];
    const tooBig = typeof value === 'number' && value > EMAIL_SIZE_LIMIT;
    warningEl.hidden = !tooBig;
    if (tooBig) {
      warningEl.textContent = quality === 'small'
        ? 'This PDF may be too big to email (most email allows about 20 MB). Send it another way, for example with AirDrop. To keep it in the Files app, choose “Save to Files” when you share it.'
        : 'This PDF may be too big to email (most email allows about 20 MB). A lower quality makes it smaller.';
    }
  }

  function updateJpg() {
    if (!jpgBtn) return;
    const n = pageList.length;
    let hint;
    let enabled = false;
    if (n > JPG_SHARE_MAX_PAGES) {
      hint = 'Only for documents with up to ' + JPG_SHARE_MAX_PAGES + ' pages. This one has ' + n + '.';
    } else if (!blobsReady) {
      hint = 'Getting the pages ready…';
    } else if (!blobs.some(Boolean)) {
      hint = "The page pictures couldn't be read.";
    } else {
      enabled = true;
      hint = n === 1 ? 'Sends the page as a picture.' : 'Sends each page as a separate picture.';
    }
    jpgBtn.disabled = !enabled || !!job;
    jpgHintEl.textContent = hint;
  }

  // =============================================================================================
  // Loading
  // =============================================================================================

  /** Load the document and its page records. Returns false (and leaves the screen) if that fails. */
  async function loadDoc(docId, myGen) {
    try {
      const d = await db.getDoc(docId);
      if (myGen !== gen) return false;
      if (!d) { goBack("This document isn't here any more."); return false; }
      const list = d.pageIds && d.pageIds.length ? await db.getPages(d.pageIds) : [];
      if (myGen !== gen) return false;
      doc = d;
      pageList = list;
      return true;
    } catch (err) {
      if (myGen !== gen) return false;
      console.error('Export: loading the document failed', err);
      goBack("Couldn't open the document. Try again.");
      return false;
    }
  }

  /** Leave this screen (deferred, so it never runs inside the app's own screen switch). */
  function goBack(message) {
    if (message) ui.toast(message);
    const myGen = gen;
    setTimeout(() => { if (myGen === gen && app.current === 'export') app.back(); }, 0);
  }

  /** Get a Blob handle for every page's processed picture (cheap: no picture data is read), then
   *  show the exact 'Original' size, get the JPG files ready and start the other estimates. */
  async function loadPictures(myGen) {
    const n = pageList.length;
    const list = new Array(n).fill(null);
    let total = 0;
    for (let start = 0; start < n; start += BLOB_LOAD_BATCH) {
      const batch = pageList.slice(start, start + BLOB_LOAD_BATCH);
      const found = await Promise.all(batch.map((page) =>
        Promise.resolve().then(() => pages.getProcessedBlob(page)).catch(() => null)));
      if (myGen !== gen) return;
      found.forEach((b, j) => {
        if (b && b.size) { list[start + j] = b; total += b.size; }
      });
    }
    blobs = list;
    blobsReady = true;
    originalBytes = total;
    estimates.original = total ? total + n * PDF_BYTES_PER_PAGE + PDF_BYTES_FIXED : 'error';
    updateEstimates();
    prepareJpgFiles();
    updateJpg();
    startEstimates();
  }

  // =============================================================================================
  // Turning stored pages into PDF pictures (shared by the estimates and the export)
  // =============================================================================================

  /** Decode at most maxSide and encode as JPEG. Returns the JPEG and its real header values. */
  async function reencode(blob, maxSide, jpegQuality) {
    const bitmap = await withTimeout(images.decodeImage(blob, maxSide), STEP_TIMEOUT_MS, { onLate: closeBitmap });
    let out;
    try {
      out = await withTimeout(images.encodeJpeg(bitmap, jpegQuality), STEP_TIMEOUT_MS);
    } finally {
      closeBitmap(bitmap); // free the decoded picture straight away
    }
    const info = await readJpegInfo(out.blob);
    if (!info || !info.pdfSafe) throw new Error('The new picture could not be read back');
    return { jpeg: out.blob, width: info.width, height: info.height, components: info.components };
  }

  /**
   * The JPEG that goes into the PDF for one stored page picture.
   * 'Original': the stored JPEG unchanged, unless it can't go into a PDF as it is (unusual JPEG type
   * or an EXIF rotation, which PDF readers ignore) – then it is re-encoded upright at full size.
   * Other presets: re-encoded; but a page that needed no shrinking keeps its stored picture when that
   * is already smaller (better quality and smaller – re-encoding can't help it).
   */
  async function pdfPicture(blob, preset, fallbackLongSide) {
    const info = await readJpegInfo(blob).catch(() => null);
    const storedLongSide = info ? Math.max(info.width, info.height) : fallbackLongSide;
    const asIs = !!(info && info.pdfSafe && info.orientation === 1);
    const stored = asIs
      ? { jpeg: blob, width: info.width, height: info.height, components: info.components, storedLongSide }
      : null;
    if (stored && !preset.maxSide) return stored;
    const out = await reencode(blob, preset.maxSide || MAX_SIDE, preset.quality || PROCESSED_QUALITY);
    if (stored && stored.width === out.width && stored.height === out.height && blob.size <= out.jpeg.size) return stored;
    return { ...out, storedLongSide };
  }

  // =============================================================================================
  // Size estimates
  // =============================================================================================

  function estimateKey() {
    const changed = pageList.reduce((sum, p) => sum + (Number(p.updatedAt) || 0), 0);
    return doc.id + '|' + pageList.length + '|' + changed + '|' + originalBytes;
  }

  function rememberEstimates(key, averages) {
    estimateCache.delete(key);
    estimateCache.set(key, averages);
    while (estimateCache.size > ESTIMATE_CACHE_SIZE) estimateCache.delete(estimateCache.keys().next().value);
  }

  const totalFor = (averageBytes, n) => Math.round(averageBytes * n + ESTIMATE_BYTES_PER_PAGE * n);

  /** Work out the missing preset estimates in the background (one picture at a time). */
  function startEstimates() {
    if (!doc || !blobsReady || job || result || estimateRun) return;
    const n = pageList.length;
    const missing = () => EXPORT_PRESETS.filter((p) => p.maxSide && typeof estimates[p.id] !== 'number');
    if (!n || !missing().length) return;

    const key = estimateKey();
    const averages = Object.assign({}, estimateCache.get(key) || {});
    for (const p of missing()) if (typeof averages[p.id] === 'number') estimates[p.id] = totalFor(averages[p.id], n);
    updateEstimates();
    const todo = missing();
    if (!todo.length) return;

    const samples = sampleIndexes(n, SAMPLE_PAGES).filter((i) => blobs[i]);
    if (!samples.length) {
      for (const p of todo) estimates[p.id] = 'error';
      updateEstimates();
      return;
    }

    const myGen = gen;
    const runBlobs = blobs;    // the pictures this run measures; replaced when the document reloads
    const runPages = pageList;
    const run = { stop: false, idle: null };
    const stopped = () => run.stop || myGen !== gen || blobs !== runBlobs;
    run.idle = (async () => {
      await delay(ESTIMATE_DELAY_MS);
      for (const preset of todo) {
        let sum = 0;
        let count = 0;
        for (const i of samples) {
          if (stopped()) return;
          try {
            const page = runPages[i];
            const picture = await pdfPicture(runBlobs[i], preset, Math.max(page.outW || 0, page.outH || 0));
            sum += picture.jpeg.size;
            count++;
          } catch (err) {
            console.warn('Export: size estimate for page ' + (i + 1) + ' failed', err);
          }
        }
        if (stopped()) return;
        if (count) {
          averages[preset.id] = sum / count;
          estimates[preset.id] = totalFor(sum / count, n);
        } else {
          estimates[preset.id] = 'error';
        }
        updateEstimates();
      }
      rememberEstimates(key, averages);
    })().catch((err) => console.warn('Export: size estimates failed', err))
      .finally(() => {
        if (estimateRun !== run) return;
        estimateRun = null;
        // Stopped early (a PDF started, the document reloaded…): pick up again when that allows it.
        // startEstimates() does nothing while a PDF is being made, one is shown, or pages are loading.
        if (stopped()) setTimeout(startEstimates, 0);
      });
    estimateRun = run;
  }

  /** Ask a running estimate to stop; resolves when its current picture is done (or after a few s). */
  function stopEstimates() {
    const run = estimateRun;
    if (!run) return Promise.resolve();
    run.stop = true;
    return Promise.race([run.idle, delay(ESTIMATE_STOP_WAIT_MS)]);
  }

  // =============================================================================================
  // Making the PDF
  // =============================================================================================

  function typedBaseName() {
    const typed = nameInput ? nameInput.value : (result ? result.typedName : '');
    return String(typed || '').trim().replace(/\.pdf$/i, '').trim() || (doc && doc.name) || 'Scan';
  }

  /** The file name without extension: the typed name made safe; when nothing of it is left (e.g.
   *  only '/' and ':'), the document's name; then 'Scan'. */
  function baseFileName() {
    let name = '';
    try { name = share.safeFileName(typedBaseName(), '', (doc && doc.name) || 'Scan'); } catch (e) { name = ''; }
    return String(name || '').trim() || 'Scan';
  }

  function pdfFileName() {
    let name = '';
    try { name = share.safeFileName(baseFileName(), 'pdf'); } catch (e) { name = ''; }
    name = String(name || '').trim();
    if (!name || /^\.pdf$/i.test(name)) name = 'Scan.pdf';
    if (!/\.pdf$/i.test(name)) name += '.pdf';
    return name;
  }

  /** Asks the scanner engine to give its memory back (it restarts by itself when a screen needs it;
   *  work in progress, such as scans still being saved, is never stopped). */
  function freeEngineMemory() {
    try {
      if (cv && typeof cv.freeMemory === 'function') cv.freeMemory();
    } catch (e) { /* not important */ }
  }

  function onCreateTap() {
    if (job || !doc || !pageList.length) return;
    let awake;
    try {
      awake = ui.keepAwake(); // iPhone only grants the wake lock during a tap
    } catch (e) {
      awake = Promise.resolve(null);
    }
    if (nameInput) nameInput.blur();
    freeEngineMemory(); // making a PDF needs memory; nothing here uses the engine
    makePdf(awake).catch((err) => console.error('Export: making the PDF failed', err));
  }

  async function makePdf(awakePromise) {
    const myGen = gen;
    const preset = EXPORT_PRESETS.find((p) => p.id === quality) || EXPORT_PRESETS[0];
    const size = pageSize;
    const fileName = pdfFileName();
    const title = fileName.replace(/\.pdf$/i, '');
    const typedName = nameInput ? nameInput.value : '';
    const list = pageList.slice();
    const stored = blobs.slice();
    const n = list.length;

    const thisJob = { cancelled: false, progress: null, release: null, inFlight: null };
    job = thisJob;
    createBtn.disabled = true;
    if (jpgBtn) jpgBtn.disabled = true;
    Promise.resolve(awakePromise).then((release) => {
      if (typeof release !== 'function') return;
      if (job === thisJob && !thisJob.cancelled) thisJob.release = release;
      else try { release(); } catch (e) { /* ignore */ }
    }, () => { /* no wake lock: not critical */ });

    const skipped = [];
    try {
      thisJob.progress = ui.progress({ title: 'Making your PDF', cancellable: true, onCancel: () => cancelJob(thisJob, true) });
      thisJob.progress.update('Getting ready…', 0);

      // Let a running size estimate finish its current picture: never two big pictures in memory.
      await stopEstimates();
      if (thisJob.cancelled) return;
      if (myGen !== gen) { cancelJob(thisJob, false); return; }

      const writer = createPdf({ title });
      for (let i = 0; i < n; i++) {
        if (thisJob.cancelled) return;
        thisJob.progress.update('Page ' + (i + 1) + ' of ' + n, i / n);
        let picture = null;
        for (let attempt = 1; !picture; attempt++) {
          try {
            picture = await pagePicture(thisJob, list[i], stored[i], preset, attempt);
          } catch (err) {
            if (thisJob.cancelled) return;
            console.warn('Export: page ' + (i + 1) + ' failed (try ' + attempt + ')', err);
            // Often a passing problem (memory was short, the app was switched away): try once more
            // by itself before asking.
            if (attempt === 1) {
              await delay(RETRY_PAUSE_MS);
              if (thisJob.cancelled) return;
              continue;
            }
            const answer = await askAboutPage(i + 1, n);
            if (thisJob.cancelled) return;
            if (answer === 'retry') continue;
            if (answer !== 'skip') { const stop = new Error('Stopped'); stop.userStopped = true; throw stop; }
            break;
          }
        }
        if (!picture) { skipped.push(i + 1); continue; }
        if (thisJob.cancelled) return;
        writer.addImagePage({
          jpeg: picture.jpeg,
          width: picture.width,
          height: picture.height,
          pageSize: size,
          dpi: fitDpi(picture.storedLongSide, Math.max(picture.width, picture.height)),
          components: picture.components,
        });
        picture = null;
        await delay(0); // let the progress bar repaint and freed memory be reclaimed
      }
      if (thisJob.cancelled) return;
      if (!writer.pageCount) throw new Error('No pages could be added');
      thisJob.progress.update('Finishing…', 1);
      const pdf = writer.finish();
      const file = new File([pdf], fileName, { type: 'application/pdf', lastModified: Date.now() });
      endJob(thisJob);
      if (myGen !== gen) return;
      result = { file, title, size: pdf.size, pageCount: writer.pageCount, skipped, typedName, quality: preset.id };
      renderResult();
    } catch (err) {
      if (thisJob.cancelled) return;
      endJob(thisJob);
      if (myGen !== gen) return;
      if (err && err.userStopped) {
        ui.toast('Stopped. No PDF was made.');
      } else {
        console.error('Export: making the PDF failed', err);
        ui.toast("Couldn't make the PDF. Try again, or choose a smaller quality.");
      }
      startEstimates();
    }
  }

  /** One page's picture for the PDF. A second or later try reads the stored picture again (the
   *  handle from the first read may have gone bad). */
  async function pagePicture(thisJob, page, storedBlob, preset, attempt) {
    let blob = null;
    if (attempt > 1) blob = await Promise.resolve().then(() => pages.getProcessedBlob(page)).catch(() => null);
    if (!blob) blob = storedBlob || await Promise.resolve().then(() => pages.getProcessedBlob(page));
    if (!blob || !blob.size) throw new Error('The page picture is missing');
    // Remembered so that after Cancel the estimates wait until this picture is freed.
    thisJob.inFlight = pdfPicture(blob, preset, Math.max(page.outW || 0, page.outH || 0));
    return thisJob.inFlight;
  }

  /** A page failed twice: 'retry' | 'skip' | 'stop'. "Try again" is the main choice (skipping
   *  leaves a hole in the document); a one-page PDF can't skip its only page. */
  function askAboutPage(pageNumber, n) {
    const title = 'Page ' + pageNumber + " couldn't be added";
    if (n === 1) {
      return ui.choose({
        title,
        message: 'Try again, or stop and try later.',
        choices: [{ id: 'stop', label: 'Stop' }, { id: 'retry', label: 'Try again', primary: true }],
      });
    }
    return ui.choose({
      title,
      message: 'Try again, or make the PDF without this page? You can retake the page later.',
      choices: [
        { id: 'retry', label: 'Try again', primary: true },
        { id: 'skip', label: 'Skip page' },
        { id: 'stop', label: 'Stop' },
      ],
    });
  }

  /** Close the progress overlay, release the wake lock and unlock the form. */
  function endJob(j) {
    if (j.progress) {
      const p = j.progress;
      j.progress = null;
      try { p.close(); } catch (e) { /* already closed */ }
    }
    if (j.release) {
      const release = j.release;
      j.release = null;
      try { release(); } catch (e) { /* ignore */ }
    }
    if (job === j) job = null;
    if (createBtn) createBtn.disabled = !pageList.length;
    updateJpg();
  }

  function cancelJob(j, byUser) {
    if (j.cancelled) return;
    j.cancelled = true; // the page loop stops at its next step; a late picture is simply dropped
    endJob(j);
    if (byUser) {
      ui.toast('Stopped. No PDF was made.');
      // Resume the estimates once the page that was being converted has been freed.
      Promise.resolve(j.inFlight).catch(() => {}).then(() => startEstimates());
    }
  }

  function backToOptions() {
    const typedName = result ? result.typedName : null;
    result = null; // let the finished PDF be freed
    renderForm(typedName); // also closes the result panel's toast
    startEstimates();
  }

  /** "Make a smaller PDF" (very big PDF): back to the options with the next smaller quality chosen. */
  function onSmallerTap() {
    const next = smallerQuality(result && result.quality);
    if (next) {
      quality = next;
      app.settings.set('exportQuality', next);
    }
    backToOptions();
  }

  /** Toasts on the result panel are remembered so they can be closed with it: the panel has no
   *  bottom bar, so they sit where the options' Create PDF button appears. */
  function showResultToast(message) {
    closeResultToast();
    resultToast = ui.toast(message);
  }

  function closeResultToast() {
    const t = resultToast;
    resultToast = null;
    if (t) {
      try { t.close(true); } catch (e) { /* already gone */ }
    }
  }

  // =============================================================================================
  // Sharing and saving
  // =============================================================================================

  function onSharePdfTap() {
    if (!result || sharing) return;
    let pending;
    try {
      // The very first real call in the tap: iPhone refuses share() after any waiting.
      pending = share.shareFiles([result.file], { title: result.title });
    } catch (err) {
      pending = Promise.reject(err);
    }
    // The share sheet now copies the whole file into memory: give it the engine's memory too.
    freeEngineMemory();
    sharing = true;
    Promise.resolve(pending)
      .catch((err) => {
        console.warn('Export: sharing the PDF failed', err);
        if (result) showResultToast("Couldn't open the share sheet. Use Save to device, or make a smaller PDF.");
      })
      .finally(() => { sharing = false; });
  }

  function onSaveTap() {
    if (!result) return;
    try {
      share.download(result.file);
      showResultToast('Saving… Look in your Downloads (on iPhone: the Files app).');
    } catch (err) {
      console.warn('Export: saving the PDF failed', err);
      showResultToast("Couldn't save the file. Try Share PDF instead.");
    }
  }

  /** The pages as JPG Files named "<name> - page N.jpg" (prepared ahead so the tap can share at once). */
  function jpgFiles() {
    // Shortened by whole characters (an emoji is two UTF-16 units), leaving room for " - page N".
    const base = Array.from(baseFileName()).slice(0, 60).join('').trim() || 'Scan';
    if (jpgCache.key === base && jpgCache.blobs === blobs) return jpgCache.files;
    const files = [];
    blobs.forEach((b, i) => {
      if (!b) return;
      let name = '';
      try { name = share.safeFileName(base + ' - page ' + (i + 1), 'jpg'); } catch (e) { name = ''; }
      if (!name || !/\.jpe?g$/i.test(name)) name = 'Page ' + (i + 1) + '.jpg';
      files.push(new File([b], name, { type: 'image/jpeg' })); // references the stored Blob, no copy
    });
    jpgCache = { key: base, blobs, files };
    return files;
  }

  function prepareJpgFiles() {
    if (blobsReady && pageList.length <= JPG_SHARE_MAX_PAGES && !result) jpgFiles();
  }

  function onShareJpgTap() {
    if (sharing || job || !blobsReady || pageList.length > JPG_SHARE_MAX_PAGES) return;
    const files = jpgFiles(); // already prepared; rebuilt synchronously only if the name just changed
    if (!files.length) return;
    let canShare = false;
    try { canShare = !!share.canShareFiles(files); } catch (e) { canShare = false; }
    if (!canShare) { downloadAll(files); return; }
    let pending;
    try {
      pending = share.shareFiles(files, { title: baseFileName() });
    } catch (err) {
      pending = Promise.reject(err);
    }
    freeEngineMemory(); // the share sheet reads every picture into memory
    sharing = true;
    Promise.resolve(pending)
      .catch((err) => {
        console.warn('Export: sharing the pictures failed', err);
        ui.toast("Couldn't open the share sheet. Try again.");
      })
      .finally(() => { sharing = false; });
  }

  /** No share sheet (some desktop browsers): download the pictures one after another. */
  async function downloadAll(files) {
    const myGen = gen;
    ui.toast(files.length === 1 ? 'Saving the picture…' : 'Saving ' + files.length + ' pictures…');
    for (let i = 0; i < files.length; i++) {
      if (myGen !== gen) return;
      try {
        share.download(files[i]);
      } catch (err) {
        ui.toast("Couldn't save the pictures.");
        return;
      }
      if (i < files.length - 1) await delay(700); // browsers block many downloads started at once
    }
  }

  // =============================================================================================
  // Keeping up with changes made elsewhere (e.g. a batch from the camera still being saved)
  // =============================================================================================

  function onDataEvent(data) {
    if (!doc || !data || data.docId !== doc.id) return;
    if (job || result) return; // don't disturb a PDF being made or one that is ready
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(reload, 400);
  }

  async function reload() {
    if (job || result || !doc) return;
    const myGen = ++gen;
    if (estimateRun) estimateRun.stop = true;
    // The pictures are out of date from now on: nothing may start measuring them again.
    blobs = [];
    blobsReady = false;
    const typedName = nameInput ? nameInput.value : null;
    const ok = await loadDoc(doc.id, myGen);
    if (!ok || myGen !== gen || job || result) return;
    estimates = {};
    jpgCache = { key: null, files: [] };
    renderForm(typedName);
    if (pageList.length) loadPictures(myGen);
  }

  function listen(on) {
    if (on === listening) return;
    listening = on;
    const method = on ? app.on : app.off;
    method('doc-changed', onDataEvent);
    method('page-changed', onDataEvent);
    method('docs-changed', onDataEvent);
  }

  // =============================================================================================
  // Screen life cycle
  // =============================================================================================

  function resetState() {
    closeResultToast();
    clearTimeout(reloadTimer);
    clearTimeout(jpgTimer);
    if (estimateRun) estimateRun.stop = true;
    if (job) cancelJob(job, false);
    doc = null;
    pageList = [];
    blobs = [];
    blobsReady = false;
    originalBytes = 0;
    estimates = {};
    result = null;
    sharing = false;
    jpgCache = { key: null, files: [] };
    nameInput = null;
    sizeHintEl = null;
    warningEl = null;
    jpgBtn = null;
    jpgHintEl = null;
    estimateEls = {};
    hintEls = {};
    optionEls = {};
  }

  return {
    async enter(params = {}) {
      const myGen = ++gen;
      resetState();
      renderShell();
      renderLoading();
      listen(true);
      const docId = params.docId;
      if (!docId) { goBack("Couldn't find that document."); return; }
      const ok = await loadDoc(docId, myGen);
      if (!ok || myGen !== gen) return;
      pageSize = validPageSize(app.settings.get('pageSize', DEFAULT_PAGE_SIZE));
      quality = validQuality(app.settings.get('exportQuality', DEFAULT_QUALITY));
      renderForm(null);
      if (pageList.length) loadPictures(myGen);
    },
    leave() {
      gen++; // stops loading, estimates and downloads that are still running
      listen(false);
      resetState();
      // Drop the screen's contents too: they hold the finished PDF and the page files.
      root.textContent = '';
      bodyEl = bottomBar = createBtn = null;
    },
  };
}

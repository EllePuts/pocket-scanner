/* Home screen (screen 'home'): the saved documents.
 *
 * - Top bar: "Pocket Scanner" and the settings gear.
 * - Search field: filters live by document name and by date text ("12 Dec 2026", "december",
 *   "2026-12-12"); every word typed must match.
 * - Document cards, newest first: cover (first page's thumbnail, loaded lazily and unloaded again
 *   when far off-screen; object URLs are revoked when cards are removed or the screen is left),
 *   name, date, "N pages". Tap opens the document; "⋯" opens Rename / Delete (Delete shows an
 *   undo toast "Document deleted"; once that toast has gone unused, the deleted pages are freed).
 * - Floating buttons: big "Scan" (camera, new document) and "Add photos" (photo picker, opened
 *   synchronously in the tap, then the new document opens). With no documents yet, a friendly
 *   empty state shows the same two buttons instead.
 * - Opened in a Safari tab on iPhone (not from the Home Screen): a card at the top says to add the
 *   app to the Home Screen first, with the steps behind "How?". iPhone keeps a Safari tab's storage
 *   separate from the Home Screen app's, and a tab never works offline, so scans made in the tab
 *   would seem to vanish later. Never shown in the Home Screen app or on a computer.
 * - Refreshes on 'doc-changed' (page counts, covers) while it shows and whenever it is entered. The
 *   list itself follows 'docs-changed' (a document added, renamed or deleted) even while another
 *   screen shows, so Home is drawn complete the moment it appears again (see "loading" below).
 *
 * Contract: docs/STAGE1-SPEC.md §9.1.
 */

import { actionSheet, createThumbLoader, dropWhenToastGone, pageCountText, promptRename, startImport, toastFailure, undoAction, undoTarget } from './document-view.js';

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september',
  'october', 'november', 'december'];

export function createView(root, app) {
  const { db, pages, ui } = app.services;
  const { el, icon } = ui;

  // ---------- state ----------
  let docs = [];                 // newest first (db.listDocs)
  let loaded = false;            // the list was read at least once
  let active = false;
  let refreshTimer = 0;
  let refreshing = false;
  let refreshAgain = false;
  let savedScroll = 0;
  const cards = new Map();       // docId -> card (kept between refreshes)
  const searchCache = new Map(); // docId -> { stamp, text }

  // ---------- layout (built once) ----------
  const header = el('header', { class: 'topbar' },
    el('h1', { class: 'topbar-title lib-app-title', text: 'Pocket Scanner' }),
    el('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Settings', on: { click: () => app.navigate('settings') } }, icon('gear')));

  const searchInput = el('input', {
    class: 'input lib-search-input',
    type: 'search',
    placeholder: 'Search documents',
    'aria-label': 'Search documents by name or date',
    autocomplete: 'off',
    autocorrect: 'off',
    autocapitalize: 'off',
    spellcheck: 'false',
    enterkeyhint: 'search',
  });
  searchInput.addEventListener('input', () => renderList());
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      searchInput.blur(); // hides the iPhone keyboard; the list already shows the results
    } else if (e.key === 'Escape') {
      clearSearch();
    }
  });
  const search = el('div', { class: 'lib-search', role: 'search', hidden: true }, icon('search'), searchInput);

  const status = el('div', { class: 'lib-status' }); // loading / error
  const list = el('ul', { class: 'lib-list', 'aria-label': 'Documents' });
  const noResultsText = el('p');
  const noResults = el('div', { class: 'empty lib-no-results', hidden: true },
    noResultsText,
    el('button', { class: 'btn btn-secondary btn-small', type: 'button', on: { click: clearSearch } }, 'Clear search'));
  const empty = el('div', { class: 'empty lib-empty', hidden: true },
    el('h2', { text: 'No documents yet' }),
    el('p', { text: 'Scan a page with your camera, or add photos you already have. Everything stays on this phone.' }),
    el('div', { class: 'lib-empty-actions' },
      el('button', { class: 'btn', type: 'button', on: { click: onScan } }, icon('camera'), 'Scan'),
      el('button', { class: 'btn btn-secondary', type: 'button', on: { click: onImport } }, icon('photos'), 'Add photos')));

  // "Add to Home Screen first" (Safari tab only). The steps are the ones from check.html, which work
  // on the iPhone; they sit behind "How?" so the card stays small above the documents.
  const installSteps = el('ol', { class: 'lib-install-steps', id: 'lib-install-steps', hidden: true },
    el('li', null, 'Tap the ', el('strong', { text: 'Share' }), ' button ',
      el('span', { 'aria-hidden': 'true', text: '(square with an arrow ↑)' }),
      ' in Safari\'s toolbar. On newer iOS it may be inside the ', el('strong', { text: '⋯' }), ' menu.'),
    el('li', null, 'Scroll down and tap ', el('strong', { text: 'Add to Home Screen' }), '.'),
    el('li', null, 'Make sure ', el('strong', { text: 'Open as Web App' }), ' is on, then tap ', el('strong', { text: 'Add' }), '.'),
    el('li', null, 'Open ', el('strong', { text: 'Scanner' }), ' from your Home Screen and scan there.'));
  const installToggleText = el('span', { text: 'How?' });
  const installToggle = el('button', {
    class: 'lib-install-toggle', type: 'button', 'aria-expanded': 'false', 'aria-controls': 'lib-install-steps',
    on: { click: toggleInstallSteps },
  }, installToggleText, icon('chevron-right'));
  const installCard = el('section', { class: 'lib-install', 'aria-labelledby': 'lib-install-title', hidden: true },
    el('h2', { class: 'lib-install-title', id: 'lib-install-title' }, icon('info'),
      el('span', { text: 'Add Pocket Scanner to your Home Screen first' })),
    el('p', { class: 'lib-install-text', text: 'Scans made here in Safari stay in Safari: they don\'t work offline and won\'t appear in the Home Screen app.' }),
    installToggle,
    installSteps);

  const body = el('main', { class: 'screen-body lib-home-body' }, installCard, search, status, list, noResults, empty);

  const fabs = el('div', { class: 'lib-fabs', hidden: true },
    el('button', { class: 'lib-fab-secondary', type: 'button', on: { click: onImport } }, icon('photos'), el('span', { text: 'Add photos' })),
    el('button', { class: 'fab', type: 'button', on: { click: onScan } }, icon('camera'), el('span', { text: 'Scan' })));

  root.textContent = '';
  root.append(header, body, fabs);

  const thumbs = createThumbLoader({
    scroller: body,
    rootMargin: '400px 0px',
    maxConcurrent: 3,
    load: async (doc) => {
      const firstId = doc.pageIds && doc.pageIds[0];
      if (!firstId) return null;
      const page = await db.getPage(firstId);
      return page ? pages.getThumbBlob(page) : null;
    },
  });

  // ---------- actions ----------
  function onScan() {
    app.navigate('camera', { docId: null });
  }

  /** Tap handler: startImport() opens the photo picker synchronously, inside this tap. */
  function onImport() {
    // Open the new document BEFORE the "N pages added" toast is shown (onDone runs first), so the
    // toast sits above the document's bottom bar and its "Sort by date" button survives.
    startImport(app, {
      docId: null,
      onDone: (result) => {
        if (result && result.docId && result.added > 0 && active) app.navigate('document', { docId: result.docId });
      },
    });
  }

  function clearSearch() {
    searchInput.value = '';
    renderList();
  }

  function toggleInstallSteps() {
    const open = installSteps.hidden;
    installSteps.hidden = !open;
    installToggle.setAttribute('aria-expanded', String(open));
    installToggleText.textContent = open ? 'Hide steps' : 'How?';
  }

  /** In a Safari tab on iPhone/iPad, not in the Home Screen app (window.PWA comes from js/pwa.js). */
  function inSafariTab() {
    try {
      return !!(window.PWA && typeof window.PWA.isIOSBrowserTab === 'function' && window.PWA.isIOSBrowserTab());
    } catch (err) {
      return false;
    }
  }

  function openCardMenu(doc) {
    if (!doc) return;
    actionSheet(app, doc.name || 'Document', [
      { icon: 'edit', label: 'Rename', onClick: () => promptRename(app, doc) },
      { icon: 'trash', label: 'Delete', danger: true, onClick: () => deleteDoc(doc) },
    ]);
  }

  async function deleteDoc(doc) {
    try {
      await pages.removeDoc(doc.id);
    } catch (err) {
      console.error('Pocket Scanner: deleting the document failed', err);
      toastFailure(app, err, 'Couldn\'t delete the document. Try again.');
      return;
    }
    // Exactly this deletion (never a change saved meanwhile, e.g. by an import into another document).
    const target = undoTarget(app, doc.id, 'Delete document');
    // Take the card away at once; the 'docs-changed' refresh confirms it.
    docs = docs.filter((d) => d.id !== doc.id);
    if (active) renderList();
    // The focused card is gone: give keyboard/VoiceOver focus a place again (the screen's heading)
    // instead of leaving it on nothing.
    if (active && (!document.activeElement || document.activeElement === document.body || !document.activeElement.isConnected)) {
      const heading = root.querySelector('h1');
      if (heading) {
        heading.setAttribute('tabindex', '-1');
        try { heading.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
      }
    }
    // Home has no Undo button, so this toast is the only way back: keep it up a little longer.
    // Once this toast has gone unused, the deleted pages are freed (dropWhenToastGone).
    ui.toast('Document deleted', {
      actionLabel: 'Undo', onAction: undoAction(app, target), duration: 10000, onClose: dropWhenToastGone(app, target),
    });
  }

  // ---------- search ----------
  function normalize(text) {
    return String(text || '')
      .toLowerCase()
      .normalize('NFD').replace(/[̀-ͯ]/g, '') // "café" matches "cafe"
      .replace(/[\s,·]+/g, ' ')
      .trim();
  }

  /** Name + date texts of a document, lower-case, cached until the document changes. */
  function searchText(doc) {
    const stamp = doc.name + '|' + doc.updatedAt + '|' + doc.createdAt;
    const hit = searchCache.get(doc.id);
    if (hit && hit.stamp === stamp) return hit.text;
    const parts = [doc.name];
    for (const ts of new Set([doc.updatedAt, doc.createdAt])) {
      if (!ts) continue;
      parts.push(ui.formatDate(ts)); // what the card shows, e.g. "12 Dec 2026, 14:30"
      const d = new Date(ts);
      if (!Number.isNaN(d.getTime())) {
        parts.push(MONTHS[d.getMonth()]);
        parts.push(d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()));
      }
    }
    const text = normalize(parts.join(' '));
    searchCache.set(doc.id, { stamp, text });
    return text;
  }

  // ---------- the list ----------
  /** Show the documents that match the search, reusing cards by document id. */
  function renderList() {
    const raw = searchInput.value.trim();
    const terms = normalize(raw).split(' ').filter(Boolean);
    const shown = terms.length
      ? docs.filter((doc) => {
        const text = searchText(doc);
        return terms.every((term) => text.includes(term));
      })
      : docs;

    const keep = new Set(shown.map((d) => d.id));
    for (const [id, card] of cards) if (!keep.has(id)) removeCard(id, card);
    shown.forEach((doc, i) => {
      let card = cards.get(doc.id);
      if (!card) {
        card = createCard(doc.id);
        cards.set(doc.id, card);
      }
      updateCard(card, doc);
      const at = list.children[i];
      if (at !== card.el) list.insertBefore(card.el, at || null);
    });

    const none = loaded && docs.length === 0;
    empty.hidden = !none;
    list.hidden = none;
    search.hidden = !loaded || none;
    fabs.hidden = !loaded || none; // the empty state has its own big buttons
    noResults.hidden = !loaded || none || shown.length > 0;
    if (!noResults.hidden) noResultsText.textContent = 'No documents match “' + raw + '”.';
  }

  function createCard(docId) {
    const img = el('img', { class: 'lib-cover-img', alt: '', draggable: 'false', decoding: 'async', hidden: true });
    const cover = el('span', { class: 'lib-cover' }, img, icon('file'));
    const name = el('span', { class: 'lib-card-name' });
    const meta = el('span', { class: 'lib-card-meta' });
    const open = el('button', {
      class: 'lib-card-open', type: 'button', on: { click: () => app.navigate('document', { docId }) },
    }, cover, el('span', { class: 'lib-card-text' }, name, meta));
    const card = { el: null, img, cover, name, meta, open, more: null, doc: null, stamp: null, version: null };
    card.more = el('button', {
      class: 'icon-btn lib-card-more', type: 'button', 'aria-label': 'Options', on: { click: () => openCardMenu(card.doc) },
    }, icon('more'));
    card.el = el('li', { class: 'lib-card' }, open, card.more);
    return card;
  }

  function updateCard(card, doc) {
    card.doc = doc;
    const ids = doc.pageIds || [];
    const firstId = ids.length ? ids[0] : '';
    const stamp = [doc.name, doc.updatedAt, doc.createdAt, ids.length, firstId].join('|');
    if (card.stamp === stamp && card.version !== null) return; // nothing changed (most keystrokes)
    card.stamp = stamp;

    const name = doc.name || 'Untitled';
    const ts = doc.updatedAt || doc.createdAt;
    const metaText = (ts ? ui.formatDate(ts) + ' · ' : '') + pageCountText(ids.length);
    card.name.textContent = name;
    card.meta.textContent = metaText;
    card.open.setAttribute('aria-label', name + ', ' + metaText);
    card.more.setAttribute('aria-label', 'Options for ' + name);

    const version = firstId + '|' + (doc.updatedAt || '');
    if (card.version === version) return;
    card.version = version;
    if (firstId) {
      card.cover.classList.remove('lib-cover-empty');
      thumbs.watch(card.cover, card.img, doc, version);
    } else {
      thumbs.unwatch(card.cover);
      card.cover.classList.add('lib-cover-empty');
    }
  }

  function removeCard(id, card) {
    thumbs.unwatch(card.cover); // revokes its object URL
    card.el.remove();
    cards.delete(id);
  }

  // ---------- loading ----------
  // The list of documents is also kept up to date while another screen is showing ('docs-changed':
  // a document was added, renamed or deleted; only the small document records are read, nothing is
  // drawn). So Home is right the moment it appears again: after the very first import, Back shows
  // the new card and the floating buttons at once, instead of the empty state for a moment and the
  // buttons only after the list was read, too late for a toast carried over to Home ("1 page
  // added.") to be lifted above them (it covered "Add photos").
  const onDocsEvent = () => scheduleRefresh();
  app.on('docs-changed', onDocsEvent);

  function scheduleRefresh(delay = 150) {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = 0;
      refresh();
    }, delay);
  }

  async function refresh() {
    if (refreshing) {
      refreshAgain = true;
      return;
    }
    refreshing = true;
    try {
      const result = await db.listDocs();
      docs = Array.isArray(result) ? result : [];
      loaded = true;
      const ids = new Set(docs.map((d) => d.id));
      for (const id of searchCache.keys()) if (!ids.has(id)) searchCache.delete(id);
      if (active) {
        status.hidden = true;
        status.textContent = '';
        renderList();
      }
    } catch (err) {
      console.error('Pocket Scanner: loading the documents failed', err);
      if (!active) return; // Home reads the list again when it is shown
      if (loaded) ui.toast('Couldn\'t refresh the list. Try again.');
      else showError();
    } finally {
      refreshing = false;
      if (refreshAgain) {
        refreshAgain = false;
        scheduleRefresh(0);
      }
    }
  }

  function showLoading() {
    status.replaceChildren(el('div', { class: 'lib-loading', role: 'status', 'aria-label': 'Loading' }, el('div', { class: 'spinner' })));
    status.hidden = false;
  }

  function showError() {
    status.replaceChildren(el('div', { class: 'empty lib-empty' },
      el('h2', { text: 'Couldn\'t load your documents' }),
      el('p', { text: 'Something went wrong while reading them. Try again. If it keeps happening, close the app fully and open it again.' }),
      el('div', { class: 'lib-empty-actions' },
        el('button', { class: 'btn', type: 'button', on: { click: () => { showLoading(); refresh(); } } }, 'Try again'))));
    status.hidden = false;
    fabs.hidden = false; // scanning may still work
  }

  // ---------- screen life cycle ----------
  return {
    enter(params, info) {
      active = true;
      installCard.hidden = !inSafariTab();
      app.on('doc-changed', onDocsEvent); // page counts and covers: only while Home shows
      if (loaded) {
        // The list is known (and kept up to date while away): draw it now, so the cards and the
        // floating buttons are there from the first moment. The covers are re-attached (leave()
        // freed them) and the scroll position is kept when coming back; refresh() then applies
        // whatever else changed meanwhile (e.g. page counts).
        status.hidden = true;
        status.textContent = '';
        renderList();
        if (cards.size) body.scrollTop = info && info.returning ? savedScroll : 0;
      } else {
        showLoading();
      }
      refresh();
    },

    leave() {
      active = false;
      savedScroll = body.scrollTop;
      // A refresh already on its way still runs: it only updates the list, Home draws it on return.
      app.off('doc-changed', onDocsEvent);
      if (document.activeElement === searchInput) searchInput.blur();
      // Free every cover picture (object URLs revoked); renderList() re-attaches them on return.
      thumbs.clear();
      for (const card of cards.values()) card.version = null;
    },
  };
}

function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}

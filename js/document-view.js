/* Document screen (screen 'document'): the pages of one document in a grid.
 *
 * - Top bar: back, document name (tap to rename), Undo (newest change OF THIS DOCUMENT, label in its
 *   aria-label; changes made in other documents are never undone from here), ⋯ (Rename, Sort pages,
 *   Export PDF, Delete document). Sort pages: by date taken, by file name, or reverse order, with an
 *   Undo toast. After adding photos that came out of date order, the "N pages added" toast offers
 *   "Sort by date", which sorts only the photos just added.
 * - A grid of page tiles with page-number badges, built for big documents (300+ pages):
 *     · tiles are created in chunks, one batch per animation frame, so opening never freezes;
 *     · tiles are kept by page id between refreshes, so a reorder, delete or undo moves the existing
 *       elements instead of rebuilding them (the scroll position stays put);
 *     · thumbnails load lazily (IntersectionObserver) and are unloaded again, object URL revoked,
 *       when they are far off-screen, when tiles are removed and when the screen is left, so decoded
 *       images never pile up in the iPhone's memory.
 * - Reorder: press and hold a page (350 ms), then drag it. Moving more than 8 px before that cancels,
 *   so normal scrolling keeps working. iPhone: touch events (touchmove is non-passive, and
 *   preventDefault() is called only once a drag has started). Desktop: pointer events for the mouse.
 *   A placeholder shows where the page will land; the list scrolls by itself near the top/bottom edge.
 * - Bottom bar: Scan (camera), Add photos (photo library), Export PDF. The same words as on Home.
 *
 * This file also exports small helpers shared with home-view.js, page-view.js and other screens:
 * createThumbLoader, startImport, isImporting, showImportResult, sortDocPages, undoLatest,
 * undoTarget, undoAction, dropWhenToastGone, reportChange, promptRename, actionSheet, pageCountText,
 * failureText, toastFailure.
 *
 * Contract: docs/STAGE1-SPEC.md §9.2.
 */

// ===================================================================================================
// Shared helpers (also used by home-view.js, page-view.js and camera-view.js)
// ===================================================================================================

/** "No pages" / "1 page" / "12 pages". */
export function pageCountText(n) {
  if (!n) return 'No pages';
  return n === 1 ? '1 page' : n + ' pages';
}

/** "1 photo" / "3 photos". */
function photoCountText(n) {
  return n === 1 ? '1 photo' : n + ' photos';
}

/**
 * What to tell the person when a change could not be saved: when the iPhone is out of space, the
 * plain "free up space" text (every further save would fail too, so "Try again" would only send
 * them in circles); otherwise `fallback`.
 */
export function failureText(app, err, fallback) {
  const { db } = app.services;
  try {
    if (db && typeof db.isStorageFull === 'function' && db.isStorageFull(err) &&
        typeof db.STORAGE_FULL_MESSAGE === 'string' && db.STORAGE_FULL_MESSAGE) {
      return db.STORAGE_FULL_MESSAGE;
    }
  } catch (e) { /* use the fallback */ }
  return fallback;
}

/** Toast for a failed change (see failureText). The longer "out of space" text stays up longer. */
export function toastFailure(app, err, fallback) {
  const text = failureText(app, err, fallback);
  app.services.ui.toast(text, { duration: text === fallback ? 4000 : 8000 });
}

/**
 * What an Undo button on a toast should undo: the newest change of document `docId`, if it is the
 * change `label` (e.g. 'Delete page'). Call it right after the change was saved, when the toast is
 * made. Returns { docId, seq, label } for undoLatest(), or null when there is nothing to undo.
 */
export function undoTarget(app, docId, label) {
  const entry = app.services.undo.peek(docId);
  return entry && (!label || entry.label === label) ? { docId, seq: entry.seq, label: entry.label } : null;
}

/**
 * Undo a change and say so when that is no longer possible. `target`:
 *   { docId, seq } from undoTarget() – exactly that change, and only while it is still the newest
 *                                      change of its document (a toast's Undo button);
 *   { docId }                         – the newest change of that document (a document's Undo button);
 *   null                              – nothing to undo (a toast made when there was no step).
 * Another document's changes are never touched. The check happens inside the save queue, so a change
 * saved in between can't be undone by mistake. Resolves with the label that was undone, or null.
 * Never throws.
 */
export async function undoLatest(app, target) {
  const { undo, ui } = app.services;
  if (!target || typeof target !== 'object' || target.docId == null) {
    refuseUndo(ui);
    return null;
  }
  try {
    const done = await undo.undo({ docId: target.docId, expectSeq: target.seq == null ? null : target.seq });
    if (!done) refuseUndo(ui);
    return done;
  } catch (err) {
    console.error('Pocket Scanner: undo failed', err);
    toastFailure(app, err, 'Couldn\'t undo that. Try again.');
    return null;
  }
}

// "That can't be undone any more." must stay up long enough to be read. It typically comes when an
// older toast's Undo is tapped while a newer change is still saving (e.g. a second Rotate), and the
// toast of that newer change would otherwise replace it a few milliseconds later: see reportChange().
const REFUSAL_READ_MS = 2000;
let refusedAt = -Infinity;  // performance.now() when an undo was last refused
let pendingReport = null;   // { timer, cancel } a report waiting until the refusal has been read

function refuseUndo(ui) {
  refusedAt = performance.now();
  ui.toast('That can\'t be undone any more.');
}

/**
 * Show the toast that reports a finished change (e.g. "Page turned · Undo"); `startedAt` is
 * performance.now() from when the person started that change. If "That can't be undone any more."
 * appeared after that (they tapped an older toast's Undo while this change was saving), this toast
 * waits until the refusal has been up for REFUSAL_READ_MS, so it can be read. A waiting toast is
 * dropped when the screen changes or a newer report comes, and, when `target` (the undoTarget() of
 * its Undo button) is given, when that change is no longer the newest one of its document (undone
 * or followed by another change meanwhile: its Undo could only refuse). A change started after the
 * refusal answers a newer tap, so its toast shows at once.
 */
export function reportChange(app, startedAt, message, options, target = null) {
  const { ui } = app.services;
  if (pendingReport) pendingReport.cancel();
  const wait = refusedAt > startedAt ? refusedAt + REFUSAL_READ_MS - performance.now() : 0;
  if (!(wait > 0)) {
    ui.toast(message, options);
    return;
  }
  const report = {
    timer: 0,
    cancel() {
      clearTimeout(report.timer);
      if (pendingReport === report) pendingReport = null;
      window.removeEventListener('pocketscanner:screen', report.cancel);
    },
  };
  report.timer = setTimeout(() => {
    report.cancel();
    if (target) {
      const now = undoTarget(app, target.docId);
      if (!now || now.seq !== target.seq) return;
    }
    ui.toast(message, options);
  }, wait);
  pendingReport = report;
  // js/app.js sends this on every screen switch: the report belongs to the screen it was made on.
  window.addEventListener('pocketscanner:screen', report.cancel);
}

/**
 * onAction for a toast's Undo button: undoLatest(app, target), at most once. js/ui.js already runs a
 * toast's action only once (and ignores taps on a brand-new toast); this is belt-and-braces, so even
 * a second call can never undo again and report "That can't be undone any more." right after the
 * undo worked.
 */
export function undoAction(app, target) {
  let used = false;
  return () => {
    if (used) return null;
    used = true;
    return undoLatest(app, target);
  };
}

/**
 * Ask for a new document name and save it. Resolves with the new name, or null when nothing changed.
 * `doc` needs { id, name }. Never throws.
 */
export async function promptRename(app, doc) {
  const { ui, pages } = app.services;
  let value;
  try {
    value = await ui.prompt({
      title: 'Rename document',
      value: doc.name || '',
      placeholder: 'Document name',
      confirmLabel: 'Save',
      maxLength: 120,
    });
  } catch (err) {
    console.error(err);
    return null;
  }
  if (value == null) return null;
  // Control characters (pasted text) would end up in file names later; collapse all whitespace.
  const name = String(value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!name) {
    ui.toast('The name can\'t be empty.');
    return null;
  }
  if (name === doc.name) return null;
  try {
    await pages.renameDoc(doc.id, name);
    return name;
  } catch (err) {
    console.error(err);
    toastFailure(app, err, 'Couldn\'t rename the document. Try again.');
    return null;
  }
}

/** Ignore taps for a moment (app.js's ghost-tap guard), e.g. right after a sheet or dialog closed. */
function guardTaps(app) {
  if (typeof app.guardTaps === 'function') app.guardTaps();
}

/**
 * Bottom sheet with a column of big buttons. actions: [{ icon, label, onClick, danger?, disabled? }]
 * (falsy entries are skipped). The sheet closes before the action runs; the action still runs inside
 * the tap, so it may open the share sheet or the photo picker.
 */
export function actionSheet(app, title, actions) {
  const { ui } = app.services;
  const { el, icon } = ui;
  let handle = null;
  const list = el('div', { class: 'lib-sheet-actions' });
  for (const action of actions) {
    if (!action) continue;
    list.appendChild(el('button', {
      type: 'button',
      class: 'lib-sheet-btn' + (action.danger ? ' lib-danger' : ''),
      disabled: !!action.disabled,
      on: {
        click: () => {
          if (handle) handle.close();
          // The second tap of a quick double tap must not land on whatever is under the sheet (Home:
          // the photo picker button; page: Retake). js/ui.js already keeps a closing sheet swallowing
          // taps for a moment; guardTaps() is belt-and-braces. Only taps are held back: the action
          // below still runs inside this tap (so it may open the photo picker or the share sheet).
          guardTaps(app);
          action.onClick();
        },
      },
    }, icon(action.icon), el('span', { text: action.label })));
  }
  handle = ui.sheet({ title, content: list });
  return handle;
}

/** The photo import in progress, app-wide: { phase: 'picking' | 'importing', startedAt, finish() }. */
let currentImport = null;
const PICKER_TAKEOVER_MS = 30000;

/** True while photos are being imported (the progress dialog is up). */
export function isImporting() {
  return !!currentImport && currentImport.phase === 'importing';
}

/**
 * Import photos from the photo library into document `docId` (or into a new document when null).
 *
 * MUST be called synchronously inside a tap handler: iPhone opens the photo picker only during a
 * tap, and the screen wake lock is requested in the same tap. Then, with the chosen photos:
 * a cancellable progress dialog + wake lock while importer.importFiles() works through them, and a
 * toast with the outcome. Resolves with importer's result { docId, added, failed, addedPageIds, … }
 * (also after Cancel, when the importer returns what it finished), or null when nothing was imported.
 * onDone(result), if given, runs after the progress has closed and BEFORE the toast is shown: Home
 * opens the new document there, so the toast (and its "Sort by date" button) belongs to the
 * document screen.
 *
 * One import at a time. Taps while photos are being picked or imported are ignored: a double tap,
 * or an impatient tap while iPhone is still handing over a big selection, must not lose the photos
 * of the first tap. Only when a picker has stayed silent for PICKER_TAKEOVER_MS (iPhone's cancel
 * detection is not perfect, and our button can't be tapped while the picker is really open) does a
 * new tap take over, so imports can never stay blocked.
 */
export function startImport(app, { docId = null, onDone = null } = {}) {
  const { importer, ui } = app.services;
  if (currentImport) {
    const age = Date.now() - currentImport.startedAt;
    if (currentImport.phase === 'importing' || age < PICKER_TAKEOVER_MS) {
      if (currentImport.phase === 'picking' && age > 1000) ui.toast('Getting your photos ready…', { duration: 2500 });
      return Promise.resolve(null);
    }
  }
  let picked;
  try {
    picked = Promise.resolve(importer.pickImages()); // first thing: the tap is still "fresh"
  } catch (err) {
    console.error(err);
    ui.toast('Couldn\'t open your photos. Try again.');
    return Promise.resolve(null);
  }
  if (currentImport) currentImport.finish(); // a picker that never answered: give up on it

  // The flow owns the wake lock: finish() releases it, even if keepAwake() resolves only later.
  const flow = { phase: 'picking', startedAt: Date.now(), finished: false, release: null, finish: null };
  flow.finish = () => {
    if (flow.finished) return;
    flow.finished = true;
    if (flow.release) safeCall(flow.release);
    flow.release = null;
    if (currentImport === flow) currentImport = null;
  };
  let awake;
  try {
    awake = Promise.resolve(ui.keepAwake()); // also inside the tap; never throws by contract
  } catch (err) {
    awake = Promise.resolve(null);
  }
  awake.then((fn) => {
    if (typeof fn !== 'function') return;
    if (flow.finished) safeCall(fn);
    else flow.release = fn;
  }, () => {});
  currentImport = flow;
  return runImport(app, picked, flow, docId, onDone).finally(flow.finish);
}

async function runImport(app, picked, flow, docId, onDone) {
  const { importer, ui } = app.services;
  let progress = null;
  try {
    let files;
    try {
      files = (await picked) || [];
    } catch (err) {
      if (flow.finished) return null;
      console.error(err);
      ui.toast('Couldn\'t open your photos. Try again.');
      return null;
    }
    if (flow.finished) return null; // a newer tap took over
    if (!files.length) return null; // the person closed the picker
    flow.phase = 'importing';

    const total = files.length;
    const controller = new AbortController();
    progress = ui.progress({
      title: total === 1 ? 'Adding 1 photo' : 'Adding ' + total + ' photos',
      cancellable: true,
      onCancel: () => {
        controller.abort();
        safeCall(() => progress && progress.update('Stopping after this photo…'));
      },
    });
    safeCall(() => progress.update(total === 1 ? 'Working on it…' : 'Photo 1 of ' + total, 0));

    let result;
    try {
      result = await importer.importFiles(files, {
        docId,
        signal: controller.signal,
        onProgress: (done, count) => {
          if (controller.signal.aborted) return;
          const n = count || total;
          const text = done >= n ? 'Finishing…' : 'Photo ' + (done + 1) + ' of ' + n;
          safeCall(() => progress.update(text, n ? done / n : 0));
        },
      });
    } catch (err) {
      if (controller.signal.aborted || (err && err.name === 'AbortError')) {
        ui.toast('Stopped adding photos.');
      } else {
        console.error(err);
        toastFailure(app, err, 'Couldn\'t add the photos. Try again, maybe with fewer at a time.');
      }
      return null;
    }
    if (!result) return null;
    // Close the progress first, then let the caller switch screens (Home opens the new document),
    // then report: the screen switch gets focus (no dialog in the way) and the result toast belongs
    // to the screen the person ends up on (a toast with a button is closed by a screen switch).
    if (progress) {
      safeCall(() => progress.close());
      progress = null;
    }
    if (typeof onDone === 'function') safeCall(() => onDone(result));
    reportImport(app, result, controller.signal.aborted);
    return result;
  } finally {
    if (progress) safeCall(() => progress.close());
    // startImport() calls flow.finish() next: it releases the wake lock and frees the slot.
  }
}

function reportImport(app, result, aborted) {
  const { ui } = app.services;
  const added = result.added || 0;
  const failed = Array.isArray(result.failed) ? result.failed.length : 0;
  const total = added + failed; // when the importer gave up early, the photos not tried count as failed
  const addedText = (added === 1 ? '1 page' : added + ' pages') + ' added.';
  const were = added === 1 ? 'was' : 'were';
  let message;
  let duration = failed ? 6000 : 4000;
  if (result.storageFull) {
    // Checked first: on a full iPhone every further photo fails too, so the photos are fine and
    // "try different photos" would be wrong advice.
    message = added
      ? 'Your iPhone is out of space, so only ' + added + ' of ' + photoCountText(total) + ' ' + were +
        ' added. Free up some space (or delete old scans), then add the rest.'
      : 'Your iPhone is out of space, so ' + (total === 1 ? 'the photo' : 'the photos') +
        ' couldn\'t be added. Free up some space (or delete old scans), then try again.';
    duration = 10000;
  } else if (aborted) {
    message = added ? 'Stopped. ' + addedText : 'Stopped. No photos were added.';
  } else if (result.stoppedEarly) {
    // Saving failed for several photos in a row (they could be read), so the rest weren't tried.
    message = added
      ? 'Something went wrong while saving, so only ' + added + ' of ' + photoCountText(total) + ' ' + were +
        ' added. Try adding the rest again.'
      : 'Something went wrong while saving the photos. Try again, maybe with fewer at a time.';
    duration = 8000;
  } else if (failed && !added) {
    message = failed === 1
      ? 'That photo couldn\'t be read. Try a different one.'
      : 'None of the photos could be read. Try different photos.';
  } else if (failed) {
    message = addedText + ' ' + photoCountText(failed) + ' couldn\'t be read.';
  } else {
    message = addedText;
  }
  // The photos came in a different order than they were taken (common with a computer's file
  // picker): offer to put them in date order right here. Only the photos just added are sorted,
  // in the places they took; pages that were already in the document stay where they are.
  if (result.notInDateOrder && added > 1 && result.docId != null && !result.storageFull) {
    const pageIds = Array.isArray(result.addedPageIds) && result.addedPageIds.length ? result.addedPageIds : null;
    ui.toast(message + ' They aren\'t in the order they were taken.', {
      actionLabel: 'Sort by date',
      onAction: onceOnly(() => sortDocPages(app, result.docId, 'date', pageIds ? { pageIds } : {})),
      duration: 10000,
    });
    return;
  }
  ui.toast(message, { duration });
}

/**
 * The "N pages added" toast (with the "Sort by date" offer when the photos came out of order), for
 * imports that don't go through startImport(), e.g. the camera's "Add photos". Call it AFTER
 * switching to the screen the person ends up on (a toast with a button is closed by a screen
 * switch). result: importer.importFiles()'s result.
 */
export function showImportResult(app, result, { aborted = false } = {}) {
  if (result) reportImport(app, result, aborted);
}

/**
 * onClose for a "Document deleted · Undo" toast. Nothing else can undo a deleted document (Home has
 * no Undo button and the document's own screen is gone), so once the toast has gone unused the undo
 * step is dropped: the clean-up can then really free the document's pages ("delete old scans" frees
 * space at once, not only after the app restarts).
 */
export function dropWhenToastGone(app, target) {
  return (reason) => {
    if (reason === 'action' || !target) return;
    const { undo } = app.services;
    // All of the deleted document's steps are unreachable now (its screen is gone), so drop every one:
    // older Rotate / Edit page / Delete page steps would otherwise keep their pages stored.
    if (typeof undo.dropDoc === 'function') undo.dropDoc(target.docId);
    else if (typeof undo.drop === 'function') undo.drop(target.seq);
  };
}

/** A toast action that runs at most once. js/ui.js already runs a toast's action once; belt-and-braces. */
function onceOnly(fn) {
  let used = false;
  return () => {
    if (used) return null;
    used = true;
    return fn();
  };
}

/**
 * Put the pages of a document in order ('date' | 'name' | 'reverse', see pages.sortPages) and say what
 * happened, with Undo. Shared by the document menu and the "Sort by date" button after an import;
 * that one passes options.pageIds (the photos just added), so only those pages are sorted, within
 * the places they took ("New pages sorted by date taken."). Never throws.
 */
export async function sortDocPages(app, docId, by, options = {}) {
  const { pages, ui } = app.services;
  const some = !!(options && Array.isArray(options.pageIds)); // only the photos just added
  let r;
  try {
    r = await pages.sortPages(docId, by, options);
  } catch (err) {
    console.error('Pocket Scanner: sorting the pages failed', err);
    toastFailure(app, err, 'Couldn\'t sort the pages. Try again.');
    return null;
  }
  const count = r.doc && Array.isArray(r.doc.pageIds) ? r.doc.pageIds.length : 0;
  if (!r.changed) {
    let text = 'The pages are already in that order.';
    if (by === 'name' && r.sameNames) {
      text = 'These photos all have the same file name, so they can\'t be sorted by name. Try “By date taken”.';
    } else if (by === 'name' && count && r.missing >= count) {
      text = 'These pages have no file names (they were scanned with the camera). Try “By date taken”.';
    }
    ui.toast(text, { duration: 5000 });
    return r;
  }
  const target = undoTarget(app, docId, by === 'reverse' ? 'Reverse pages' : 'Sort pages');
  let text = by === 'date' ? (some ? 'New pages sorted by date taken.' : 'Pages sorted by date taken.')
    : by === 'name' ? 'Pages sorted by file name.' : 'Page order reversed.';
  if (by === 'name' && r.missing) {
    text += ' ' + (r.missing === 1 ? '1 page without a file name is' : r.missing + ' pages without a file name are') + ' at the end.';
  }
  ui.toast(text, { actionLabel: 'Undo', onAction: undoAction(app, target), duration: 6000 });
  return r;
}

function safeCall(fn) {
  try {
    fn();
  } catch (err) {
    console.warn(err);
  }
}

/**
 * Lazy thumbnail loader for long lists.
 *
 * watch(target, img, source, version): when `target` comes near the visible part of `scroller`,
 * load(source) -> Blob | null is called and the Blob is shown in `img` through an object URL.
 * When the target moves far away again, the picture is unloaded and its URL revoked, so decoded
 * images never pile up. watch() again with a different `version` reloads (e.g. after a rotate).
 * unwatch(target) and clear() release everything (clear() leaves the loader ready for reuse).
 * At most `maxConcurrent` loads run at once; targets that scroll away before their turn are skipped.
 * The target gets the class lib-thumb-loaded while its picture shows, lib-thumb-missing if loading
 * failed or there is no picture.
 */
export function createThumbLoader({ scroller, load, rootMargin = '800px 0px', maxConcurrent = 4 }) {
  const records = new Map(); // target element -> record
  const queue = [];
  let running = 0;
  const observer = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver(onIntersect, { root: scroller, rootMargin })
    : null;

  function onIntersect(entries) {
    for (const entry of entries) {
      const rec = records.get(entry.target);
      if (!rec) continue;
      rec.near = entry.isIntersecting;
      if (rec.near) request(rec);
      else unload(rec);
    }
    pump();
  }

  function request(rec) {
    if (rec.state !== 'idle') return;
    rec.state = 'queued';
    queue.push(rec);
  }

  function pump() {
    while (running < maxConcurrent && queue.length) {
      const rec = queue.shift();
      if (rec.state !== 'queued') continue;
      if (!rec.near || records.get(rec.target) !== rec) {
        rec.state = 'idle';
        continue;
      }
      start(rec);
    }
  }

  async function start(rec) {
    rec.state = 'loading';
    const ticket = ++rec.ticket;
    running++;
    let blob = null;
    let failed = false;
    try {
      blob = await load(rec.source);
    } catch (err) {
      failed = true;
      console.warn('Pocket Scanner: thumbnail failed to load', err);
    }
    running--;
    // Ignore the result if the record was unwatched, unloaded or given a new version meanwhile.
    if (ticket === rec.ticket && records.get(rec.target) === rec) {
      if (failed || !blob) {
        rec.state = 'failed';
        rec.target.classList.add('lib-thumb-missing');
      } else {
        show(rec, blob);
      }
    }
    pump();
  }

  function show(rec, blob) {
    rec.url = URL.createObjectURL(blob);
    rec.state = 'loaded';
    rec.img.src = rec.url;
    rec.img.hidden = false;
    rec.target.classList.add('lib-thumb-loaded');
    rec.target.classList.remove('lib-thumb-missing');
  }

  function unload(rec) {
    rec.ticket++; // a load still running for this record is now stale
    if (rec.url) {
      rec.img.removeAttribute('src');
      rec.img.hidden = true;
      URL.revokeObjectURL(rec.url);
      rec.url = null;
    }
    rec.target.classList.remove('lib-thumb-loaded');
    rec.state = 'idle'; // also retries a failed one next time it comes near
  }

  function watch(target, img, source, version) {
    let rec = records.get(target);
    if (rec) {
      rec.source = source;
      if (rec.version === version) return;
      unload(rec);
      rec.version = version;
      rec.target.classList.remove('lib-thumb-missing');
      if (rec.near) {
        request(rec);
        pump();
      }
      return;
    }
    rec = { target, img, source, version, state: 'idle', url: null, near: !observer, ticket: 0 };
    records.set(target, rec);
    if (observer) {
      observer.observe(target); // the observer reports the current state right away
    } else {
      request(rec);
      pump();
    }
  }

  function unwatch(target) {
    const rec = records.get(target);
    if (!rec) return;
    unload(rec);
    records.delete(target);
    if (observer) observer.unobserve(target);
  }

  function clear() {
    for (const rec of records.values()) unload(rec);
    records.clear();
    queue.length = 0;
    if (observer) observer.disconnect();
  }

  return { watch, unwatch, clear };
}

// ===================================================================================================
// Reorder by long-press + drag
// ===================================================================================================

const LONG_PRESS_MS = 350;   // hold this long to lift a page
const MOVE_SLOP = 8;         // px the finger may wander before the hold counts as a scroll instead
const EDGE_ZONE = 72;        // px from the top/bottom edge of the list where auto-scroll starts
const MAX_SCROLL_STEP = 22;  // px per frame at the very edge
const CLICK_GUARD_MS = 450;  // ignore the click that some browsers send after a drop

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * Long-press-and-drag reordering for a CSS grid of equally sized `.lib-tile` elements.
 *
 * The lifted tile stays in the grid as the placeholder (class lib-tile-source) and is moved between
 * the other tiles as the finger moves; a clone (lib-drag-ghost) follows the finger in `layer`
 * (outside the scrolling element, position: fixed). The target slot is computed from the grid
 * geometry, so no hit-testing is needed and layout work is limited to one pass per frame.
 *
 * Callbacks: canStart() -> boolean, beforeLift(), onDrop(tile, fromIndex, toIndex) (only when the
 * position changed), onEnd() after every drag (dropped or cancelled).
 */
function createReorder({ grid, scroller, layer, canStart, beforeLift, onDrop, onEnd }) {
  let pending = null; // waiting for the long-press: { tile, x, y, kind, id, timer }
  let drag = null;    // dragging: see lift()
  let clickGuardUntil = 0;

  const tilesOf = () => Array.from(grid.children);

  function begin(tile, x, y, kind, id) {
    cancelPending();
    pending = { tile, x, y, kind, id, timer: setTimeout(lift, LONG_PRESS_MS) };
  }

  function cancelPending() {
    if (!pending) return;
    clearTimeout(pending.timer);
    pending = null;
  }

  const movedTooFar = (x, y) => Math.hypot(x - pending.x, y - pending.y) > MOVE_SLOP;

  function lift() {
    const p = pending;
    pending = null;
    if (!p || !p.tile.isConnected || !canStart()) return;
    if (beforeLift) beforeLift();
    const tiles = tilesOf();
    const from = tiles.indexOf(p.tile);
    if (from < 0) return;

    // Grid geometry (all tiles are the same size): columns, and the distance between slots.
    const rect = p.tile.getBoundingClientRect();
    const style = getComputedStyle(grid);
    const colGap = parseFloat(style.columnGap) || 0;
    const rowGap = parseFloat(style.rowGap) || 0;
    const firstTop = tiles[0].getBoundingClientRect().top;
    let cols = 1;
    while (cols < tiles.length && Math.abs(tiles[cols].getBoundingClientRect().top - firstTop) < 2) cols++;

    const ghost = p.tile.cloneNode(true);
    ghost.classList.add('lib-drag-ghost');
    ghost.setAttribute('aria-hidden', 'true');
    ghost.tabIndex = -1;
    ghost.style.left = rect.left + 'px';
    ghost.style.top = rect.top + 'px';
    ghost.style.width = rect.width + 'px';
    ghost.style.height = rect.height + 'px';
    layer.appendChild(ghost);
    p.tile.classList.add('lib-tile-source');
    grid.classList.add('lib-dragging');

    drag = {
      tile: p.tile, ghost, from, index: from, kind: p.kind, id: p.id,
      x: p.x, y: p.y, offX: p.x - rect.left, offY: p.y - rect.top,
      baseX: rect.left, baseY: rect.top, w: rect.width, h: rect.height,
      cols, colGap, rowGap, pitchX: rect.width + colGap, pitchY: rect.height + rowGap,
      dirty: false, raf: 0,
    };
    placeGhost();
    drag.raf = requestAnimationFrame(frame);
  }

  function placeGhost() {
    const dx = drag.x - drag.offX - drag.baseX;
    const dy = drag.y - drag.offY - drag.baseY;
    drag.ghost.style.transform = 'translate3d(' + dx + 'px,' + dy + 'px,0) scale(1.05)';
  }

  /** Called from input events: cheap (moves the ghost only); the slot is worked out once per frame. */
  function setPoint(x, y) {
    drag.x = x;
    drag.y = y;
    drag.dirty = true;
    placeGhost();
  }

  /** Which slot is under the centre of the ghost? Moves the placeholder there. */
  function updateTarget() {
    drag.dirty = false;
    const tiles = tilesOf();
    if (!tiles.length) return;
    const first = tiles[0].getBoundingClientRect(); // live: follows scrolling
    const cx = drag.x - drag.offX + drag.w / 2;
    const cy = drag.y - drag.offY + drag.h / 2;
    const col = clamp(Math.floor((cx - first.left + drag.colGap / 2) / drag.pitchX), 0, drag.cols - 1);
    const row = Math.max(0, Math.floor((cy - first.top + drag.rowGap / 2) / drag.pitchY));
    const index = clamp(row * drag.cols + col, 0, tiles.length - 1);
    if (index !== drag.index) moveSourceTo(index, tiles);
  }

  function moveSourceTo(index, tiles = tilesOf()) {
    const others = tiles.filter((t) => t !== drag.tile);
    grid.insertBefore(drag.tile, others[index] || null);
    const lo = Math.min(index, drag.index);
    const hi = Math.max(index, drag.index);
    drag.index = index;
    // Page numbers of the tiles in between change; the ghost shows where it will land.
    const now = tilesOf();
    for (let i = lo; i <= hi && i < now.length; i++) setNumber(now[i], i + 1);
    setNumber(drag.ghost, index + 1);
  }

  /** Animation frame while dragging: auto-scroll near the edges, then update the target slot. */
  function frame() {
    if (!drag) return;
    const r = scroller.getBoundingClientRect();
    let step = 0;
    if (drag.y < r.top + EDGE_ZONE) step = -edgeSpeed((r.top + EDGE_ZONE - drag.y) / EDGE_ZONE);
    else if (drag.y > r.bottom - EDGE_ZONE) step = edgeSpeed((drag.y - (r.bottom - EDGE_ZONE)) / EDGE_ZONE);
    if (step) {
      const before = scroller.scrollTop;
      scroller.scrollTop = before + step;
      if (scroller.scrollTop !== before) drag.dirty = true; // the grid moved under the finger
    }
    if (drag.dirty) updateTarget();
    drag.raf = requestAnimationFrame(frame);
  }

  const edgeSpeed = (t) => Math.round(3 + Math.pow(clamp(t, 0, 1), 2) * MAX_SCROLL_STEP);

  function drop() {
    if (drag.dirty) updateTarget();
    const d = drag;
    drag = null;
    cancelAnimationFrame(d.raf);
    clickGuardUntil = performance.now() + CLICK_GUARD_MS;
    // Glide the ghost into the placeholder's slot, then show the real tile again.
    const target = d.tile.getBoundingClientRect();
    d.ghost.classList.add('lib-drag-ghost-drop');
    d.ghost.style.transform = 'translate3d(' + (target.left - d.baseX) + 'px,' + (target.top - d.baseY) + 'px,0) scale(1)';
    setTimeout(() => finish(d), 190);
    if (d.index !== d.from) onDrop(d.tile, d.from, d.index);
    if (onEnd) onEnd();
  }

  function finish(d) {
    d.ghost.remove();
    d.tile.classList.remove('lib-tile-source');
    if (!drag) grid.classList.remove('lib-dragging');
  }

  /** Abort a drag (call cancelled, screen left): the page goes back to where it was. */
  function cancel() {
    cancelPending();
    endMouseListeners();
    if (!drag) return;
    if (drag.index !== drag.from) moveSourceTo(drag.from);
    const d = drag;
    drag = null;
    cancelAnimationFrame(d.raf);
    finish(d);
    if (onEnd) onEnd();
  }

  // ---------- touch (iPhone) ----------
  function findTouch(list, id) {
    for (let i = 0; i < list.length; i++) if (list[i].identifier === id) return list[i];
    return null;
  }

  function onTouchStart(e) {
    if (drag) return; // extra fingers while dragging are ignored
    if (e.touches.length !== 1) {
      cancelPending(); // a second finger: pinch or scroll, not a long-press
      return;
    }
    const tile = e.target.closest ? e.target.closest('.lib-tile') : null;
    if (!tile || tile.parentNode !== grid || !canStart()) return;
    const t = e.changedTouches[0];
    begin(tile, t.clientX, t.clientY, 'touch', t.identifier);
  }

  function onTouchMove(e) {
    if (drag) {
      if (drag.kind !== 'touch') return;
      const t = findTouch(e.touches, drag.id);
      if (!t) return;
      e.preventDefault(); // we own this gesture now: don't scroll the page
      setPoint(t.clientX, t.clientY);
      return;
    }
    if (pending && pending.kind === 'touch') {
      const t = findTouch(e.touches, pending.id);
      // Not calling preventDefault here keeps normal scrolling smooth.
      if (!t || e.touches.length > 1 || movedTooFar(t.clientX, t.clientY)) cancelPending();
    }
  }

  function onTouchEnd(e) {
    if (drag) {
      if (drag.kind === 'touch' && findTouch(e.changedTouches, drag.id)) {
        e.preventDefault(); // no click after a drop
        drop();
      }
      return;
    }
    if (pending && pending.kind === 'touch') cancelPending(); // a normal tap: the click follows
  }

  function onTouchCancel() {
    if (drag && drag.kind === 'touch') cancel();
    else cancelPending();
  }

  // ---------- mouse (desktop testing); touch and pen use the touch events above ----------
  function onPointerDown(e) {
    if (e.pointerType !== 'mouse' || e.button !== 0 || drag) return;
    const tile = e.target.closest ? e.target.closest('.lib-tile') : null;
    if (!tile || tile.parentNode !== grid || !canStart()) return;
    begin(tile, e.clientX, e.clientY, 'mouse', e.pointerId);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
  }

  function onPointerMove(e) {
    if (e.pointerType !== 'mouse') return;
    if (drag && drag.kind === 'mouse') {
      e.preventDefault();
      setPoint(e.clientX, e.clientY);
    } else if (pending && pending.kind === 'mouse' && movedTooFar(e.clientX, e.clientY)) {
      cancelPending();
      endMouseListeners();
    }
  }

  function onPointerUp(e) {
    if (e.pointerType !== 'mouse') return;
    if (drag && drag.kind === 'mouse') drop();
    if (pending && pending.kind === 'mouse') cancelPending(); // a normal click
    endMouseListeners();
  }

  function onPointerCancel(e) {
    if (e.pointerType !== 'mouse') return;
    if (drag && drag.kind === 'mouse') cancel();
    else cancelPending();
    endMouseListeners();
  }

  function endMouseListeners() {
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    window.removeEventListener('pointercancel', onPointerCancel);
  }

  // touchmove/touchend must be non-passive from the start: iPhone decides at touchstart whether a
  // gesture may be blocked, so adding a listener mid-gesture would not stop the scroll.
  grid.addEventListener('touchstart', onTouchStart, { passive: true });
  grid.addEventListener('touchmove', onTouchMove, { passive: false });
  grid.addEventListener('touchend', onTouchEnd, { passive: false });
  grid.addEventListener('touchcancel', onTouchCancel, { passive: true });
  grid.addEventListener('pointerdown', onPointerDown);
  grid.addEventListener('contextmenu', (e) => {
    if (pending || drag) e.preventDefault();
  });
  // If the list starts scrolling while we wait for the long-press, it's a scroll, not a lift.
  scroller.addEventListener('scroll', () => {
    if (pending) cancelPending();
  }, { passive: true });

  return {
    isDragging: () => !!drag,
    /** True right after a drop: the click that may follow must not open the page. */
    shouldIgnoreClick: () => !!drag || performance.now() < clickGuardUntil,
    cancel,
  };
}

/** Set the page-number badge of a tile (or of the drag ghost). */
function setNumber(tile, n) {
  const badge = tile.querySelector('.lib-tile-num');
  const text = String(n);
  if (badge && badge.textContent !== text) badge.textContent = text;
  if (!tile.classList.contains('lib-drag-ghost')) {
    const label = 'Page ' + text;
    if (tile.getAttribute('aria-label') !== label) tile.setAttribute('aria-label', label);
  }
}

// ===================================================================================================
// The document screen
// ===================================================================================================

const FIRST_CHUNK = 48; // tiles created at once: more than a screenful
const CHUNK = 96;       // tiles created per animation frame after that

export function createView(root, app) {
  const { db, pages, undo, ui } = app.services;
  const { el, icon } = ui;

  // ---------- state ----------
  let docId = null;
  let doc = null;               // the document record
  let pageList = [];            // page records in document order (missing records skipped)
  const tiles = new Map();      // pageId -> { el, img, version }
  let active = false;           // this screen is showing
  let session = 0;              // bumped on enter/leave, so late async results are dropped
  let renderToken = 0;
  let chunkFrame = 0;
  let chunkStep = null;         // the unfinished chunked render, if any
  let refreshTimer = 0;
  let refreshing = false;
  let refreshAgain = false;
  let movesInFlight = 0;        // movePage calls not finished yet (the grid already shows them)
  let moveGeneration = 0;       // bumped on every drop, so a refresh started before it is ignored
  let savedScroll = 0;
  let countAtLeave = -1;
  let scrollToEndOnRefresh = false;
  let undoRunning = false;      // this screen's own Undo is running
  let removedByOwnUndo = false; // that Undo removed the document (it had no other pages)

  // ---------- layout (built once; enter() fills it) ----------
  const titleText = el('span', { class: 'lib-title-text' });
  const titleBtn = el('button', {
    class: 'topbar-title lib-title-btn', type: 'button', 'aria-label': 'Rename document',
    on: { click: renameDoc },
  }, titleText, icon('edit'));
  const undoBtn = el('button', {
    class: 'icon-btn', type: 'button', 'aria-label': 'Undo', disabled: true, on: { click: onUndo },
  }, icon('undo'));
  const moreBtn = el('button', {
    class: 'icon-btn', type: 'button', 'aria-label': 'More options', on: { click: openMenu },
  }, icon('more'));
  const header = el('header', { class: 'topbar' },
    el('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Back to documents', on: { click: () => app.back() } }, icon('back')),
    titleBtn, undoBtn, moreBtn);

  const meta = el('p', { class: 'lib-doc-meta muted small', hidden: true });
  const status = el('div', { class: 'lib-status', hidden: true }); // loading / empty / error
  const grid = el('div', { class: 'lib-grid' });
  const body = el('main', { class: 'screen-body lib-doc-body' }, meta, status, grid);

  const addBtn = toolButton('camera', 'Scan', () => app.navigate('camera', { docId }));
  const importBtn = toolButton('photos', 'Add photos', onImport);
  const exportBtn = toolButton('file', 'Export PDF', () => app.navigate('export', { docId }));
  const footer = el('footer', { class: 'bottombar' }, addBtn, importBtn, exportBtn);

  root.textContent = '';
  root.append(header, body, footer);

  function toolButton(iconName, label, onClick) {
    return el('button', { class: 'tool-btn', type: 'button', on: { click: onClick } }, icon(iconName), el('span', { text: label }));
  }

  const thumbs = createThumbLoader({ scroller: body, load: (page) => pages.getThumbBlob(page) });

  const reorder = createReorder({
    grid,
    scroller: body,
    layer: root,
    canStart: () => active && pageList.length > 1,
    beforeLift: flushRender,
    onDrop: commitMove,
    onEnd: () => {
      if (refreshAgain && movesInFlight === 0) {
        refreshAgain = false;
        scheduleRefresh(0);
      }
    },
  });

  grid.addEventListener('click', (e) => {
    const tile = e.target.closest('.lib-tile');
    if (!tile || reorder.shouldIgnoreClick()) return;
    app.navigate('page', { docId, pageId: tile.dataset.pageId });
  });

  // ---------- events ----------
  const onDocEvent = (data) => {
    if (data && data.docId && data.docId !== docId) return;
    // While photos are imported (the progress dialog covers the grid) every new page fires an
    // event; onImport() refreshes once at the end instead of re-reading the grid each time.
    if (isImporting()) return;
    scheduleRefresh();
  };
  const onUndoChanged = () => updateUndo();

  // The Undo button only ever undoes changes of THIS document (never one made in another document,
  // which the person can't see from here).
  function updateUndo() {
    const can = docId != null && undo.canUndo(docId);
    const label = can ? undo.label(docId) : null;
    undoBtn.disabled = !can || undoRunning;
    const text = label ? 'Undo ' + label : 'Undo';
    undoBtn.setAttribute('aria-label', text);
    undoBtn.title = can ? text : 'Nothing to undo';
  }

  async function onUndo() {
    const id = docId;
    if (id == null || undoRunning || !undo.canUndo(id)) return;
    undoRunning = true;
    removedByOwnUndo = false;
    undoBtn.disabled = true;
    let label = null;
    try {
      label = await undoLatest(app, { docId: id });
      if (label && active && id === docId) {
        // Undoing the first page of a new document removes the document itself.
        let still = true;
        try { still = !!(await db.getDoc(id)); } catch (err) { /* assume it is still there */ }
        if (!still) {
          removedByOwnUndo = true;
          if (active && id === docId) {
            ui.toast('Undone. The document had no other pages, so it was removed.', { duration: 4000 });
            app.home();
          }
          return;
        }
      }
      if (label) ui.toast('Undone: ' + label, { duration: 2500 });
    } finally {
      undoRunning = false;
      updateUndo();
    }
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

  async function refresh() {
    if (!active) return;
    // Don't redraw under the finger or before our own moves are saved: it would jump back.
    if (refreshing || movesInFlight > 0 || reorder.isDragging()) {
      refreshAgain = true;
      return;
    }
    refreshing = true;
    const my = session;
    const generation = moveGeneration;
    try {
      const record = await db.getDoc(docId);
      if (my !== session) return;
      if (!record) {
        // This screen's own Undo removed it: onUndo() explains that and goes Home.
        if (undoRunning || removedByOwnUndo) return;
        ui.toast('This document no longer exists.');
        app.home();
        return;
      }
      const list = await db.getPages(record.pageIds || []);
      if (my !== session) return;
      if (generation !== moveGeneration || reorder.isDragging()) {
        refreshAgain = true; // a page was moved while we were reading: read again later
        return;
      }
      doc = record;
      pageList = list;
      showDoc();
    } catch (err) {
      if (my !== session) return;
      console.error('Pocket Scanner: loading the document failed', err);
      if (!tiles.size) showError();
      else ui.toast('Couldn\'t refresh the pages. Try again.');
    } finally {
      refreshing = false;
      if (refreshAgain) {
        refreshAgain = false;
        scheduleRefresh(0);
      }
    }
  }

  function showDoc() {
    const name = doc.name || 'Untitled';
    titleText.textContent = name;
    titleBtn.setAttribute('aria-label', 'Rename document ' + name);
    const n = pageList.length;
    meta.hidden = !n;
    meta.textContent = pageCountText(n) + (n > 1 ? ' · Press and hold a page to move it' : '');
    exportBtn.disabled = !n;
    if (n) {
      status.hidden = true;
      status.textContent = '';
    } else {
      showEmpty();
    }
    renderGrid();
    if (scrollToEndOnRefresh && n) {
      scrollToEndOnRefresh = false;
      flushRender();
      body.scrollTo({ top: body.scrollHeight, behavior: 'smooth' });
    }
  }

  function showLoading() {
    status.replaceChildren(el('div', { class: 'lib-loading', role: 'status', 'aria-label': 'Loading' }, el('div', { class: 'spinner' })));
    status.hidden = false;
  }

  function showEmpty() {
    status.replaceChildren(el('div', { class: 'empty lib-empty' },
      el('h2', { text: 'No pages yet' }),
      el('p', { text: 'Scan pages with your camera, or add photos you already have.' }),
      el('div', { class: 'lib-empty-actions' },
        el('button', { class: 'btn', type: 'button', on: { click: () => app.navigate('camera', { docId }) } }, icon('camera'), 'Scan'),
        el('button', { class: 'btn btn-secondary', type: 'button', on: { click: onImport } }, icon('photos'), 'Add photos'))));
    status.hidden = false;
  }

  function showError() {
    status.replaceChildren(el('div', { class: 'empty lib-empty' },
      el('h2', { text: 'Couldn\'t open this document' }),
      el('p', { text: 'Something went wrong while reading it. Try again.' }),
      el('div', { class: 'lib-empty-actions' },
        el('button', { class: 'btn', type: 'button', on: { click: () => { showLoading(); refresh(); } } }, 'Try again'))));
    status.hidden = false;
  }

  // ---------- the grid ----------
  /** Bring the grid in line with pageList: reuse tiles by page id, create new ones in chunks. */
  function renderGrid() {
    const token = ++renderToken;
    cancelAnimationFrame(chunkFrame);
    chunkFrame = 0;
    chunkStep = null;
    const list = pageList;
    const keep = new Set(list.map((p) => p.id));
    for (const [id, tile] of tiles) if (!keep.has(id)) removeTile(id, tile);
    let i = 0;
    const step = (count) => {
      chunkFrame = 0;
      chunkStep = null;
      if (token !== renderToken) return;
      const end = Math.min(list.length, i + count);
      for (; i < end; i++) placeTile(list[i], i);
      if (i < list.length) {
        chunkStep = step;
        chunkFrame = requestAnimationFrame(() => step(CHUNK));
      }
    };
    step(FIRST_CHUNK);
  }

  /** Finish an unfinished chunked render right now (before a drag, before scrolling to the end). */
  function flushRender() {
    if (!chunkStep) return;
    cancelAnimationFrame(chunkFrame);
    chunkStep(Infinity);
  }

  function placeTile(page, index) {
    let tile = tiles.get(page.id);
    if (!tile) {
      tile = createTile(page.id);
      tiles.set(page.id, tile);
    }
    setNumber(tile.el, index + 1);
    const version = (page.blobs && page.blobs.thumb) || String(page.updatedAt || '');
    if (tile.version !== version) {
      tile.version = version;
      thumbs.watch(tile.el, tile.img, page, version);
    }
    // Positions 0..index-1 are final already, so this moves at most the tiles that changed place.
    const at = grid.children[index];
    if (at !== tile.el) grid.insertBefore(tile.el, at || null);
  }

  function createTile(pageId) {
    const img = el('img', { class: 'lib-tile-img', alt: '', draggable: 'false', decoding: 'async', hidden: true });
    const frame = el('span', { class: 'lib-tile-thumb' }, img, icon('file'));
    const num = el('span', { class: 'badge lib-tile-num', 'aria-hidden': 'true' });
    const button = el('button', { class: 'lib-tile', type: 'button', dataset: { pageId } }, frame, num);
    return { el: button, img, version: null };
  }

  function removeTile(id, tile) {
    thumbs.unwatch(tile.el);
    tile.el.remove();
    tiles.delete(id);
  }

  function clearTiles() {
    renderToken++;
    cancelAnimationFrame(chunkFrame);
    chunkFrame = 0;
    chunkStep = null;
    thumbs.clear();
    tiles.clear();
    grid.textContent = '';
  }

  function renumberAll() {
    const children = grid.children;
    for (let i = 0; i < children.length; i++) setNumber(children[i], i + 1);
  }

  /** A tile was dropped in a new place: save it (the grid already shows the new order). */
  async function commitMove(tileEl) {
    moveGeneration++;
    const movedId = tileEl.dataset.pageId;
    const ids = (doc.pageIds || []).slice();
    const from = ids.indexOf(movedId);
    if (from < 0) {
      scheduleRefresh(0);
      return;
    }
    // Indexes are worked out in doc.pageIds (the grid skips page records that are missing, if any):
    // the page goes right before the page that now follows it in the grid.
    const shownIds = Array.from(grid.children, (child) => child.dataset.pageId);
    const nextId = shownIds[shownIds.indexOf(movedId) + 1];
    ids.splice(from, 1);
    let to = nextId ? ids.indexOf(nextId) : ids.length;
    if (to < 0) to = ids.length;
    ids.splice(to, 0, movedId);
    renumberAll();
    if (to === from) return;
    // Keep our copy in step, so the next drag works out its indexes from the new order.
    doc = Object.assign({}, doc, { pageIds: ids });
    const byId = new Map(pageList.map((p) => [p.id, p]));
    pageList = shownIds.map((id) => byId.get(id)).filter(Boolean);

    movesInFlight++;
    const my = session;
    try {
      await pages.movePage(docId, from, to);
    } catch (err) {
      console.error('Pocket Scanner: moving a page failed', err);
      if (my === session) toastFailure(app, err, 'Couldn\'t move the page. Try again.');
      refreshAgain = true; // show the order that was really saved
    } finally {
      movesInFlight--;
      if (movesInFlight === 0 && refreshAgain && !reorder.isDragging()) {
        refreshAgain = false;
        scheduleRefresh(0);
      }
    }
  }

  // ---------- actions ----------
  async function renameDoc() {
    if (!doc) return;
    const name = await promptRename(app, doc);
    if (name && doc && active) {
      doc = Object.assign({}, doc, { name });
      titleText.textContent = name;
      titleBtn.setAttribute('aria-label', 'Rename document ' + name);
    }
  }

  function openMenu() {
    if (!doc) return;
    actionSheet(app, doc.name || 'Document', [
      { icon: 'edit', label: 'Rename', onClick: renameDoc },
      { icon: 'sort', label: 'Sort pages', disabled: pageList.length < 2, onClick: openSortMenu },
      { icon: 'file', label: 'Export PDF', disabled: !pageList.length, onClick: () => app.navigate('export', { docId }) },
      { icon: 'trash', label: 'Delete document', danger: true, onClick: deleteDoc },
    ]);
  }

  /** Second sheet: how to sort. The grid follows by itself (doc-changed → refresh). */
  function openSortMenu() {
    if (!doc || pageList.length < 2) return;
    const id = docId;
    actionSheet(app, 'Sort pages', [
      { icon: 'calendar', label: 'By date taken (oldest first)', onClick: () => sortDocPages(app, id, 'date') },
      { icon: 'name', label: 'By file name', onClick: () => sortDocPages(app, id, 'name') },
      { icon: 'reverse', label: 'Reverse order', onClick: () => sortDocPages(app, id, 'reverse') },
    ]);
  }

  async function deleteDoc() {
    if (!doc) return;
    const id = docId;
    const n = pageList.length;
    const ok = await ui.confirm({
      title: 'Delete this document?',
      message: (n ? (n === 1 ? 'Its page will be deleted too.' : 'All ' + n + ' pages will be deleted too.') : 'It has no pages.') +
        ' You can undo this straight after.',
      confirmLabel: 'Delete',
      danger: true,
    });
    // A quick second tap must not open a page under the dialog while the document is being deleted.
    // js/ui.js already keeps a closing dialog swallowing taps for a moment; this is belt-and-braces.
    guardTaps(app);
    if (!ok || id !== docId || !active) return;
    try {
      await pages.removeDoc(id);
    } catch (err) {
      console.error('Pocket Scanner: deleting the document failed', err);
      toastFailure(app, err, 'Couldn\'t delete the document. Try again.');
      return;
    }
    const target = undoTarget(app, id, 'Delete document');
    app.home();
    // Home has no Undo button, so this toast is the only way back: keep it up a little longer.
    ui.toast('Document deleted', {
      actionLabel: 'Undo', onAction: undoAction(app, target), duration: 10000, onClose: dropWhenToastGone(app, target),
    });
  }

  /** Tap handler: startImport() opens the photo picker synchronously, inside this tap. */
  function onImport() {
    const id = docId;
    startImport(app, { docId: id }).then((result) => {
      if (!active || id !== docId) return;
      if (result && result.added) scrollToEndOnRefresh = true; // the new pages are at the end
      scheduleRefresh(0); // also after Cancel or an error: some pages may have been added
    });
  }

  // ---------- screen life cycle ----------
  return {
    enter(params, info) {
      const nextId = (params && params.docId) || null;
      if (!nextId) {
        app.home();
        return;
      }
      const sameDoc = nextId === docId && tiles.size > 0;
      active = true;
      session++;
      removedByOwnUndo = false;
      if (!sameDoc) {
        clearTiles();
        doc = null;
        pageList = [];
        titleText.textContent = '';
        meta.hidden = true;
        exportBtn.disabled = true;
        countAtLeave = -1;
        showLoading();
      }
      docId = nextId;
      app.on('doc-changed', onDocEvent);
      app.on('page-changed', onDocEvent);
      app.on('docs-changed', onDocEvent);
      app.on('undo-changed', onUndoChanged);
      updateUndo();

      // Coming back (from a page, export, camera…): same scroll position. Opened afresh: the top.
      body.scrollTop = sameDoc && info && info.returning ? savedScroll : 0;
      // The tiles are still there: re-attach their thumbnails now (leave() freed them) instead of
      // waiting for the database; refresh() then applies whatever changed meanwhile. No chunking
      // needed here (nothing is created), and the tiles in view may be far down the list.
      if (sameDoc) {
        renderGrid();
        flushRender();
      }
      // Came back from the camera with new pages: show them.
      if (info && info.returning && countAtLeave >= 0) {
        const before = countAtLeave;
        const my = session;
        refresh().then(() => {
          if (my === session && pageList.length > before) {
            flushRender();
            body.scrollTo({ top: body.scrollHeight, behavior: 'smooth' });
          }
        });
      } else {
        refresh();
      }
    },

    leave() {
      active = false;
      session++;
      savedScroll = body.scrollTop;
      countAtLeave = doc ? pageList.length : -1;
      scrollToEndOnRefresh = false;
      reorder.cancel();
      clearTimeout(refreshTimer);
      refreshTimer = 0;
      refreshAgain = false;
      app.off('doc-changed', onDocEvent);
      app.off('page-changed', onDocEvent);
      app.off('docs-changed', onDocEvent);
      app.off('undo-changed', onUndoChanged);
      // Free every thumbnail (object URLs revoked). The tiles stay, so coming back keeps the scroll
      // position; renderGrid() re-attaches the thumbnails because their version is reset.
      thumbs.clear();
      for (const tile of tiles.values()) tile.version = null;
    },
  };
}

/* Pocket Scanner – time limits that pause while the app is hidden.
 *
 * iOS freezes a web app while it is in the background (another app, the share sheet or the photo
 * picker on top, the screen locked). A plain setTimeout keeps counting real time, so a "give up
 * after 60 s" limit could fire the moment the person comes back, although the work itself was
 * frozen the whole time and would have finished a moment later. The timers here count only the time
 * the page is visible (document.visibilityState === 'visible').
 *
 *   pausableTimer(ms, onFire)  -> { start(), pause(), reset(ms), clear() }
 *       Fires onFire once, after `ms` of visible time. Starts at once (paused while hidden).
 *   withTimeout(promise, ms, { message, onLate, makeError })
 *       Resolves/rejects like `promise`, or rejects with a TimeoutError after `ms` of visible time.
 *       If the promise resolves after the time-out, onLate(value) gets the value so it can be freed
 *       (for example an ImageBitmap that must be closed).
 *   timeoutError(message)      -> Error with name 'TimeoutError'.
 *
 * Works in Node too (no document: the timers simply never pause), so tests can import it.
 */

const timers = new Set();
const isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

export function pausableTimer(ms, onFire) {
  let remaining = Math.max(0, Number(ms) || 0);
  let started = 0;
  let handle = null;
  let done = false;
  const t = {
    start() {
      if (done || handle) return;
      started = performance.now();
      handle = setTimeout(() => {
        handle = null;
        done = true;
        timers.delete(t);
        onFire();
      }, Math.max(0, remaining));
    },
    pause() {
      if (!handle) return;
      clearTimeout(handle);
      handle = null;
      remaining -= performance.now() - started;
    },
    /** Start counting again from `newMs` (keeps the paused state while hidden). */
    reset(newMs) {
      if (done) return;
      t.pause();
      remaining = Math.max(0, Number(newMs) || 0);
      if (!isHidden()) t.start();
    },
    clear() {
      done = true;
      if (handle) clearTimeout(handle);
      handle = null;
      timers.delete(t);
    },
  };
  timers.add(t);
  if (!isHidden()) t.start();
  return t;
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    for (const t of [...timers]) {
      if (isHidden()) t.pause();
      else t.start();
    }
  });
}

export function timeoutError(message) {
  const err = new Error(message || 'Timed out');
  err.name = 'TimeoutError';
  return err;
}

/**
 * Reject after `ms` of visible time. Options:
 *   message   – text of the TimeoutError (default 'Timed out');
 *   makeError – () => Error, to build a different error instead;
 *   onLate    – (value) => void, called with a result that arrives after the time-out.
 */
export function withTimeout(promise, ms, options = {}) {
  const { message, makeError, onLate } = options || {};
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = pausableTimer(ms, () => {
      if (settled) return;
      settled = true;
      reject(typeof makeError === 'function' ? makeError() : timeoutError(message));
    });
    Promise.resolve(promise).then(
      (value) => {
        if (settled) {
          if (onLate) {
            try { onLate(value); } catch (e) { /* freeing a late value must never throw */ }
          }
          return;
        }
        settled = true;
        timer.clear();
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        timer.clear();
        reject(err);
      },
    );
  });
}

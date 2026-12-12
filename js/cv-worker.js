/* OpenCV runs here, in a background worker, so the screen never freezes.
 * Messages in:  { id, cmd, ...args }
 * Messages out: { id, ok: true, result } or { id, ok: false, error }
 */
'use strict';

let cvPromise = null;

function loadOpenCV() {
  if (cvPromise) return cvPromise;
  cvPromise = new Promise((resolve, reject) => {
    const t0 = performance.now();
    try {
      importScripts('../vendor/opencv/opencv.js');
    } catch (err) {
      reject(new Error('Could not load OpenCV: ' + (err && err.message || err)));
      return;
    }
    // Tell the page the big file has arrived, so it can switch to a shorter time limit.
    self.postMessage({ type: 'script-loaded' });
    const finish = (cv) => {
      self.cv = cv;
      // Wrap in an object: the OpenCV module is "thenable" and would confuse resolve().
      resolve({ cv, loadMs: Math.round(performance.now() - t0) });
    };
    const c = self.cv;
    if (!c) { reject(new Error('OpenCV did not start')); return; }
    // Without this, a failed start (e.g. not enough memory) would leave us waiting forever.
    c.onAbort = (what) => reject(new Error('OpenCV failed to start: ' + what));
    if (typeof c.then === 'function') c.then((m) => finish(m));
    else if (c.Mat) finish(c);
    else c.onRuntimeInitialized = () => finish(c);
  });
  // Don't remember a failure: the next attempt should try again from scratch.
  cvPromise.catch(() => { cvPromise = null; });
  return cvPromise;
}

/** Quick self-test: draw a white "page" on black and find its 4 corners. */
async function selfTest() {
  const { cv, loadMs } = await loadOpenCV();
  const t0 = performance.now();
  const toDelete = [];
  const track = (m) => { toDelete.push(m); return m; };
  try {
    const img = track(new cv.Mat(300, 240, cv.CV_8UC1, new cv.Scalar(0)));
    // A slightly tilted quadrilateral, like a photographed page.
    const pts = cv.matFromArray(4, 1, cv.CV_32SC2, [40, 30, 200, 50, 210, 270, 30, 250]);
    track(pts);
    const poly = track(new cv.MatVector());
    poly.push_back(pts);
    cv.fillPoly(img, poly, new cv.Scalar(255));

    const blurred = track(new cv.Mat());
    cv.GaussianBlur(img, blurred, new cv.Size(5, 5), 0);
    const edges = track(new cv.Mat());
    cv.Canny(blurred, edges, 50, 150);
    const contours = track(new cv.MatVector());
    const hierarchy = track(new cv.Mat());
    cv.findContours(edges, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);

    let best = 0;
    for (let i = 0; i < contours.size(); i++) {
      const cnt = contours.get(i);
      const approx = new cv.Mat();
      cv.approxPolyDP(cnt, approx, 0.02 * cv.arcLength(cnt, true), true);
      if (approx.rows === 4) best = 4;
      approx.delete();
      cnt.delete();
    }
    let version = '';
    try {
      const m = /OpenCV\s+(\d+\.\d+\.\d+)/.exec(cv.getBuildInformation());
      if (m) version = m[1];
    } catch (e) { /* not critical */ }
    return { loadMs, testMs: Math.round(performance.now() - t0), corners: best, version };
  } finally {
    toDelete.forEach((m) => { try { m.delete(); } catch (e) { /* already freed */ } });
  }
}

const handlers = {
  load: async () => { const { loadMs } = await loadOpenCV(); return { loadMs }; },
  selfTest,
};

self.onmessage = async (e) => {
  const { id, cmd } = e.data || {};
  try {
    if (!handlers[cmd]) throw new Error('Unknown command: ' + cmd);
    const result = await handlers[cmd](e.data);
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message || err) });
  }
};

/* Camera screen ("camera"): live preview with the detected page outlined, auto-capture, single and
 * batch capture, "Add photos" (pages from the photo library), and step-by-step help when the camera
 * is blocked.
 *
 * Params: { docId = null, mode = 'new' | 'retake', pageId }        (docs/STAGE1-SPEC.md §7.2)
 *
 * Flows
 *  - Single page (and retake): photo → corners (cv.detectImage) → crop screen. This screen keeps the
 *    photo and closes it when it is shown again, or as soon as it is no longer in the screen stack
 *    (a retake save pops straight back to the page screen) – see holdBitmap().
 *  - Batch: photo → saved in the background, one at a time, while the user keeps shooting. At most
 *    MAX_PENDING_SAVES photos wait in memory (each is up to ~30 MB decoded); the shutter waits when
 *    that is full.
 *  - Add photos: picker opened synchronously in the tap → import with progress → document screen,
 *    then the same "N pages added" message as Home and the document screen (document-view.js
 *    showImportResult, with its "Sort by date" offer). Retake: "Photos" opens one photo in the crop
 *    screen instead.
 *  - Done (or X once pages were added) → the document. X with nothing added → back.
 *
 * Live outline: a requestAnimationFrame loop sends a small video frame to the edge-detection worker
 * whenever it is free, smooths the corners (EMA when close, snap when far, then a short glide so the
 * outline moves at screen rate) and draws them on a canvas, mapped with the same object-fit: cover
 * transform as the <video>.
 *
 * After each photo, auto-capture waits until that page is gone, so it is never taken twice. "Gone"
 * means: the outline moved more than 15%, or no page was found for 600 ms, or the page area changed
 * while live detection couldn't tell (a batch page is being saved, or the outline hasn't been found for
 * half a second). That last check runs on the main thread every 100 ms, so it also notices a page
 * swapped while the engine is busy saving the previous one: the page area looked much darker or
 * brighter than in the photo (next to its surroundings) for about 600 ms, AND its own pattern (print,
 * lines) was not the photo's page in other light – a shadow or the exposure changes the light, not the
 * pattern. When detection is back and finds an outline in the same place, the page there, lined up by
 * that outline, decides: a different page – or the photo's page after its area was clearly emptied
 * (desk, hand) – counts as a new page; otherwise the photo's page never left. While detection still
 * finds the outline where the photo was taken, the light on the page doesn't matter at all. A photo
 * taken while no outline was shown takes the first outline found afterwards as "its" page.
 *
 * Failed photos: the first failure in a row lets auto-capture try once more by itself; after the
 * second it waits for the page to move (or the round button) and says so once – no endless retries.
 *
 * iPhone notes
 *  - The live <video> is never hidden with display:none while streaming (iOS GPU bug). The camera is
 *    stopped instead: on leave, when the app goes to the background, while the photo picker is open.
 *  - While batch pages are being saved, live detection slows down instead of stopping (the worker does
 *    one job at a time; cv-client lets frame checks go first, skips stale ones and starts their time
 *    limit only when the worker begins them, so a slow save can't make them time out). Auto-capture
 *    itself waits until the saves are done.
 *  - Detection starts only after cv.warmUp() has resolved, so early frames can't time out while the
 *    11 MB engine is still loading. The shutter waits at most 2.5 s for the photo's corners and uses
 *    the whole photo otherwise (the corner editor's Auto can look again).
 *  - A screen wake lock keeps the phone awake during hands-free auto-capture. It is let go after two
 *    minutes without activity, so a forgotten camera doesn't drain the battery.
 */

import { FULL_CORNERS, DETECT_FRAME_SIDE, MAX_SIDE } from './config.js';
import { withTimeout } from './timers.js';
import { showImportResult, toastFailure } from './document-view.js';

// ---------- tuning ----------
const STABLE_WINDOW_MS = 1200;   // auto-capture: look at the detections of the last 1.2 s …
const STABLE_MIN_COUNT = 6;      // … need at least 6 of them …
const STABLE_MAX_SPREAD = 0.02;  // … every corner within 2% of the frame diagonal of its mean …
const STABLE_MIN_AREA = 0.2;     // … and the page covering at least 20% of the frame
const STABLE_RECENT_MS = 300;    // the page must have been seen this recently (one missed frame is OK)
const HOLD_MS = 800;             // the ring fills over 0.8 s, then the photo is taken
const REARM_DISTANCE = 0.15;     // after a capture the page must move this far (of the diagonal) …
const LOST_MS = 600;             // … or be gone this long. Also: hide the outline after this long.
const RESULT_GAP_MS = 400;       // results further apart than this don't count as one "gone" stretch
const SNAP_DISTANCE = 0.08;      // corner jumps bigger than this (of the diagonal) snap, smaller glide
const EMA_WEIGHT = 0.55;         // weight of a new detection when it is close to the previous one
const GLIDE_MS = 60;             // on-screen glide time constant between detections
const FADE_MS = 110;             // outline fade in/out time constant
const DETECT_INTERVAL_MS = 70;   // at most ~14 detections per second (battery)
const SAVE_DETECT_INTERVAL_MS = 250; // fewer while batch pages are saving (the engine is busy anyway)
const DETECT_STUCK_MS = 5000;    // a frame check without an answer after this long is abandoned
const WATCH_INTERVAL_MS = 100;   // after a photo: how often the page area is compared with the photo
const WATCH_SETTLE_MS = 800;     // … but not right after the camera started (exposure settles) or a
                                 //   photo with the flashlight on (takePhoto may switch it off briefly)
const WATCH_SETTLE_SHORT_MS = 150; // … after a photo without the flashlight (people swap pages at once)
const WATCH_GAP_MS = 1000;       // samples further apart than this don't count as one "changed" stretch
const WATCH_CHANGED_MS = LOST_MS - WATCH_INTERVAL_MS; // first to latest "changed" sample: ≈ LOST_MS of
                                 //   real change (the change began up to one sample interval earlier)
const WATCH_STARVED_MS = 500;    // the page-area check runs only during a batch save or when detection
                                 //   hasn't found the outline for this long; otherwise the outline decides
const CONFIRM_SAME_MS = 1000;    // after the page area changed: the photo's page found in its place for
                                 //   this long (lined up by its outline) → it never left
const WATCH_LEVEL_CHANGE = 0.25; // page area 25% darker or brighter (next to its surroundings) than in
                                 //   the photo: the paper may be gone or covered – or a shadow, see PAT_*
const DESK_LIKE = 0.2;           // a page with almost no print: at most 20% of its brightness difference
                                 //   to the surroundings left → it looks like the desk now
const SIG_INSET = 0.1;           // page brightness: measured 10% inside the page edges …
const SIG_MARGIN = 0.12;         // … surroundings: from 12% outside them (a little drift stays out)
const SIG_MIN_BG = 0.08;         // surroundings smaller than 8% of the frame are not used
const SIG_STEP = 3;              // every 3rd pixel in each direction is plenty for a mean
const SIG_WHITE = 240;           // page area this bright: the camera may have clipped it to white
// The page's own pattern: a small grid of cell brightnesses over the inner page area, in the page's
// own coordinates. A shadow or the camera's exposure changes the light, not the pattern (each small
// window still correlates with the photo); a desk, a hand or a different page doesn't keep it.
const PAT_CELL = 1 / 44;         // cell size: about 9 px in a 400 px detection frame
const PAT_SUB = 4;               // each cell: the mean of 4×4 points
const PAT_MAX_CELLS = 40;        // at most this many cells across or down
const PAT_WIN = 4;               // compared in windows of 4×4 cells …
const PAT_STRIDE = 2;            // … starting every 2 cells
const PAT_SHIFT = 3;             // measured at the photo's outline: the phone may have drifted up to 3
                                 //   cells (about 6% of the frame) since
const PAT_SHIFT_ALIGNED = 1;     // measured at the page's current outline: only a little slack
const PAT_MIN_STD = 4;           // a window must vary at least this much (0–255) to tell anything
const PAT_MIN_WINDOWS = 6;       // fewer telling windows (e.g. a blank page): the pattern can't decide
const PAT_SAME = 0.5;            // median window correlation at least this (+ PAT_FEW / √windows):
const PAT_FEW = 0.9;             //   the same page under other light
const PAT_SCALES = [0.95, 1.05]; // measured at the photo's outline: also try the page 5% smaller/larger
                                 //   (the phone moved away or closer)
const PAT_GONE = 0.25;           // at most this: nothing of the page's pattern is left (desk, hand)
const PAT_DIFFERENT = 0.45;      // lined up by the page's current outline, below this: a different page
const CORNERS_WAIT_MS = 2500;    // the shutter waits at most this long for the corners of the photo
const STUCK_HINT_MS = 4000;      // "Move to the next page" this long after a save, then the shutter tip
const ENTER_TAP_GUARD_MS = 500;  // taps right after the camera opens are ignored (a double tap on Save)
const CHECKING_MIN_MS = 700;     // "Checking…" stays at least this long after Try again
const MAX_PENDING_SAVES = 2;     // batch photos in memory at once (one saving + one waiting)
const MAX_DPR = 2;               // overlay canvas resolution cap
const IDLE_RELEASE_MS = 120000;  // let the phone lock again after 2 minutes without activity
const HELD_CHECK_MS = 1500;      // how often to check whether the crop flow ended elsewhere
const HINT_CHECK_MS = 100;       // how often to check whether the outline runs under the hint bubble …
const HINT_SMALL_HOLD_MS = 600;  // … which then stays small this long after it left (no flicker)
const SVG_NS = 'http://www.w3.org/2000/svg';
const RING_R = 41;
const RING_C = 2 * Math.PI * RING_R;
// Where the page probably is when a photo was taken without an outline: the middle of the frame.
const CENTER_QUAD = [[0.15, 0.15], [0.85, 0.15], [0.85, 0.85], [0.15, 0.85]];

const PANEL_TEXT = {
  denied: {
    title: 'Camera is blocked',
    text: '', // the steps say it all (deniedHelp)
  },
  notfound: {
    title: 'No camera found',
    text: 'We couldn\'t find a camera to use. You can still add pages from Photos.',
  },
  busy: {
    title: 'Camera is busy',
    text: 'Another app is using the camera. Close FaceTime or the Camera app, then tap Try again.',
  },
  insecure: {
    title: 'Camera not available here',
    text: 'Open Scanner from its Home Screen icon (or its https:// address), then try again.',
  },
  unknown: {
    title: 'Camera didn\'t start',
    text: 'Tap Try again. If it keeps happening, close Scanner completely (swipe up from the bottom of the screen and push it away), then open it again.',
  },
};
// Shown when Try again (or coming back to the app) ran into the same problem again. After "Don't
// Allow", iPhone doesn't ask again until the app has been closed and reopened.
const STILL_TEXT = {
  denied: 'Still blocked. Do the steps above, then close Scanner completely and open it again.',
  other: 'Still not working. Close Scanner completely, then open it again.',
};

// ---------------------------------------------------------------------------------------------
// Geometry and auto-capture logic (pure, no DOM; exported for tests)
// ---------------------------------------------------------------------------------------------

/** Where a srcW×srcH frame lands inside a boxW×boxH element with object-fit: cover (centred):
 *  { scale, x, y, w, h } in box pixels, or null if a size is unknown. */
export function coverTransform(boxW, boxH, srcW, srcH) {
  if (!(boxW > 0 && boxH > 0 && srcW > 0 && srcH > 0)) return null;
  const scale = Math.max(boxW / srcW, boxH / srcH);
  const w = srcW * scale;
  const h = srcH * scale;
  return { scale, x: (boxW - w) / 2, y: (boxH - h) / 2, w, h };
}

/** Normalized frame corners → box pixels, using a coverTransform() result. */
export function mapQuad(quad, t) {
  return quad.map((p) => [t.x + p[0] * t.w, t.y + p[1] * t.h]);
}

/** Largest distance between matching corners of two normalized quads, as a fraction of the
 *  diagonal of a w×h frame (w/h give the aspect ratio; normalized x and y have different scales). */
export function quadDistance(a, b, w = 1, h = 1) {
  const fw = w > 0 ? w : 1;
  const fh = h > 0 ? h : 1;
  const diag = Math.hypot(fw, fh);
  let max = 0;
  for (let i = 0; i < 4; i++) {
    const d = Math.hypot((a[i][0] - b[i][0]) * fw, (a[i][1] - b[i][1]) * fh) / diag;
    if (d > max) max = d;
  }
  return max;
}

/** Area of a normalized quad as a fraction of the frame (shoelace formula). */
export function quadArea(q) {
  let s = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(s) / 2;
}

/** True for [[x,y]×4] with finite numbers. */
export function isQuad(q) {
  return Array.isArray(q) && q.length === 4 &&
    q.every((p) => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]));
}

function cloneQuad(q) {
  return q.map((p) => [p[0], p[1]]);
}

function lerpQuad(a, b, k) {
  return a.map((p, i) => [p[0] + (b[i][0] - p[0]) * k, p[1] + (b[i][1] - p[1]) * k]);
}

/** Spec stability rule over detections [{ t, quad }] (already limited to the time window):
 *  >= 6 detections, every corner within 2% of the diagonal of its mean, mean area >= 20%. */
export function measureStability(entries, w, h) {
  if (entries.length < STABLE_MIN_COUNT) return { stable: false, reason: 'few' };
  const mean = [[0, 0], [0, 0], [0, 0], [0, 0]];
  for (const e of entries) {
    for (let i = 0; i < 4; i++) {
      mean[i][0] += e.quad[i][0];
      mean[i][1] += e.quad[i][1];
    }
  }
  for (let i = 0; i < 4; i++) {
    mean[i][0] /= entries.length;
    mean[i][1] /= entries.length;
  }
  let spread = 0;
  for (const e of entries) spread = Math.max(spread, quadDistance(e.quad, mean, w, h));
  const area = quadArea(mean);
  if (spread > STABLE_MAX_SPREAD) return { stable: false, reason: 'moving', mean, area, spread };
  if (area < STABLE_MIN_AREA) return { stable: false, reason: 'small', mean, area, spread };
  return { stable: true, reason: 'stable', mean, area, spread };
}

/** The quad grown (k > 1) or shrunk (k < 1) around its centre. */
function scaleQuad(q, k) {
  const cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4;
  const cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4;
  return q.map((p) => [cx + (p[0] - cx) * k, cy + (p[1] - cy) * k]);
}

/** Is (x, y) inside the convex quad? (On the same side of all four edges, either winding.) */
function insideQuad(q, x, y) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    const cross = (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
    if (cross !== 0) {
      const s = cross > 0 ? 1 : -1;
      if (sign && s !== sign) return false;
      sign = s;
    }
  }
  return true;
}

/** How the page area looks in a small camera frame: { page, bg, pattern } = the mean brightness
 *  (0–255) a bit inside `quad` (normalized; the middle of the frame if null), the median brightness of
 *  the surroundings (0 when too little of the frame is left around the page; a median, so a hand or
 *  arm next to the page barely moves it) and the page's pattern (pagePattern(), or null).
 *  like: an earlier signature whose pattern this one must be comparable with (same grid). scaled: also
 *  measure the pattern at the outline PAT_SCALES larger/smaller (sig.scaled), for compareWithPhoto().
 *  img: ImageData-like { width, height, data }; null without pixels. */
export function pageSignature(img, quad, like = null, scaled = false) {
  if (!img || !img.data || !(img.width > 0) || !(img.height > 0)) return null;
  const q = isQuad(quad) ? quad : CENTER_QUAD;
  const inner = scaleQuad(q, 1 - 2 * SIG_INSET);
  const outer = scaleQuad(q, 1 + SIG_MARGIN);
  const { width: W, height: H, data } = img;
  const hist = new Uint32Array(256);
  let pageSum = 0;
  let pageN = 0;
  let bgN = 0;
  let all = 0;
  for (let y = 1; y < H; y += SIG_STEP) {
    const ny = y / H;
    for (let x = 1, i = (y * W + 1) * 4; x < W; x += SIG_STEP, i += SIG_STEP * 4) {
      const nx = x / W;
      const lum = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
      all++;
      if (insideQuad(inner, nx, ny)) {
        pageSum += lum;
        pageN++;
      } else if (!insideQuad(outer, nx, ny)) {
        hist[lum]++;
        bgN++;
      }
    }
  }
  if (!pageN) return null;
  let bg = 0;
  if (bgN >= all * SIG_MIN_BG) {
    for (let v = 0, seen = 0; v < 256; v++) {
      seen += hist[v];
      if (seen * 2 >= bgN) {
        bg = Math.max(1, v);
        break;
      }
    }
  }
  const pattern = pagePattern(img, q, like && like.pattern);
  const sig = { page: pageSum / pageN, bg, pattern };
  if (scaled && pattern) sig.scaled = PAT_SCALES.map((k) => pagePattern(img, scaleQuad(q, k), pattern)).filter(Boolean);
  return sig;
}

/** The pattern of the inner page area (SIG_INSET inside the edges), in the page's own coordinates: a
 *  grid of cells, each the mean of PAT_SUB×PAT_SUB points mapped into the quad. So two patterns of
 *  the same page line up even when it sits elsewhere in the frame, as long as each was measured at the
 *  page's own outline. Cells about PAT_CELL of the frame wide (or like's grid, to compare with it).
 *  { cols, rows, cells: Float32Array, valid: Uint8Array (0 = outside the frame) } or null. */
function pagePattern(img, quad, like) {
  const { width: W, height: H, data } = img;
  const [tl, tr, br, bl] = quad;
  const span = 1 - 2 * SIG_INSET;
  let cols;
  let rows;
  if (like && like.cols > 0 && like.rows > 0) {
    cols = like.cols;
    rows = like.rows;
  } else {
    const len = (a, b) => Math.hypot((b[0] - a[0]) * W, (b[1] - a[1]) * H);
    const cellPx = Math.max(2, Math.max(W, H) * PAT_CELL);
    cols = Math.min(PAT_MAX_CELLS, Math.floor(((len(tl, tr) + len(bl, br)) / 2) * span / cellPx));
    rows = Math.min(PAT_MAX_CELLS, Math.floor(((len(tl, bl) + len(tr, br)) / 2) * span / cellPx));
  }
  if (!(cols >= PAT_WIN && rows >= PAT_WIN)) return null;
  const cells = new Float32Array(cols * rows);
  const valid = new Uint8Array(cols * rows);
  const n = PAT_SUB * PAT_SUB;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      let sum = 0;
      let inside = true;
      for (let j = 0; j < PAT_SUB && inside; j++) {
        const v = SIG_INSET + span * (r + (j + 0.5) / PAT_SUB) / rows;
        const lx = tl[0] + (bl[0] - tl[0]) * v; // the page's left and right edge at this height
        const ly = tl[1] + (bl[1] - tl[1]) * v;
        const rx = tr[0] + (br[0] - tr[0]) * v;
        const ry = tr[1] + (br[1] - tr[1]) * v;
        for (let i = 0; i < PAT_SUB; i++) {
          const u = SIG_INSET + span * (c + (i + 0.5) / PAT_SUB) / cols;
          const x = Math.floor((lx + (rx - lx) * u) * W);
          const y = Math.floor((ly + (ry - ly) * u) * H);
          if (x < 0 || y < 0 || x >= W || y >= H) {
            inside = false;
            break;
          }
          const k = (y * W + x) * 4;
          sum += (data[k] * 77 + data[k + 1] * 150 + data[k + 2] * 29) >> 8;
        }
      }
      if (inside) {
        cells[r * cols + c] = sum / n;
        valid[r * cols + c] = 1;
      }
    }
  }
  return { cols, rows, cells, valid };
}

/** Is the page's pattern in `cur` still the one in `ref` (two pageSignature() results with the same
 *  grid)? Compares small windows of cells, each normalized by its own mean and contrast, so light that
 *  changes slowly across the page (a shadow, its soft edge, the exposure) doesn't matter. Tries shifts
 *  of up to `shift` cells (one for all windows) for a phone that drifted. Returns
 *  { score, windows, compared }: score = the median correlation at the best shift (1 = the same
 *  pattern, about 0 = unrelated, e.g. a plain desk or a hand), windows = how many windows of the photo
 *  vary enough to tell (fewer than PAT_MIN_WINDOWS: a page with almost no print, the pattern can't
 *  decide), compared = how many of them were compared at that shift. null if not comparable. */
export function patternMatch(ref, cur, shift = PAT_SHIFT) {
  const a = ref && ref.pattern;
  const b = cur && cur.pattern;
  if (!a || !b || a.cols !== b.cols || a.rows !== b.rows) return null;
  const { cols, rows } = a;
  const A = a.cells;
  const B = b.cells;
  const N = PAT_WIN * PAT_WIN;
  const whole = (valid, x, y) => {
    for (let r = 0; r < PAT_WIN; r++) for (let c = 0; c < PAT_WIN; c++) if (!valid[(y + r) * cols + x + c]) return false;
    return true;
  };
  // The telling windows of the photo, as deviations from their own mean.
  const wins = [];
  for (let wy = 0; wy + PAT_WIN <= rows; wy += PAT_STRIDE) {
    for (let wx = 0; wx + PAT_WIN <= cols; wx += PAT_STRIDE) {
      if (!whole(a.valid, wx, wy)) continue;
      let mean = 0;
      for (let r = 0; r < PAT_WIN; r++) for (let c = 0; c < PAT_WIN; c++) mean += A[(wy + r) * cols + wx + c];
      mean /= N;
      const dev = new Float32Array(N);
      let ss = 0;
      for (let r = 0, k = 0; r < PAT_WIN; r++) {
        for (let c = 0; c < PAT_WIN; c++, k++) {
          const d = A[(wy + r) * cols + wx + c] - mean;
          dev[k] = d;
          ss += d * d;
        }
      }
      if (ss >= N * PAT_MIN_STD * PAT_MIN_STD) wins.push({ wx, wy, dev, ss });
    }
  }
  if (wins.length < PAT_MIN_WINDOWS) return { score: 0, windows: wins.length, compared: 0 };
  const scores = new Float64Array(wins.length);
  let best = -Infinity;
  let bestCompared = 0;
  for (let dy = -shift; dy <= shift; dy++) {
    for (let dx = -shift; dx <= shift; dx++) {
      let n = 0;
      for (const w of wins) {
        const x = w.wx + dx;
        const y = w.wy + dy;
        if (x < 0 || y < 0 || x + PAT_WIN > cols || y + PAT_WIN > rows || !whole(b.valid, x, y)) continue;
        let mean = 0;
        for (let r = 0; r < PAT_WIN; r++) for (let c = 0; c < PAT_WIN; c++) mean += B[(y + r) * cols + x + c];
        mean /= N;
        let sb = 0;
        let sab = 0;
        for (let r = 0, k = 0; r < PAT_WIN; r++) {
          for (let c = 0; c < PAT_WIN; c++, k++) {
            const d = B[(y + r) * cols + x + c] - mean;
            sb += d * d;
            sab += d * w.dev[k];
          }
        }
        // A window that went flat (contrast under 0.5) lost its pattern: no correlation.
        scores[n++] = sb > N * 0.25 ? sab / Math.sqrt(w.ss * sb) : 0;
      }
      if (n < PAT_MIN_WINDOWS || n * 2 < wins.length) continue; // too little overlap at this shift
      const sorted = Array.from(scores.subarray(0, n)).sort((p, q) => p - q);
      const median = n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
      if (median > best) {
        best = median;
        bestCompared = n;
      }
    }
  }
  return { score: best === -Infinity ? 0 : best, windows: wins.length, compared: bestCompared };
}

/** How the light on the page area changed since the photo: { darker, brighter, withBg }. Measured
 *  next to the surroundings when both have them, so light changes that hit everything (the camera's
 *  exposure, the flashlight) don't count; drifting a little doesn't either (the inset area stays on
 *  the paper). darker/brighter = 25% off what is expected. */
function lightChange(ref, cur) {
  const withBg = ref.bg > 0 && cur.bg > 0;
  const expected = Math.min(255, withBg ? ref.page * (cur.bg / ref.bg) : ref.page);
  const margin = WATCH_LEVEL_CHANGE * Math.max(expected, 40);
  return {
    withBg,
    darker: cur.page < expected - margin,
    // Brighter counts only if the paper in the photo wasn't pure white already: then its real
    // brightness is unknown, and a darker exposure later would look like a change.
    brighter: ref.page < SIG_WHITE && cur.page > expected + margin,
  };
}

/** Enough windows tell, and they say "the same pattern". With few windows (a page with little print)
 *  a chance match is likelier, so more agreement is needed. */
function patternSame(m) {
  return !!m && m.windows >= PAT_MIN_WINDOWS && m.compared > 0 &&
    m.score >= PAT_SAME + PAT_FEW / Math.sqrt(m.compared);
}

/** A page with (almost) no print, whose pattern can't tell: does its area now look like its
 *  surroundings (at most DESK_LIKE of the brightness difference it had in the photo is left)? Then the
 *  paper was taken away. A shadow on white paper leaves it clearly brighter than a desk. */
function deskLike(ref, cur) {
  if (!(ref.bg > 0 && cur.bg > 0)) return false;
  const before = ref.page - ref.bg;
  if (Math.abs(before) < WATCH_LEVEL_CHANGE * Math.max(ref.page, ref.bg)) return false; // page and desk looked alike
  return Math.abs(cur.page - cur.bg) <= DESK_LIKE * Math.abs(before);
}

/** The page area – measured at the photo's outline while live detection can't see – compared with the
 *  photo. Returns { changed, clear }:
 *  changed – it is much darker or brighter than expected (next to its surroundings when both have
 *            them, so the camera's exposure doesn't count) AND its pattern is not clearly the photo's
 *            page any more. A shadow or the exposure changes the light, not the pattern, so they don't
 *            count; a phone that drifted a lot meanwhile might. "Changed" only means: look again once
 *            detection is back (AutoCapture.confirmGone).
 *  clear   – … and nothing of the page is left there: its pattern is gone (a plain desk, a hand), or,
 *            for a page with almost no print, the area looks like its surroundings now (deskLike). The
 *            paper was taken away or covered. */
export function compareWithPhoto(ref, cur) {
  const none = { changed: false, clear: false };
  if (!ref || !cur || !(ref.page > 0)) return none;
  const light = lightChange(ref, cur);
  if (!light.darker && !light.brighter) return none;
  // The best match over the shifts and the page measured 5% smaller and larger: whatever is left of
  // the page there.
  let m = patternMatch(ref, cur);
  for (const pattern of cur.scaled || []) {
    if (patternSame(m)) break;
    const k = patternMatch(ref, { pattern });
    if (k && (!m || k.score > m.score)) m = k;
  }
  if (m && m.windows >= PAT_MIN_WINDOWS) {
    if (patternSame(m)) return none; // the same page under other light
    return { changed: true, clear: m.score <= PAT_GONE };
  }
  return { changed: true, clear: deskLike(ref, cur) };
}

/** True when the page area clearly differs from the photo (compareWithPhoto().changed). */
export function signatureChanged(ref, cur) {
  return compareWithPhoto(ref, cur).changed;
}

/** True when `cur` – measured at the page's CURRENT outline, found again where the photo was taken – is
 *  clearly a different page: its pattern, lined up by that outline, doesn't match the photo's
 *  (patternMatch < PAT_DIFFERENT). A page with almost no print can't tell: false. */
export function differentPage(ref, cur) {
  if (!ref || !cur) return false;
  const m = patternMatch(ref, cur, PAT_SHIFT_ALIGNED);
  return !!m && m.windows >= PAT_MIN_WINDOWS && m.compared >= PAT_MIN_WINDOWS && m.score < PAT_DIFFERENT;
}

/** Auto-capture state: recent detections, the hold timer (ring) and the "wait until the page moved
 *  or disappeared" rule after each capture. Times are performance.now() milliseconds. */
export class AutoCapture {
  constructor() {
    this.armed = true;
    this.disarmQuad = null;
    this.disarmedAt = -Infinity;
    this.ref = null;            // { quad, sig }: the page area when the photo was taken (see watch())
    this.gone = null;           // { at, since, clear, sameSince }: watch() saw that page area change while
                                //   live detection couldn't see (clear: nothing of the page was left there)
    this.confirmQuad = null;    // … and detection then found an outline where the photo was taken: the
                                //   view lines the page up with it and calls confirmGone()
    this.reset();
  }

  /** Forget recent detections (camera restarted, frame size changed). Keeps the armed state and
   *  what the last photo looked like. */
  reset() {
    this.confirmQuad = null;    // a newer result will ask again
    this.entries = [];
    this.last = null;           // latest detected quad (null if the latest result found nothing)
    this.lastSeenAt = -Infinity;
    this.lastResultAt = null;
    this.goneSince = null;
    this.stableSince = null;
    this.changeSince = null;
    this.clearSince = null;
    this.lastWatchAt = null;
  }

  arm() {
    this.armed = true;
    this.disarmQuad = null;
    this.ref = null;
    this.gone = null;
    this.confirmQuad = null;
  }

  /** Called at every capture (auto or manual): no auto-capture until the page moves or disappears.
   *  quad: the outline at that moment (null if none was shown: then the first outline found
   *  afterwards counts as this page). ref: { quad, sig } for watch(), or null. */
  disarm(quad, now, ref = null) {
    this.armed = false;
    this.disarmQuad = isQuad(quad) ? cloneQuad(quad) : null;
    this.ref = ref && ref.sig ? ref : null;
    this.disarmedAt = now;
    this.gone = null;
    this.reset();
  }

  /** Feed one detection result (a quad, or null for "no page") measured at `now` on a w×h frame. */
  add(quad, now, w, h) {
    const gap = this.lastResultAt !== null && now - this.lastResultAt > RESULT_GAP_MS;
    this.lastResultAt = now;
    if (isQuad(quad)) {
      this.last = quad;
      this.lastSeenAt = now;
      this.goneSince = null;
      this.entries.push({ t: now, quad });
      if (!this.armed) {
        // An outline in a frame taken while watch() saw the area changed: the page was there after all.
        if (this.gone && now >= this.gone.since && now <= this.gone.at) this.gone = null;
        const afterGone = !!this.gone && now > this.gone.at;
        if (!this.disarmQuad) {
          // Photo taken without an outline: this is most likely the same page (a new one would have
          // been noticed by the "no page" rule first), so it must move before the next photo – unless
          // watch() saw that area emptied meanwhile (there is no outline to line the page up with).
          if (afterGone && this.gone.clear) {
            this.arm();
          } else {
            this.disarmQuad = cloneQuad(quad);
            if (afterGone) this.gone = null;
          }
        } else if (quadDistance(quad, this.disarmQuad, w, h) > REARM_DISTANCE) {
          this.arm();
        } else if (afterGone) {
          this.confirmQuad = cloneQuad(quad); // the same place: a new page, or the photo's page?
        }
      }
    } else {
      this.last = null;
      // Only a continuous stretch of observed "no page" results counts as disappeared; a pause in
      // detection (saving, camera restart) starts a new stretch.
      if (this.goneSince === null || gap) this.goneSince = now;
      else if (!this.armed && now - this.goneSince >= LOST_MS) this.arm();
    }
    this.prune(now);
  }

  /** Feed one page-area signature (pageSignature() at ref.quad, see compareWithPhoto) taken at `now`
   *  – or a function that measures it, called only when it is needed. It is only looked at while live
   *  detection can't tell: during a batch save (frame checks wait behind it) or when detection hasn't
   *  found the outline for WATCH_STARVED_MS (watchActive). An outline found in a frame taken after the
   *  change began starts the change again: while detection still finds the page where the photo was
   *  taken, the page is there, whatever the light does to it. When the area has looked changed for
   *  about LOST_MS, that is remembered (gone) – with whether nothing of the page was left there for that
   *  long (clear) – for when detection is back: no page → the "no page" rule; an outline elsewhere → the
   *  move rule; an outline in the same place → confirmGone(). Runs on the main thread, so it also works
   *  while the engine is busy saving a batch page (the case it exists for).
   *  saving: a batch page is being saved. */
  watch(sig, now, { saving = false } = {}) {
    if (this.armed || !this.ref || (this.gone && this.gone.clear)) return;
    const gap = this.lastWatchAt !== null && now - this.lastWatchAt > WATCH_GAP_MS;
    this.lastWatchAt = now;
    if (!this.watchActive(now, saving)) {
      this.changeSince = null; // live detection decides; a change must start again after it
      this.clearSince = null;
      return;
    }
    const s = typeof sig === 'function' ? sig() : sig;
    const c = s ? compareWithPhoto(this.ref.sig, s) : null;
    if (!c || !c.changed) {
      this.changeSince = null;
      this.clearSince = null;
      return;
    }
    if (this.changeSince === null || gap || this.lastSeenAt >= this.changeSince) this.changeSince = now;
    if (!c.clear) this.clearSince = null;
    else if (this.clearSince === null || gap || this.lastSeenAt >= this.clearSince) this.clearSince = now;
    if (now - this.changeSince < WATCH_CHANGED_MS) return;
    const clear = this.clearSince !== null && now - this.clearSince >= WATCH_CHANGED_MS;
    if (!this.gone) {
      this.gone = { at: now, since: this.changeSince, clear, sameSince: null };
    } else if (clear && !this.gone.clear) {
      this.gone.clear = true;
      this.gone.at = now; // an outline in a frame taken before this still cancels it (see add())
    }
  }

  /** After watch() saw the page area change, detection found an outline where the photo was taken
   *  (confirmQuad). sig: pageSignature() of the frame that outline was found in, measured at that
   *  outline and comparable with the photo's (pageSignature(frame, confirmQuad, ref.sig)), so the page
   *  is lined up even if the phone moved a little. now: when that frame was taken.
   *  - A different page there (differentPage): a new page was put down – arm.
   *  - The photo's page (or one that can't tell), and nothing of it was left there for a while (clear):
   *    it was taken away and put back, or an identical page was put down – arm.
   *  - The photo's page, which never quite went away (a shadow, the exposure, a phone that drifted):
   *    keep looking for CONFIRM_SAME_MS – it may still be lifted away and replaced – then it never left. */
  confirmGone(sig, now) {
    if (this.armed || !this.gone || !this.confirmQuad) return;
    this.confirmQuad = null;
    if (!sig || !this.ref) return; // the next result asks again
    if (this.gone.clear || differentPage(this.ref.sig, sig)) {
      this.arm();
      return;
    }
    if (this.gone.sameSince === null) this.gone.sameSince = now;
    else if (now - this.gone.sameSince >= CONFIRM_SAME_MS) this.gone = null; // the photo's page stayed
  }

  /** Should watch() look at the page area? Only while live detection can't tell: a batch page is being
   *  saved (frame checks wait behind it), or detection hasn't found the outline for WATCH_STARVED_MS
   *  (no answers at all, or "no page" – which the "no page" rule also counts). While it keeps finding
   *  the outline, the page is there. */
  watchActive(now, saving = false) {
    return saving || now - this.lastSeenAt > WATCH_STARVED_MS;
  }

  prune(now) {
    const from = now - STABLE_WINDOW_MS;
    while (this.entries.length && this.entries[0].t < from) this.entries.shift();
  }

  /** { stable, reason, area, mean, progress 0..1 }. progress reaches 1 → take the photo.
   *  enabled=false (auto off, busy) keeps the ring empty. */
  evaluate(now, w, h, enabled) {
    this.prune(now);
    const seen = now - this.lastSeenAt <= STABLE_RECENT_MS;
    const m = seen ? measureStability(this.entries, w, h) : { stable: false, reason: 'none' };
    if (enabled && this.armed && m.stable) {
      if (this.stableSince === null) this.stableSince = now;
    } else {
      this.stableSince = null;
    }
    const progress = this.stableSince === null ? 0 : Math.min(1, Math.max(0, (now - this.stableSince) / HOLD_MS));
    return { stable: m.stable, reason: m.reason, area: m.area, mean: m.mean, progress };
  }
}

/** Smooths detected corners for display: EMA when the new quad is close, snap when it is far, a
 *  short glide between detections, fade out after LOST_MS without a detection. */
export class QuadSmoother {
  constructor() {
    this.reset();
  }

  reset() {
    this.target = null;   // filtered detection (normalized frame coordinates)
    this.shown = null;    // what is drawn now (glides towards target)
    this.alpha = 0;       // outline opacity 0..1
    this.lastSeen = -Infinity;
  }

  push(quad, now, w, h) {
    if (!isQuad(quad)) return;
    const fresh = !this.target || now - this.lastSeen > LOST_MS;
    if (fresh || quadDistance(quad, this.target, w, h) > SNAP_DISTANCE) {
      this.target = cloneQuad(quad);
      this.shown = cloneQuad(quad); // snap: never glide across the screen to a different page
    } else {
      this.target = lerpQuad(this.target, quad, EMA_WEIGHT);
      if (!this.shown) this.shown = cloneQuad(this.target);
    }
    this.lastSeen = now;
  }

  /** Advance the animation by dt ms. Returns true if the drawing changed. */
  step(now, dt) {
    const visible = !!this.target && now - this.lastSeen <= LOST_MS;
    const before = this.alpha;
    this.alpha += ((visible ? 1 : 0) - this.alpha) * (1 - Math.exp(-dt / FADE_MS));
    if (!visible && this.alpha < 0.02) {
      const hadSomething = before > 0 || !!this.target;
      this.reset();
      return hadSomething;
    }
    let moved = false;
    if (this.shown && this.target) {
      const next = lerpQuad(this.shown, this.target, 1 - Math.exp(-dt / GLIDE_MS));
      moved = quadDistance(next, this.shown) > 1e-4;
      this.shown = next;
    }
    return moved || Math.abs(this.alpha - before) > 1e-3;
  }
}

/** Does the segment a→b ([x, y] points) cross or touch the box { x0, y0, x1, y1 }? (Liang–Barsky) */
export function segmentHitsBox(a, b, box) {
  let t0 = 0;
  let t1 = 1;
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const clip = (p, q) => {
    if (p === 0) return q >= 0; // parallel to this side: inside or out
    const t = q / p;
    if (p < 0) {
      if (t > t1) return false;
      if (t > t0) t0 = t;
    } else {
      if (t < t0) return false;
      if (t < t1) t1 = t;
    }
    return true;
  };
  return clip(-dx, a[0] - box.x0) && clip(dx, box.x1 - a[0]) && clip(-dy, a[1] - box.y0) && clip(dy, box.y1 - a[1]) && t0 <= t1;
}

function svgEl(tag, attrs) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

function closeBitmap(bitmap) {
  if (!bitmap || typeof bitmap.close !== 'function') return;
  try { bitmap.close(); } catch (e) { /* already closed */ }
}

// ---------------------------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------------------------

export function createView(root, app) {
  const { camera, cv, pages, importer, ui, images, db } = app.services;
  const { el, icon } = ui;

  // ---------------------------------------------------------------- DOM (built once, reused)
  root.classList.add('cam-screen');

  const video = el('video', {
    class: 'cam-video',
    autoplay: true,
    muted: true,
    playsinline: true,
    'webkit-playsinline': true,
    disablepictureinpicture: true,
    disableremoteplayback: true,
    'aria-hidden': 'true',
  });
  video.muted = true;      // the attribute alone doesn't mute a video element made in JS
  video.playsInline = true;
  const overlay = el('canvas', { class: 'cam-overlay', 'aria-hidden': 'true' });
  const ctx = overlay.getContext('2d');
  const flashEl = el('div', { class: 'cam-flash', 'aria-hidden': 'true' });
  const startingEl = el('div', { class: 'cam-starting', hidden: true },
    el('div', { class: 'spinner cam-spinner', 'aria-hidden': 'true' }));
  // Just above the bottom bar, out of the way of the page outline; toasts go above it (ui.js).
  const hintEl = el('div', { class: 'cam-hint', role: 'status', 'aria-live': 'polite', 'data-toast-above': '' });
  const stage = el('div', { class: 'cam-stage' }, video, overlay, startingEl, hintEl, flashEl);

  // Top bar: close, flashlight (only if the camera has one), Auto, Single / Batch.
  const closeBtn = el('button', { type: 'button', class: 'cam-btn', 'aria-label': 'Close camera', on: { click: () => finish() } }, icon('x'));
  const torchBtn = el('button', {
    type: 'button', class: 'cam-btn cam-torch', 'aria-label': 'Flashlight', 'aria-pressed': 'false', hidden: true,
    on: { click: onTorchTap },
  }, icon('flash-off'));
  torchBtn.dataset.icon = 'flash-off';
  const autoBtn = el('button', {
    type: 'button', class: 'cam-pill', 'aria-label': 'Auto-capture', 'aria-pressed': 'true',
    on: { click: onAutoTap },
  }, icon('auto'), el('span', { class: 'cam-pill-label', text: 'Auto' }));
  const singleBtn = el('button', { type: 'button', text: 'Single', 'aria-pressed': 'true', on: { click: () => setCaptureMode('single') } });
  const batchBtn = el('button', { type: 'button', text: 'Batch', 'aria-pressed': 'false', on: { click: () => setCaptureMode('batch') } });
  const modeGroup = el('div', { class: 'cam-seg', role: 'group', 'aria-label': 'After each photo' }, singleBtn, batchBtn);
  const topBar = el('header', { class: 'cam-top' },
    closeBtn, torchBtn, el('div', { class: 'cam-spacer' }), autoBtn, modeGroup);

  // Bottom bar: Add photos (retake: Photos) · shutter (with the auto-capture ring) · stack thumbnail +
  // count + Done.
  const ringFill = svgEl('circle', {
    cx: '44', cy: '44', r: String(RING_R),
    'stroke-dasharray': RING_C.toFixed(2), 'stroke-dashoffset': RING_C.toFixed(2),
  });
  const ring = svgEl('svg', { class: 'cam-ring', viewBox: '0 0 88 88', 'aria-hidden': 'true', focusable: 'false' });
  ring.appendChild(ringFill);
  const shutter = el('button', {
    type: 'button', class: 'cam-shutter', 'aria-label': 'Take photo',
    on: { click: () => capture('manual') },
  }, ring, el('span', { class: 'cam-shutter-inner' }));
  const photosLabel = el('span', { text: 'Add photos' }); // same words as Home ("Add photos")
  const photosBtn = el('button', {
    type: 'button', class: 'cam-side-btn', 'aria-label': 'Add photos',
    on: { click: onPhotosTap },
  }, icon('photos'), photosLabel);
  const thumbCanvas = el('canvas', { class: 'cam-thumb', width: '84', height: '112', 'aria-hidden': 'true' }); // 42×56 CSS px at 2×
  const countEl = el('span', { class: 'badge cam-count', 'aria-hidden': 'true', text: '0' });
  const doneLabel = el('span', { class: 'cam-done-label', text: 'Done' });
  const doneBtn = el('button', {
    type: 'button', class: 'cam-side-btn cam-done', 'aria-label': 'Done', hidden: true,
    on: { click: () => finish() },
  }, el('span', { class: 'cam-stack' }, thumbCanvas, countEl), doneLabel);
  const bottomBar = el('footer', { class: 'cam-bottom' },
    el('div', { class: 'cam-side cam-side-left' }, photosBtn),
    shutter,
    el('div', { class: 'cam-side cam-side-right' }, doneBtn));

  // Full-screen help panel for camera problems (permission denied, busy, …).
  const panelTitle = el('h2', { class: 'cam-panel-title', id: 'cam-panel-title', tabindex: '-1' });
  const panelText = el('p', { class: 'cam-panel-text' });
  const panelHelp = el('div', { class: 'cam-panel-help' });
  // "Still blocked…" after a retry that didn't help. Always in the page (only its text comes and
  // goes), so VoiceOver announces the new line.
  const panelStill = el('div', { class: 'cam-panel-still', role: 'status', 'aria-live': 'polite' });
  const retryBtn = el('button', { type: 'button', class: 'btn btn-wide', text: 'Try again', on: { click: onRetryTap } });
  const panelPhotosBtn = el('button', { type: 'button', class: 'btn btn-secondary btn-wide', on: { click: onPhotosTap } },
    icon('photos'), 'Choose from Photos');
  const panel = el('div', { class: 'cam-panel', hidden: true, role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'cam-panel-title' },
    el('div', { class: 'cam-panel-top' },
      el('button', { type: 'button', class: 'cam-btn', 'aria-label': 'Close camera', on: { click: () => finish() } }, icon('x'))),
    el('div', { class: 'cam-panel-body' },
      el('div', { class: 'cam-panel-inner' },
        el('div', { class: 'cam-panel-icon', 'aria-hidden': 'true' }, icon('camera')),
        panelTitle, panelText, panelHelp, panelStill,
        el('div', { class: 'cam-panel-actions' }, retryBtn, panelPhotosBtn))));

  root.replaceChildren(topBar, stage, bottomBar, panel);
  flashEl.addEventListener('animationend', () => flashEl.classList.remove('cam-flash-go'));
  root.addEventListener('pointerdown', onAnyPointerDown, { passive: true });
  // Ghost taps: a quick second tap on the previous screen's button (Filters "Save", the corner
  // editor's Back) can land on the shutter, X, Done or Batch in the same place. app.js ignores taps
  // for a moment after every screen switch; the camera ignores them a little longer, because on a
  // fast phone the camera can be running before that guard ends. Keyboard (detail 0) and code clicks
  // always go through.
  root.addEventListener('click', (e) => {
    if (!e.isTrusted || e.detail === 0) return;
    if (performance.now() - st.enteredAt < ENTER_TAP_GUARD_MS) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);

  // ---------------------------------------------------------------- state
  let active = false;
  let visit = 0;        // bumped by enter() and leave(); async work from an older visit stops
  let session = null;   // one camera visit (fresh enter); survives trips to the crop screen
  const tracker = new AutoCapture();
  const smoother = new QuadSmoother();
  const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(() => sizeOverlay()) : null;
  const st = {
    cameraOn: false, starting: false, startToken: 0,
    torchAvailable: false, torchOn: false,
    loopId: 0, loopToken: 0, lastTick: 0,
    detecting: false, detectId: 0, detectSentAt: 0, nextDetectAt: 0,
    cvReady: false, cvWarming: false, cvRetryAt: 0, cvErrors: 0,
    capturing: false, capturePromise: null,
    picking: false, pickToken: 0, importing: false, finishing: false,
    blocked: null,        // camera error code while the help panel is shown
    lastBlocked: null,    // … and the one before (cleared once the camera starts): "Still blocked"
    checking: false, checkingSince: 0, // "Try again" is showing "Checking…"
    resumeOnShow: false,  // restart the camera when the app comes back to the foreground
    lostAt: [],           // times the camera stopped by itself (limits automatic restarts)
    boxW: 0, boxH: 0, dpr: 1, vw: 0, vh: 0, dirty: true, holding: false, lastEval: null,
    hintText: null, hintOverride: '', hintOverrideUntil: 0, ringShown: -1,
    hintSmall: false, hintSmallUntil: 0, hintCheckAt: -Infinity, hintBox: null, // see updateHintSize()
    held: null, heldTimer: 0,
    wakeRelease: null, wakePending: false, lastActivity: 0,
    enteredAt: -Infinity, // for the ghost-tap guard
    watchFrom: 0, lastWatchAt: -Infinity, // page-area watch after a photo (see tracker.watch)
    captureSeq: 0,        // counts photos (auto and manual)
    captureFails: 0,      // photos that couldn't be taken, one after another (see captureFailed)
    lastShotSaved: false, savedAt: -Infinity, // the latest photo became a page (and when)
  };

  // ---------------------------------------------------------------- settings
  function autoOn() {
    return app.settings.get('autoCapture', true) !== false;
  }
  function batchMode() {
    return !!session && session.mode !== 'retake' && app.settings.get('captureMode', 'single') === 'batch';
  }
  function storageFull(err) {
    if (typeof db.isStorageFull === 'function') return db.isStorageFull(err);
    return !!err && err.name === 'QuotaExceededError';
  }
  function storageFullText() {
    return db.STORAGE_FULL_MESSAGE ||
      'There isn\'t enough free space on this iPhone to save. Free up some space (or delete old scans), then try again.';
  }
  function inSafariTab() {
    try {
      return !!(window.PWA && typeof window.PWA.isIOSBrowserTab === 'function' && window.PWA.isIOSBrowserTab());
    } catch (e) {
      return false;
    }
  }

  // ---------------------------------------------------------------- enter / leave
  function enter(params, info) {
    params = params || {};
    info = info || {};
    if (active) leave(); // never run two visits at once
    active = true;
    visit++;
    st.enteredAt = performance.now();
    releaseHeld(); // whatever the crop screen did with the last photo, it's finished with it now
    const returning = !!info.returning && !!session;
    if (!returning) startSession(params);
    hidePanel();
    st.hintOverride = '';
    updateControls();
    sizeOverlay();
    if (resizeObserver) resizeObserver.observe(overlay);
    else window.addEventListener('resize', sizeOverlay);
    document.addEventListener('visibilitychange', onVisibility);
    noteActivity(); // normally runs inside the tap that opened the camera, so the wake lock is allowed
    // Back from the filter screen after saving; `params.saved` covers app.popTo() replacing the top
    // screen with this one when the camera was not in the stack any more.
    const result = returning ? info.result : (params.saved ? params : null);
    if (result && result.saved) {
      handleSaved(session, result);
    } else if (returning) {
      // Back from the corner editor without saving: nothing was kept, so the same page may be taken again.
      tracker.arm();
    }
    startCamera();
  }

  function leave() {
    if (!active) return;
    active = false;
    visit++;
    stopCamera(); // stops the detection loop, the tracks and the flashlight
    document.removeEventListener('visibilitychange', onVisibility);
    if (resizeObserver) resizeObserver.disconnect();
    else window.removeEventListener('resize', sizeOverlay);
    releaseWakeLock();
    st.capturing = false;
    st.capturePromise = null;
    st.picking = false;
    st.importing = false;
    st.finishing = false;
    st.resumeOnShow = false;
    shutter.removeAttribute('aria-busy');
    // Free the overlay's pixels while other screens are shown; enter() sizes it again.
    overlay.width = 0;
    overlay.height = 0;
    st.boxW = 0;
    st.boxH = 0;
    // NOT closed here: the photo held for the crop screen, and batch saves still running.
  }

  function startSession(params) {
    const mode = params.mode === 'retake' ? 'retake' : 'new';
    session = {
      docId: params.docId || null,
      mode,
      pageId: mode === 'retake' ? params.pageId || null : null,
      // Opened from the document screen (its "Scan" button): Done goes back to it instead of opening a copy.
      fromDocument: !!params.docId && mode !== 'retake' && app.has('document'),
      added: 0,       // pages saved during this visit
      docPages: 0,    // pages in the document, for the counter
      pending: 0,     // batch photos waiting to be saved
      shots: 0,       // photos taken; keeps the newest thumbnail on top
      lastPage: null,
      queue: Promise.resolve(), // batch saves run one after another on this chain (it never rejects)
      failedInRow: 0, // batch saves that failed one after another (limits automatic retakes)
      torchWanted: false,
    };
    tracker.arm();
    tracker.reset();
    smoother.reset();
    st.lostAt = [];
    st.captureFails = 0;
    st.lastShotSaved = false;
    st.savedAt = -Infinity;
    clearThumb();
    if (session.docId) loadDocCount(session);
  }

  // ---------------------------------------------------------------- camera start / stop
  async function startCamera() {
    if (!active || st.picking || st.importing || st.finishing) return;
    if (document.visibilityState === 'hidden') {
      st.resumeOnShow = true;
      return;
    }
    const token = ++st.startToken;
    st.cameraOn = false;
    st.starting = true;
    startingEl.hidden = false;
    setHint('Starting camera…');
    updateTorchButton();
    let info;
    try {
      info = await camera.start(video);
    } catch (err) {
      if (token !== st.startToken) return; // stopped or restarted meanwhile
      const code = (err && err.code) || 'unknown';
      if (code !== 'aborted') {
        // After Try again, "Checking…" stays for a moment even when the answer is instant (it is,
        // after "Don't Allow"), so the tap visibly did something.
        const wait = st.checking ? CHECKING_MIN_MS - (performance.now() - st.checkingSince) : 0;
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        if (token !== st.startToken) return;
      }
      st.starting = false;
      startingEl.hidden = true;
      if (code === 'aborted') {
        endChecking();
        return;
      }
      console.warn('The camera did not start:', err);
      showPanel(code);
      return;
    }
    if (token !== st.startToken) return; // stopCamera() already stopped this stream
    st.starting = false;
    startingEl.hidden = true;
    st.cameraOn = true;
    st.torchAvailable = !!(info && info.torch);
    st.torchOn = false;
    st.vw = video.videoWidth;
    st.vh = video.videoHeight;
    st.watchFrom = performance.now() + WATCH_SETTLE_MS; // the first frames can be too dark or bright
    st.lastBlocked = null;
    st.captureFails = 0; // a fresh stream: failed photos before it don't count any more
    tracker.reset();
    smoother.reset();
    hidePanel();
    endChecking();
    sizeOverlay();
    updateTorchButton();
    if (st.torchAvailable && session && session.torchWanted) applyTorch(true);
    startLoop();
  }

  function stopCamera() {
    st.startToken++; // a start() still in flight is ignored (camera.stop() also aborts it)
    stopLoop();
    st.cameraOn = false;
    st.starting = false;
    st.torchOn = false;
    startingEl.hidden = true;
    endChecking();
    camera.stop();
    updateTorchButton();
  }

  /** Called from the loop when the stream ended without us stopping it (another app took the camera,
   *  a phone call, …). Restart automatically a couple of times, then show the help panel. */
  function onCameraLost() {
    stopCamera();
    const now = Date.now();
    st.lostAt = st.lostAt.filter((t) => now - t < 20000);
    st.lostAt.push(now);
    if (document.visibilityState === 'hidden') {
      st.resumeOnShow = true;
      return;
    }
    if (st.lostAt.length <= 2) startCamera();
    else showPanel('unknown');
  }

  function onVisibility() {
    if (!active) return;
    if (document.visibilityState === 'hidden') {
      // iPhone suspends the camera in the background anyway; stopping it frees it for other apps and
      // switches the flashlight off. It restarts when the app comes back.
      if (st.cameraOn || st.starting) {
        stopCamera();
        st.resumeOnShow = true;
      }
      return;
    }
    // Back in the foreground. Also retry after "busy"/"blocked": the user may have fixed it meanwhile.
    const retryBlocked = st.blocked === 'busy' || st.blocked === 'denied';
    if (!st.resumeOnShow && !retryBlocked) return;
    st.resumeOnShow = false;
    if (st.picking || st.importing || st.finishing) return;
    if (st.blocked) hidePanel();
    startCamera();
  }

  function onAnyPointerDown() {
    noteActivity();
    if (st.picking && !st.importing) {
      // Taps reach the page, so the photo picker is closed even if its "cancel" was never reported.
      // (Files that still arrive later are imported normally.)
      st.picking = false;
      resumeCamera();
    }
    if (st.cameraOn && video.paused) {
      // A paused preview (rare autoplay hiccup) can only be restarted from a tap.
      try {
        const p = video.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (e) { /* ignore */ }
    }
  }

  function resumeCamera() {
    if (!active || st.picking || st.importing || st.finishing) return;
    if (st.blocked) return; // the help panel stays until "Try again"
    if (st.cameraOn || st.starting) return; // already back (e.g. a tap restarted it)
    startCamera();
  }

  // ---------------------------------------------------------------- flashlight / toggles
  function onTorchTap() {
    noteActivity();
    if (!st.cameraOn || !st.torchAvailable) return;
    const want = !st.torchOn;
    session.torchWanted = want; // remembered for this visit (re-applied after returning from crop)
    applyTorch(want);
  }

  function applyTorch(want) {
    const token = st.startToken;
    Promise.resolve()
      .then(() => camera.setTorch(want))
      .then((on) => {
        if (token !== st.startToken || !st.cameraOn) return;
        st.torchOn = !!on;
        updateTorchButton();
        if (want && !on) flashHint('The flashlight didn\'t turn on');
      }, () => {});
  }

  function updateTorchButton() {
    torchBtn.hidden = !st.torchAvailable;
    torchBtn.disabled = !st.cameraOn;
    torchBtn.setAttribute('aria-pressed', String(!!st.torchOn));
    const name = st.torchOn ? 'flash' : 'flash-off';
    if (torchBtn.dataset.icon !== name) {
      torchBtn.dataset.icon = name;
      torchBtn.replaceChildren(icon(name));
    }
  }

  function onAutoTap() {
    noteActivity();
    const on = !autoOn();
    app.settings.set('autoCapture', on);
    updateControls();
    flashHint(on ? 'Auto-capture on' : 'Auto-capture off');
  }

  function setCaptureMode(mode) {
    noteActivity();
    if (!session || session.mode === 'retake') return;
    if (app.settings.get('captureMode', 'single') === mode) return;
    app.settings.set('captureMode', mode);
    updateControls();
    flashHint(mode === 'batch' ? 'Batch: keep shooting, fix pages later' : 'Single: check each page');
  }

  function updateControls() {
    autoBtn.setAttribute('aria-pressed', String(autoOn()));
    const batch = batchMode();
    singleBtn.setAttribute('aria-pressed', String(!batch));
    batchBtn.setAttribute('aria-pressed', String(batch));
    const retake = !session || session.mode === 'retake';
    modeGroup.hidden = retake;
    // Retake replaces the page with one photo, so "Add photos" would be the wrong promise there.
    photosLabel.textContent = retake ? 'Photos' : 'Add photos';
    photosBtn.setAttribute('aria-label', retake ? 'Choose a photo instead' : 'Add photos');
    updateTorchButton();
    updateStack();
  }

  // ---------------------------------------------------------------- capture
  function capture(trigger) {
    if (!active || !session || st.capturing || st.finishing || st.picking || st.importing || !st.cameraOn) return;
    if (batchMode() && session.pending >= MAX_PENDING_SAVES) {
      if (trigger === 'manual') flashHint('Saving… one moment');
      return;
    }
    const p = runCapture(session, visit, batchMode(), trigger);
    st.capturePromise = p;
    const clear = () => { if (st.capturePromise === p) st.capturePromise = null; };
    p.then(clear, clear);
  }

  async function runCapture(s, v, batch, trigger) {
    noteActivity();
    st.capturing = true;
    st.captureSeq++;
    st.lastShotSaved = false;
    shutter.setAttribute('aria-busy', 'true'); // instant feedback: the shutter dims while we wait
    disarmTracker();
    setRing(0);
    setHint('Capturing…');

    let bitmap;
    try {
      bitmap = await camera.capture({ fullRes: app.settings.get('fullResCapture', true) !== false });
    } catch (err) {
      console.warn('Taking the photo failed:', err);
      if (v === visit) {
        endCapture();
        captureFailed(trigger);
      }
      return;
    }
    if (v === visit) st.captureFails = 0;
    if (v !== visit || s !== session) { // the user left meanwhile
      closeBitmap(bitmap);
      return;
    }
    // Flash when the photo has really been taken (a full-resolution photo can take up to a second on
    // iPhone), so people know when they can move the phone.
    playFlash();
    // takePhoto may switch the flashlight off for a moment (camera.js turns it back on): don't take
    // that darkness for the page being taken away.
    const torch = st.torchOn || (s && s.torchWanted);
    st.watchFrom = Math.max(st.watchFrom, performance.now() + (torch ? WATCH_SETTLE_MS : WATCH_SETTLE_SHORT_MS));

    if (batch) {
      endCapture();
      enqueueSave(s, bitmap); // finds corners + saves in the background; the user keeps shooting
      return;
    }

    // Single page or retake: find the corners now and open the corner editor – unless X was tapped
    // while the photo was being taken (finish() is waiting for us): then just drop the photo.
    if (!st.finishing) {
      if (s.pending > 0) await s.queue; // a batch save from before a mode switch: wait for the document id
    }
    const corners = st.finishing ? null : await findCorners(bitmap, CORNERS_WAIT_MS);
    if (v !== visit || s !== session || st.finishing) {
      closeBitmap(bitmap);
      if (v === visit) endCapture();
      return;
    }
    endCapture();
    holdBitmap(bitmap);
    app.navigate('crop', {
      flow: s.mode === 'retake' ? 'retake' : 'new',
      docId: s.docId,
      pageId: s.mode === 'retake' ? s.pageId : undefined,
      bitmap,
      corners,
    });
  }

  function endCapture() {
    st.capturing = false;
    shutter.removeAttribute('aria-busy');
  }

  /** The photo couldn't be taken (nothing was kept). After the first failure in a row auto-capture
   *  may take the page again by itself; after the second it waits until the page moves or goes away
   *  (or the round button is tapped), so a camera that keeps failing doesn't keep firing and
   *  complaining every second. */
  function captureFailed(trigger) {
    if (document.visibilityState === 'hidden' || !st.cameraOn || !camera.isRunning()) {
      // The camera was stopped meanwhile (the app went to the background, a call): not a failure of
      // its own. Once it is back, auto-capture may take this page.
      tracker.arm();
      return;
    }
    st.captureFails++;
    if (st.captureFails === 1) {
      tracker.arm(); // the same page may be taken again
      ui.toast('Couldn\'t take the photo. Try again.');
      return;
    }
    // Auto-capture stays disarmed (since the photo) until the page moves or goes away. Say so once
    // for the automatic attempts, and every time the round button itself didn't work.
    if (st.captureFails === 2 || trigger === 'manual') {
      ui.toast('Still couldn\'t take the photo. Tap the round button to try again. If that doesn\'t help, ' +
        'close Scanner completely and open it again.', { duration: 8000 });
    }
  }

  /** Every photo (auto or manual) disarms auto-capture until its page is gone. Remembers the outline
   *  and how the page area looks – its brightness next to its surroundings and its pattern (the middle
   *  of the frame if no outline is shown) – so tracker.watch() can tell when that page was taken away,
   *  even while the engine is busy. */
  function disarmTracker() {
    const quad = tracker.last || smoother.target;
    const refQuad = isQuad(quad) ? cloneQuad(quad) : CENTER_QUAD;
    const frame = st.cameraOn ? camera.frameForDetection(DETECT_FRAME_SIDE) : null;
    const sig = pageSignature(frame, refQuad);
    tracker.disarm(quad, performance.now(), sig ? { quad: refQuad, sig } : null);
  }

  /** Page corners in a still photo; the whole photo if none are found (never throws). waitMs: give
   *  up after this long (visible time) – e.g. while the engine is still starting – and use the whole
   *  photo; the corner editor's Auto button can look again. */
  async function findCorners(bitmap, waitMs = 0) {
    try {
      const job = cv.detectImage(bitmap); // takes its own small copy at once, so `bitmap` may be closed later
      const r = await (waitMs > 0 ? withTimeout(job, waitMs, { message: 'Finding the corners took too long' }) : job);
      if (r && isQuad(r.corners)) return cloneQuad(r.corners);
    } catch (err) {
      console.warn('Finding the page corners failed:', err);
    }
    return cloneQuad(FULL_CORNERS);
  }

  function playFlash() {
    flashEl.classList.remove('cam-flash-go');
    void flashEl.offsetWidth; // restart the CSS animation
    flashEl.classList.add('cam-flash-go');
  }

  /** Keep the photo handed to the crop screen until that flow is over. It ends either by coming back
   *  here (enter() closes it) or somewhere else (retake saves pop to the page screen, Home, …): then
   *  the camera is no longer in the stack and nobody can use the photo any more. */
  function holdBitmap(bitmap) {
    releaseHeld();
    st.held = bitmap;
    st.heldTimer = setInterval(() => {
      if (!app.has('camera')) releaseHeld();
    }, HELD_CHECK_MS);
  }

  function releaseHeld() {
    if (st.heldTimer) {
      clearInterval(st.heldTimer);
      st.heldTimer = 0;
    }
    if (st.held) {
      closeBitmap(st.held);
      st.held = null;
    }
  }

  // ---------------------------------------------------------------- batch saving
  function enqueueSave(s, bitmap) {
    s.pending++;
    const shot = ++s.shots;
    const seq = st.captureSeq; // this photo; a newer photo has a higher number
    drawThumb(bitmap); // instant feedback; replaced by the cropped page once it is saved
    updateStack();
    setHint('Saving…');
    const job = async () => {
      let saved = false;
      try {
        const corners = await findCorners(bitmap);
        const result = await pages.createPageFromBitmap({ docId: s.docId, bitmap, corners });
        const doc = result && result.doc;
        const page = result && result.page;
        if (doc && doc.id) s.docId = doc.id; // the first page creates the document
        s.docPages = doc && Array.isArray(doc.pageIds) ? doc.pageIds.length : Math.max(s.docPages, s.added) + 1;
        s.added++;
        s.failedInRow = 0;
        if (page) s.lastPage = page;
        saved = true;
        if (seq === st.captureSeq && s === session) {
          st.lastShotSaved = true; // now "Move to the next page" is right
          st.savedAt = performance.now();
        }
        if (page && shot === s.shots) showPageThumb(s, page, shot);
      } catch (err) {
        console.error('Saving a page failed:', err);
        const full = storageFull(err);
        s.failedInRow++;
        ui.toast(full ? storageFullText() : 'Couldn\'t save a page. Try again.', { duration: full ? 6000 : 4000 });
        // Nothing was kept, so auto-capture may take this page again – if no photo was taken since,
        // and not when the iPhone is full or the retake failed too (no endless retries).
        if (!full && s.failedInRow < 2 && seq === st.captureSeq && s === session) tracker.arm();
      } finally {
        closeBitmap(bitmap);
        s.pending--;
        if (!saved && shot === s.shots && s.lastPage) showPageThumb(s, s.lastPage, shot);
        if (s === session) updateStack();
      }
    };
    s.queue = s.queue.then(job, job);
  }

  function updateStack() {
    const s = session;
    const show = !!s && s.mode !== 'retake' && (s.added > 0 || s.pending > 0);
    doneBtn.hidden = !show;
    if (!show) return;
    const count = Math.max(s.docPages, s.added) + s.pending;
    const saving = s.pending > 0;
    countEl.textContent = String(count);
    doneLabel.textContent = saving ? 'Saving…' : 'Done';
    doneBtn.classList.toggle('cam-is-saving', saving);
    doneBtn.setAttribute('aria-label', (saving ? 'Saving. ' : '') + 'Done, ' + count + (count === 1 ? ' page' : ' pages'));
  }

  function clearThumb() {
    const g = thumbCanvas.getContext('2d');
    if (!g) return;
    g.fillStyle = '#1c1c1e';
    g.fillRect(0, 0, thumbCanvas.width, thumbCanvas.height);
  }

  function drawThumb(src) {
    const g = thumbCanvas.getContext('2d');
    if (!g || !src) return;
    const W = thumbCanvas.width;
    const H = thumbCanvas.height;
    const sw = src.width;
    const sh = src.height;
    g.fillStyle = '#1c1c1e';
    g.fillRect(0, 0, W, H);
    if (!(sw > 0 && sh > 0)) return;
    const scale = Math.max(W / sw, H / sh); // cover
    const dw = sw * scale;
    const dh = sh * scale;
    try {
      g.drawImage(src, (W - dw) / 2, (H - dh) / 2, dw, dh);
    } catch (e) { /* closed bitmap: keep the plain background */ }
  }

  async function showPageThumb(s, page, shot) {
    let bmp = null;
    try {
      const blob = await pages.getThumbBlob(page);
      if (!blob) return;
      bmp = await createImageBitmap(blob);
      if (s === session && shot === s.shots) drawThumb(bmp);
    } catch (err) {
      /* the thumbnail is only decoration */
    } finally {
      closeBitmap(bmp);
    }
  }

  function loadDocCount(s) {
    Promise.resolve()
      .then(() => db.getDoc(s.docId))
      .then((doc) => {
        if (doc && Array.isArray(doc.pageIds) && s.added === 0 && s.docPages === 0) {
          s.docPages = doc.pageIds.length;
          if (s === session) updateStack();
        }
      })
      .catch(() => {});
  }

  /** Back from the filter screen with { saved: true, docId, pageId }. */
  async function handleSaved(s, result) {
    if (result.docId) s.docId = result.docId;
    s.added++;
    const shot = ++s.shots; // an older batch thumbnail must not cover this page's
    st.lastShotSaved = true; // the photo from the corner editor is a page now
    st.savedAt = performance.now();
    updateStack();
    let number = 0;
    try {
      const doc = s.docId ? await db.getDoc(s.docId) : null;
      if (doc && Array.isArray(doc.pageIds)) {
        s.docPages = doc.pageIds.length;
        const i = result.pageId ? doc.pageIds.indexOf(result.pageId) : -1;
        number = i >= 0 ? i + 1 : doc.pageIds.length;
      }
    } catch (err) { /* the toast works without the number */ }
    if (s !== session) return;
    ui.toast(number ? 'Page ' + number + ' added' : 'Page added', { duration: 2500 });
    updateStack();
    if (!result.pageId) return;
    try {
      const page = await db.getPage(result.pageId);
      if (page && s === session) {
        s.lastPage = page;
        showPageThumb(s, page, shot);
      }
    } catch (err) { /* decoration only */ }
  }

  // ---------------------------------------------------------------- Add photos (photo library)
  function onPhotosTap() {
    if (!active || !session || st.importing || st.finishing || st.capturing) return;
    let picking;
    try {
      picking = importer.pickImages(); // must be the first thing in the tap or iPhone blocks the picker
    } catch (err) {
      console.error('Opening Photos failed:', err);
      ui.toast('Couldn\'t open your photos. Try again.'); // the same words as Home
      return;
    }
    noteActivity(); // also inside the tap: keeps the screen on during a long import
    const token = ++st.pickToken;
    const v = visit;
    const s = session;
    st.picking = true;
    stopCamera(); // frees the camera (the picker can open it) and memory while choosing
    setHint('');
    Promise.resolve(picking).then(
      (files) => {
        if (token === st.pickToken) onPicked(v, s, Array.from(files || []));
      },
      (err) => {
        console.error('Opening Photos failed:', err);
        if (token !== st.pickToken) return;
        if (v === visit) ui.toast('Couldn\'t open your photos. Try again.'); // the same words as Home
        onPicked(v, s, []);
      });
  }

  async function onPicked(v, s, files) {
    if (v !== visit || s !== session) return;
    st.picking = false;
    if (!files.length) {
      resumeCamera();
      return;
    }
    stopCamera(); // a tap may have restarted it while the picker was closing
    st.importing = true;
    if (s.mode === 'retake') {
      await retakeFromPhoto(v, s, files);
      return;
    }

    // The same progress and the same result messages as "Add photos" on Home and the document screen
    // (document-view.js startImport).
    const total = files.length;
    const abort = typeof AbortController === 'function' ? new AbortController() : null;
    const prog = ui.progress({
      title: total === 1 ? 'Adding 1 photo' : 'Adding ' + total + ' photos',
      cancellable: !!abort,
      onCancel: () => {
        if (abort) abort.abort();
        prog.update('Stopping after this photo…');
      },
    });
    prog.update(total === 1 ? 'Working on it…' : 'Photo 1 of ' + total, 0);
    let result = null;
    let crash = null;
    try {
      if (s.pending > 0) await s.queue; // batch saves first: keeps the page order and the document id
      result = await importer.importFiles(files, {
        docId: s.docId,
        signal: abort ? abort.signal : undefined,
        onProgress: (done, count) => {
          if (abort && abort.signal.aborted) return;
          const n = count || total;
          prog.update(done >= n ? 'Finishing…' : 'Photo ' + (done + 1) + ' of ' + n, n ? done / n : 0);
        },
      });
    } catch (err) {
      console.error('Importing photos failed:', err);
      crash = err || new Error('Import failed');
    } finally {
      prog.close();
    }
    if (v !== visit || s !== session) return;
    st.importing = false;
    const aborted = !!(abort && abort.signal.aborted) || !!(result && result.aborted);
    if (result && result.docId) s.docId = result.docId;
    if (result && result.added > 0 && s.docId) {
      s.added += result.added;
      // The document first, then the message: a toast with a button ("Sort by date") belongs to the
      // screen it is shown on, and a screen switch would close it.
      openDocument(s);
      showImportResult(app, result, { aborted });
      return;
    }
    // Nothing was added: stay here and say why.
    if (crash) {
      if (aborted || crash.name === 'AbortError') ui.toast('Stopped adding photos.');
      else toastFailure(app, crash, 'Couldn\'t add the photos. Try again, maybe with fewer at a time.');
    } else if (result) {
      showImportResult(app, result, { aborted });
    }
    resumeCamera();
  }

  /** Retake with a photo from the library: open the first picked photo in the corner editor. */
  async function retakeFromPhoto(v, s, files) {
    const prog = ui.progress({ title: 'Opening the photo…' });
    let bitmap = null;
    let corners = null;
    try {
      bitmap = await images.decodeImage(files[0], MAX_SIDE);
      corners = await findCorners(bitmap, CORNERS_WAIT_MS);
    } catch (err) {
      console.error('Opening the photo failed:', err);
      closeBitmap(bitmap);
      bitmap = null;
    } finally {
      prog.close();
    }
    if (v !== visit || s !== session) {
      closeBitmap(bitmap);
      return;
    }
    st.importing = false;
    if (!bitmap) {
      ui.toast('Couldn\'t open this photo. Try another one.');
      resumeCamera();
      return;
    }
    if (files.length > 1) ui.toast('Only the first photo was used.');
    holdBitmap(bitmap);
    app.navigate('crop', { flow: 'retake', docId: s.docId, pageId: s.pageId, bitmap, corners });
  }

  // ---------------------------------------------------------------- leaving the camera
  /** X and Done. Waits for a photo being taken (batch: it is kept and saved; single: it is dropped
   *  instead of opening the editor) and for batch saves, then opens the document if pages were added
   *  (Done's job), otherwise goes back. */
  async function finish() {
    if (!active || !session || st.finishing) return;
    const v = visit;
    const s = session;
    st.finishing = true;
    try {
      if (st.capturePromise) await st.capturePromise;
      if (v !== visit) return;
      if (s.pending > 0) {
        stopCamera();
        const prog = ui.progress({ title: s.pending === 1 ? 'Saving the last page…' : 'Saving ' + s.pending + ' pages…' });
        try {
          await s.queue;
        } finally {
          prog.close();
        }
      }
      if (v !== visit) return;
      if (s.mode !== 'retake' && s.added > 0 && s.docId) openDocument(s);
      else app.back();
    } finally {
      if (v === visit) st.finishing = false;
    }
  }

  function openDocument(s) {
    if (s.fromDocument && app.has('document')) app.back(); // the document screen is right below us
    else app.replace('document', { docId: s.docId });
  }

  // ---------------------------------------------------------------- help panel
  function showPanel(code) {
    const known = Object.prototype.hasOwnProperty.call(PANEL_TEXT, code) ? code : 'unknown';
    const text = PANEL_TEXT[known];
    // The same problem as last time: Try again (or coming back to the app) didn't help.
    const again = st.lastBlocked === known;
    const afterTap = st.checking;
    st.lastBlocked = known;
    st.blocked = known;
    stopLoop();
    endChecking();
    panelTitle.textContent = text.title;
    panelText.textContent = text.text;
    panelText.hidden = !text.text;
    panelHelp.replaceChildren(...(known === 'denied' ? deniedHelp() : []));
    panelStill.replaceChildren(...(again ? [el('p', { text: known === 'denied' ? STILL_TEXT.denied : STILL_TEXT.other })] : []));
    panel.hidden = false;
    setHint('');
    // After Try again, focus stays on the button and the "Still …" line is announced instead.
    if (!afterTap) {
      try { panelTitle.focus({ preventScroll: true }); } catch (e) { /* not focusable */ }
    }
  }

  function hidePanel() {
    st.blocked = null;
    panel.hidden = true;
  }

  /** Camera-blocked help (the same words as check.html). The usual cause in the Home Screen app is a
   *  "Don't Allow" tap on the prompt, which closing and reopening the app fixes, so that comes first. */
  function deniedHelp() {
    const b = (text) => el('strong', { text });
    const nodes = [
      el('ol', { class: 'cam-steps' },
        el('li', {}, 'Tapped ', b('“Don\'t Allow”'), ' by mistake? Close Scanner completely (swipe up from the bottom of the screen and push it away), open it again and tap ', b('“Allow”'), '.'),
        el('li', {}, 'Still blocked? Open the ', b('Settings'), ' app → ', b('Apps'), ' → ', b('Safari'), ' → ',
          b('Camera'), ', choose ', b('“Ask”'), ', then close and reopen Scanner.')),
      el('p', { class: 'cam-panel-note' }, 'This Safari setting is for all websites, not just Scanner.'),
    ];
    if (inSafariTab()) {
      nodes.push(el('p', { class: 'cam-panel-note' },
        'In Safari: tap ', b('“aA”'), ' (or ', b('“⋯”'), ') next to the address → ', b('Website Settings'), ' → ',
        b('Camera'), ' → ', b('Allow'), ', then reload the page.'));
    }
    return nodes;
  }

  function onRetryTap() {
    noteActivity();
    if (st.checking) return;
    // The panel stays while we check, with "Checking…" on the button, so the tap shows an effect.
    st.checking = true;
    st.checkingSince = performance.now();
    retryBtn.textContent = 'Checking…';
    retryBtn.setAttribute('aria-disabled', 'true');
    panelStill.replaceChildren();
    startCamera(); // inside a tap, which also lets the video start if autoplay was refused
    if (!st.starting) endChecking(); // it couldn't start at all right now (e.g. the app is hidden)
  }

  function endChecking() {
    if (!st.checking) return;
    st.checking = false;
    retryBtn.textContent = 'Try again';
    retryBtn.removeAttribute('aria-disabled');
  }

  // ---------------------------------------------------------------- wake lock
  function noteActivity() {
    st.lastActivity = performance.now();
    if (!active || st.wakeRelease || st.wakePending) return;
    st.wakePending = true;
    const v = visit;
    let request;
    try {
      request = Promise.resolve(ui.keepAwake());
    } catch (err) {
      request = Promise.resolve(null);
    }
    request.then((release) => {
      st.wakePending = false;
      if (typeof release !== 'function') return;
      if (v !== visit || !active) {
        try { release(); } catch (e) { /* ignore */ }
        return;
      }
      st.wakeRelease = release;
    }, () => { st.wakePending = false; });
  }

  function releaseWakeLock() {
    const release = st.wakeRelease;
    st.wakeRelease = null;
    if (release) {
      try { release(); } catch (e) { /* already released */ }
    }
  }

  // ---------------------------------------------------------------- detection loop
  function startLoop() {
    if (st.loopId) return;
    st.loopToken++;
    st.lastTick = 0;
    st.loopId = requestAnimationFrame(tick);
  }

  function stopLoop() {
    if (st.loopId) cancelAnimationFrame(st.loopId);
    st.loopId = 0;
    st.loopToken++; // results still in flight are ignored
    tracker.reset();
    smoother.reset();
    setRing(0);
    st.holding = false;
    st.dirty = true;
    draw(); // clears the outline
    setHintSmall(false);
  }

  function tick() {
    st.loopId = requestAnimationFrame(tick);
    if (!active || !st.cameraOn) return;
    if (!camera.isRunning()) {
      onCameraLost();
      return;
    }
    const now = performance.now();
    const dt = st.lastTick ? Math.min(100, Math.max(0, now - st.lastTick)) : 16;
    st.lastTick = now;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (vw !== st.vw || vh !== st.vh) { // the phone was turned: old corners mean nothing now
      st.vw = vw;
      st.vh = vh;
      tracker.reset();
      smoother.reset();
      st.dirty = true;
    }
    if (!st.cvReady && !st.cvWarming && now >= st.cvRetryAt) warmEngine();
    maybeDetect(now);
    maybeWatch(now, null);
    if (smoother.step(now, dt)) st.dirty = true;

    // No auto-capture while batch pages are saving: detection is slowed down then (too few results
    // for the steadiness rule), and each waiting photo takes memory.
    const enabled = autoOn() && st.cvReady && !detectionPaused() && !(session && session.pending > 0);
    const ev = tracker.evaluate(now, st.vw, st.vh, enabled);
    st.lastEval = ev;
    const holding = ev.progress > 0;
    if (holding !== st.holding) {
      st.holding = holding;
      st.dirty = true;
    }
    setRing(ev.progress);
    draw();
    setHint(currentHint(now));
    updateHintSize(now);
    if (st.wakeRelease && now - st.lastActivity > IDLE_RELEASE_MS) releaseWakeLock();
    if (ev.progress >= 1) capture('auto');
  }

  /** Detection stops only while a photo is being taken or the camera is off. (During batch saves it
   *  slows down: SAVE_DETECT_INTERVAL_MS.) */
  function detectionPaused() {
    return st.capturing || st.picking || st.importing || !st.cameraOn;
  }

  /** After a photo: compare the page area with the photo (tracker.watch) about every
   *  WATCH_INTERVAL_MS, but only while live detection can't tell (see AutoCapture.watchActive): at
   *  other times nothing is grabbed or measured at all. Uses the frame just grabbed for detection when
   *  there is one, else grabs one (detection waits while the engine is busy; this check doesn't). */
  function maybeWatch(now, frame) {
    if (tracker.armed || !tracker.ref || !autoOn() || detectionPaused()) return;
    if (tracker.gone && tracker.gone.clear) return; // nothing more to learn until detection is back
    if (now < st.watchFrom || now - st.lastWatchAt < WATCH_INTERVAL_MS) return;
    st.lastWatchAt = now;
    const ref = tracker.ref;
    tracker.watch(() => pageSignature(frame || camera.frameForDetection(DETECT_FRAME_SIDE), ref.quad, ref.sig, true), now,
      { saving: !!session && session.pending > 0 });
  }

  /** The page area looked changed while detection couldn't see (tracker.gone), and now detection
   *  found an outline where the photo was taken: compare the page there – lined up by that outline, in
   *  the very frame it was found in – with the photo (tracker.confirmGone). */
  function confirmPageGone(frame, frameAt) {
    const ref = tracker.ref;
    const quad = tracker.confirmQuad;
    tracker.confirmGone(ref && frame ? pageSignature(frame, quad, ref.sig) : null, frameAt);
  }

  function warmEngine() {
    st.cvWarming = true;
    let p;
    try {
      p = Promise.resolve(typeof cv.warmUp === 'function' ? cv.warmUp() : undefined);
    } catch (err) {
      p = Promise.reject(err);
    }
    p.then(() => {
      st.cvReady = true;
      st.cvErrors = 0;
    }, (err) => {
      console.warn('The edge-detection engine is not ready:', err);
      st.cvRetryAt = performance.now() + 5000; // the shutter still works meanwhile
    }).finally(() => {
      st.cvWarming = false;
    });
  }

  function maybeDetect(now) {
    if (st.detecting && now - st.detectSentAt > DETECT_STUCK_MS) {
      // A frame check that never answers must not stop the outline for good: forget it.
      st.detecting = false;
      st.detectId++;
    }
    if (st.detecting || !st.cvReady || detectionPaused() || now < st.nextDetectAt) return;
    if (typeof cv.isBusy === 'function' && cv.isBusy()) return;
    const frame = camera.frameForDetection(DETECT_FRAME_SIDE);
    if (!frame) return;
    maybeWatch(now, frame); // before its pixels go to the worker
    // While the page area is in doubt (tracker.gone), keep a copy of the pixels: if this frame shows an
    // outline where the photo was taken, the page is compared with the photo in this same frame.
    const kept = tracker.gone && !tracker.armed
      ? { width: frame.width, height: frame.height, data: new Uint8ClampedArray(frame.data) }
      : null;
    const id = ++st.detectId;
    const token = st.loopToken;
    const sentAt = now;
    st.detecting = true;
    st.detectSentAt = now;
    st.nextDetectAt = now + (session && session.pending > 0 ? SAVE_DETECT_INTERVAL_MS : DETECT_INTERVAL_MS);
    let request;
    try {
      request = Promise.resolve(cv.detectFrame(frame)); // transfers the frame's pixels to the worker
    } catch (err) {
      request = Promise.reject(err);
    }
    request.then((res) => {
      if (id !== st.detectId || token !== st.loopToken || !st.cameraOn) return;
      st.cvErrors = 0;
      // Skipped by cv-client because it waited too long behind a page save: it says nothing about
      // the page (counting it as "no page" could re-arm auto-capture for a page that never left).
      if (res && res.skipped) return;
      if (sentAt < tracker.disarmedAt) return; // a frame from before the last photo
      const quad = res && isQuad(res.corners) ? res.corners : null;
      smoother.push(quad, performance.now(), st.vw, st.vh);
      tracker.add(quad, sentAt, st.vw, st.vh); // when the frame was taken (it may have waited)
      if (tracker.confirmQuad) confirmPageGone(kept, sentAt);
      st.dirty = true;
    }, (err) => {
      if (id !== st.detectId || token !== st.loopToken) return;
      st.cvErrors++;
      // Back off; after repeated failures let warmUp() bring the (restarted) engine back first.
      st.nextDetectAt = performance.now() + Math.min(5000, 250 * 2 ** Math.min(st.cvErrors, 5));
      if (st.cvErrors >= 3) {
        console.warn('Live edge detection keeps failing:', err);
        st.cvReady = false;
      }
    }).finally(() => {
      if (id === st.detectId) st.detecting = false;
    });
  }

  // ---------------------------------------------------------------- drawing
  function sizeOverlay() {
    if (!active) return;
    const rect = overlay.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (overlay.width !== w) overlay.width = w;
    if (overlay.height !== h) overlay.height = h;
    st.boxW = rect.width;
    st.boxH = rect.height;
    st.dpr = dpr;
    st.dirty = true;
  }

  function draw() {
    if (!st.dirty || !ctx) return;
    st.dirty = false;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, overlay.width, overlay.height);
    const q = smoother.shown;
    if (!q || smoother.alpha < 0.01) return;
    const t = coverTransform(st.boxW, st.boxH, st.vw, st.vh);
    if (!t) return;
    const pts = mapQuad(q, t);
    ctx.setTransform(st.dpr, 0, 0, st.dpr, 0, 0);
    ctx.globalAlpha = smoother.alpha;
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < 4; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.closePath();
    ctx.fillStyle = st.holding ? 'rgba(59, 130, 246, 0.36)' : 'rgba(59, 130, 246, 0.22)';
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#3b82f6';
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  function setRing(progress) {
    const p = Math.round(progress * 100) / 100;
    if (p === st.ringShown) return;
    st.ringShown = p;
    ringFill.setAttribute('stroke-dashoffset', (RING_C * (1 - p)).toFixed(2));
    shutter.classList.toggle('cam-holding', p > 0);
  }

  // ---------------------------------------------------------------- hint text
  function currentHint(now) {
    if (st.capturing) return 'Capturing…';
    if (st.hintOverride && now < st.hintOverrideUntil) return st.hintOverride;
    if (session && session.pending > 0) return 'Saving…';
    if (!smoother.target) return 'Point at a page';
    if (!autoOn()) return 'Tap the round button to take the photo';
    if (!tracker.armed) {
      if (st.captureFails >= 2) return 'Tap the round button to try again'; // see captureFailed()
      // Waiting for the page just taken to go away. Only true advice once it was really saved; if it
      // stays (or a new page wasn't noticed), point to the shutter.
      if (st.lastShotSaved && now - st.savedAt < STUCK_HINT_MS) return 'Move to the next page';
      return 'New page? Tap the round button';
    }
    if (st.lastEval && st.lastEval.reason === 'small') return 'Move closer';
    return 'Hold steady…';
  }

  function setHint(text) {
    if (text === st.hintText) return;
    st.hintText = text;
    hintEl.textContent = text;
  }

  /** The hint bubble sits over the bottom of the preview. When the page fills the frame, the outline's
   *  bottom edge runs under it: then the bubble gets smaller and see-through (cam-hint-small), so the
   *  edge stays visible. Checked every HINT_CHECK_MS; it stays small a moment after the edge left. */
  function updateHintSize(now) {
    if (now - st.hintCheckAt < HINT_CHECK_MS) return;
    st.hintCheckAt = now;
    let over = false;
    const q = smoother.shown;
    if (q && smoother.alpha > 0.3 && st.hintText) {
      const t = coverTransform(st.boxW, st.boxH, st.vw, st.vh);
      const box = hintBox();
      if (t && box) {
        const pts = mapQuad(q, t);
        over = pts.some((p, i) => segmentHitsBox(p, pts[(i + 1) % 4], box));
      }
    }
    if (over) st.hintSmallUntil = now + HINT_SMALL_HOLD_MS;
    setHintSmall(now < st.hintSmallUntil);
  }

  /** Where the normal-size bubble is, in overlay pixels, a few pixels larger (the outline is 3 px wide).
   *  While the bubble is small, the box measured before is kept, so it doesn't flip back and forth. */
  function hintBox() {
    if (st.hintSmall && st.hintBox) return st.hintBox;
    const hr = hintEl.getBoundingClientRect();
    const or = overlay.getBoundingClientRect();
    if (!(hr.width > 0 && hr.height > 0)) return null;
    st.hintBox = { x0: hr.left - or.left - 3, y0: hr.top - or.top - 3, x1: hr.right - or.left + 3, y1: hr.bottom - or.top + 3 };
    return st.hintBox;
  }

  function setHintSmall(small) {
    if (small === st.hintSmall) return;
    st.hintSmall = small;
    if (!small) st.hintSmallUntil = 0;
    hintEl.classList.toggle('cam-hint-small', small);
  }

  /** Show a short message in the hint bubble (instead of a toast, which would cover the shutter). */
  function flashHint(text, ms = 1800) {
    st.hintOverride = text;
    st.hintOverrideUntil = performance.now() + ms;
    setHint(text);
  }

  return { enter, leave };
}

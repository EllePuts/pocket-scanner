/* Pocket Scanner – image algorithms: page detection, perspective correction, filters.
 *
 * A plain classic script with NO DOM or worker APIs, so the very same code runs
 *  - in the OpenCV worker (js/cv-worker.js loads it with importScripts and uses self.PSCore), and
 *  - in Node for unit tests (tests/cv-core.test.js loads it with require()).
 * Every function takes the OpenCV module `cv` as its first argument and works on cv.Mat objects.
 *
 * Memory rule: every Mat created here is deleted here (try/finally), except the Mats a function
 * returns, which the caller owns and must delete. iPhone memory is tight and OpenCV's WebAssembly
 * heap never shrinks, so big intermediate images are freed as early as possible.
 *
 * Coordinates: corners are [[x, y] x4] ordered top-left, top-right, bottom-right, bottom-left.
 *  - "Normalized" corners (the format stored with pages, docs/STAGE1-SPEC.md §2) are 0..1 fractions of
 *    the image size measured from the image's outer edge, so pixel i's centre is at (i + 0.5) / size.
 *  - "Pixel" corners use OpenCV's convention: pixel centres at integer coordinates.
 *
 * Page detection (detectDocument) in short: several binary "views" of the picture are made (Otsu
 * thresholds – normal and strict – of a "paper whiteness" channel that is high only for bright,
 * colourless things; Canny edges with median-based thresholds; an adaptive threshold for low
 * contrast; plus extra variants for still photos). The outlines in each view (also blobs lying inside
 * other blobs, e.g. a page on a dark folder) become 4-corner candidates: polygon approximation, convex
 * hull, hull reduction (rebuilds a corner hidden under a thumb) and the min-area rectangle. Each
 * candidate is checked (convex, ≥ 12% of the picture, corner angles 45°–135°, not glued to the picture
 * border) and scored by area, rectangularity, angle regularity, polarity (paper is usually brighter
 * than what it lies on) and – most importantly – "edge support": whether the picture really changes
 * brightness consistently across each of the 4 sides. The winner's sides are then snapped to the
 * strongest nearby straight edge with sub-pixel line fits.
 * Measured on synthetic photos (tests/cv-core.test.js plus 600 random scenes): all corners within 3%
 * in > 99% of pages, no false pages on empty tables, ~5–8 ms for a 400 px live frame in Node.
 */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  else if (root) root.PSCore = api;
}(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  'use strict';

  const now = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  /** Nearest odd integer ≥ 1 (kernel and block sizes must be odd). */
  const odd = (v) => { const n = Math.max(1, Math.round(v)); return n % 2 ? n : n + 1; };
  const FILTER_IDS = ['original', 'enhanced', 'gray', 'bw'];
  const FULL = [[0, 0], [1, 0], [1, 1], [0, 1]];

  /** Brightness/contrast pivot. Contrast scales around mid-grey so "more contrast" makes dark ink
   *  darker and keeps white paper white (scaling around 0, i.e. plain convertTo(alpha, beta), would make
   *  ink lighter as contrast goes up). */
  const CONTRAST_PIVOT = 128;

  // =====================================================================================
  // Small helpers
  // =====================================================================================

  /** Collects Mats so one call in `finally` frees them all, even after an error. */
  function scope() {
    const list = [];
    return {
      add(m) { if (m) list.push(m); return m; },
      /** Stop tracking m (it is returned to the caller, who now owns it). */
      keep(m) { const i = list.indexOf(m); if (i >= 0) list.splice(i, 1); return m; },
      free() {
        for (let i = list.length - 1; i >= 0; i--) safeDelete(list[i]);
        list.length = 0;
      },
    };
  }

  function safeDelete(m) {
    try { if (m && typeof m.delete === 'function' && !(m.isDeleted && m.isDeleted())) m.delete(); } catch (e) { /* already freed */ }
  }

  /** Readable message for anything OpenCV throws (C++ exceptions arrive as plain numbers). */
  function errorMessage(cv, err) {
    if (typeof err === 'number') {
      try { if (cv && cv.exceptionFromPtr) return 'OpenCV: ' + cv.exceptionFromPtr(err).msg; } catch (e) { /* fall through */ }
      return 'OpenCV error ' + err;
    }
    return String((err && err.message) || err);
  }

  /** 256-bin histogram of a continuous CV_8U Mat (any channel count), sampling every `step`-th value. */
  function histogram(mat, step) {
    const h = new Float64Array(256);
    const d = mat.data;
    const s = Math.max(1, step | 0);
    for (let i = 0; i < d.length; i += s) h[d[i]]++;
    return h;
  }

  /** Value below which a fraction p (0..1) of the histogram's samples lie. */
  function percentile(h, p) {
    let total = 0;
    for (let v = 0; v < 256; v++) total += h[v];
    if (!total) return 0;
    const target = p * total;
    let acc = 0;
    for (let v = 0; v < 256; v++) { acc += h[v]; if (acc >= target) return v; }
    return 255;
  }

  /** Sampling stride that keeps histograms of big images at roughly 600k samples (odd, so it does not
   *  line up with image rows or with the 3-4 channel interleave). */
  function strideFor(mat) {
    const n = mat.rows * mat.cols * mat.channels();
    return Math.max(1, odd(n / 600000));
  }

  // =====================================================================================
  // Geometry
  // =====================================================================================

  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const cross3 = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

  function polygonArea(pts) {
    let s = 0;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i], q = pts[(i + 1) % pts.length];
      s += p[0] * q[1] - q[0] * p[1];
    }
    return Math.abs(s) / 2;
  }

  function isConvexQuad(q) {
    let sign = 0;
    for (let i = 0; i < 4; i++) {
      const c = cross3(q[i], q[(i + 1) % 4], q[(i + 2) % 4]);
      if (!(Math.abs(c) > 1e-9)) return false;
      const s = c > 0 ? 1 : -1;
      if (!sign) sign = s; else if (s !== sign) return false;
    }
    return true;
  }

  /** Interior angle (degrees) at each vertex of a convex polygon. */
  function interiorAngles(q) {
    const n = q.length;
    const out = [];
    for (let i = 0; i < n; i++) {
      const p = q[(i - 1 + n) % n], c = q[i], nx = q[(i + 1) % n];
      const ax = p[0] - c[0], ay = p[1] - c[1], bx = nx[0] - c[0], by = nx[1] - c[1];
      const den = Math.hypot(ax, ay) * Math.hypot(bx, by);
      out.push(den > 0 ? Math.acos(clamp((ax * bx + ay * by) / den, -1, 1)) * 180 / Math.PI : 0);
    }
    return out;
  }

  /** Intersection of the infinite lines a1-a2 and b1-b2 (null if parallel). */
  function lineIntersection(a1, a2, b1, b2) {
    const d1x = a2[0] - a1[0], d1y = a2[1] - a1[1], d2x = b2[0] - b1[0], d2y = b2[1] - b1[1];
    const den = d1x * d2y - d1y * d2x;
    if (Math.abs(den) < 1e-12) return null;
    const t = ((b1[0] - a1[0]) * d2y - (b1[1] - a1[1]) * d2x) / den;
    return [a1[0] + t * d1x, a1[1] + t * d1y];
  }

  /**
   * Orders 4 points (pixel coordinates) as top-left, top-right, bottom-right, bottom-left: sorted
   * clockwise on screen (y pointing down) around their centre; the top edge is the side whose middle
   * is highest, and top-left is where it starts. Unlike "smallest x + y", this keeps a page that is
   * turned by up to ~55° (portrait) / ~35° (landscape) the right way up.
   */
  function orderCorners(points) {
    const pts = points.map((p) => [Number(p[0]), Number(p[1])]);
    const cx = (pts[0][0] + pts[1][0] + pts[2][0] + pts[3][0]) / 4;
    const cy = (pts[0][1] + pts[1][1] + pts[2][1] + pts[3][1]) / 4;
    pts.sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
    let start = 0, bestY = Infinity, bestX = Infinity;
    for (let i = 0; i < 4; i++) {
      const a = pts[i], b = pts[(i + 1) % 4];
      const my = (a[1] + b[1]) / 2, mx = (a[0] + b[0]) / 2;
      if (my < bestY - 1e-9 || (Math.abs(my - bestY) <= 1e-9 && mx < bestX)) { bestY = my; bestX = mx; start = i; }
    }
    return [0, 1, 2, 3].map((k) => pts[(start + k) % 4]);
  }

  /** Validates normalized corners; returns a clean copy (clamped to 0..1) or FULL corners. */
  function sanitizeCorners(corners) {
    if (!Array.isArray(corners) || corners.length !== 4) return FULL.map((p) => p.slice());
    const out = [];
    for (const p of corners) {
      if (!p || !Number.isFinite(Number(p[0])) || !Number.isFinite(Number(p[1]))) return FULL.map((q) => q.slice());
      out.push([clamp(Number(p[0]), 0, 1), clamp(Number(p[1]), 0, 1)]);
    }
    // A collapsed quad (e.g. all corners on one line) can't be warped: use the whole photo instead.
    if (polygonArea(out) < 0.0025) return FULL.map((p) => p.slice());
    return out;
  }

  /** Points of a CV_32SC2 / CV_32FC2 contour Mat as [[x, y], ...]. */
  function matToPoints(cv, m) {
    const d = m.type() === cv.CV_32FC2 ? m.data32F : m.data32S;
    const out = [];
    for (let i = 0; i + 1 < d.length; i += 2) out.push([d[i], d[i + 1]]);
    return out;
  }

  /**
   * Reduces a convex polygon to 4 vertices. Repeatedly applies the cheapest of
   *  - "edge collapse": drop a (short) edge and extend its two neighbours until they meet – this
   *    rebuilds a corner that was cut off (folded corner, thumb over the corner), and
   *  - "vertex removal": drop a vertex that sits almost on a straight line.
   * "Cheapest" = smallest change in area.
   */
  function reduceToQuad(poly) {
    let pts = poly.map((p) => [p[0], p[1]]);
    let guard = 64;
    while (pts.length > 4 && guard-- > 0) {
      const n = pts.length;
      let best = null;
      for (let i = 0; i < n; i++) {
        const a = pts[(i - 1 + n) % n], b = pts[i], c = pts[(i + 1) % n], d = pts[(i + 2) % n];
        // Edge collapse of b-c.
        const x = lineIntersection(a, b, d, c);
        if (x) {
          const fwd1 = (x[0] - b[0]) * (b[0] - a[0]) + (x[1] - b[1]) * (b[1] - a[1]);
          const fwd2 = (x[0] - c[0]) * (c[0] - d[0]) + (x[1] - c[1]) * (c[1] - d[1]);
          if (fwd1 >= 0 && fwd2 >= 0) {
            const cost = Math.abs(cross3(b, x, c)) / 2;
            if (!best || cost < best.cost) best = { cost, type: 'edge', i, x };
          }
        }
        // Vertex removal of b.
        const cost2 = Math.abs(cross3(a, b, c)) / 2;
        if (!best || cost2 < best.cost) best = { cost: cost2, type: 'vertex', i };
      }
      if (!best) break;
      if (best.type === 'vertex') {
        pts.splice(best.i, 1);
      } else {
        const j = (best.i + 1) % n;
        const next = [];
        for (let k = 0; k < n; k++) {
          if (k === best.i) next.push(best.x);
          else if (k !== j) next.push(pts[k]);
        }
        pts = next;
      }
    }
    return pts.length === 4 ? pts : null;
  }

  // =====================================================================================
  // Page detection
  // =====================================================================================

  const DETECT_DEFAULTS = {
    thorough: false,   // still photos: try every strategy (frames stop early when a page is clear)
    workSide: 480,     // candidates are searched on a copy at most this big (long edge, px)
    minAreaFrac: 0.12, // the page must cover at least 12% of the picture
    minAngle: 45,      // every corner angle must be within 45°..135°
    maxAngle: 135,
    minScore: 0.12,
    refine: true,      // snap the sides to the strongest nearby edge (sub-pixel)
    debug: false,      // return every scored candidate (tests)
  };

  /**
   * Gray + "paper whiteness" channels. Whiteness = min(R,G,B) − (max(R,G,B) − min(R,G,B)): high only
   * for bright AND colourless things like paper; skin, wood and coloured desks come out dark even when
   * they are as bright as a shaded page.
   */
  function makeChannels(cv, img) {
    const gray = new cv.Mat();
    const ch = img.channels();
    if (ch === 1) { img.copyTo(gray); return { gray, paper: null }; }
    cv.cvtColor(img, gray, ch === 4 ? cv.COLOR_RGBA2GRAY : cv.COLOR_RGB2GRAY);
    const planes = new cv.MatVector();
    let r = null, g = null, b = null;
    const paper = new cv.Mat(), mx = new cv.Mat();
    try {
      cv.split(img, planes);
      r = planes.get(0); g = planes.get(1); b = planes.get(2);
      cv.min(r, g, paper);
      cv.min(paper, b, paper);
      cv.max(r, g, mx);
      cv.max(mx, b, mx);
      cv.addWeighted(paper, 2, mx, -1, 0, paper); // 2·min − max, saturated to 0..255
    } catch (err) {
      safeDelete(paper); safeDelete(gray);
      throw err;
    } finally {
      safeDelete(r); safeDelete(g); safeDelete(b); safeDelete(planes); safeDelete(mx);
    }
    return { gray, paper };
  }

  function blur5(cv, src) {
    const out = new cv.Mat();
    cv.GaussianBlur(src, out, new cv.Size(5, 5), 0, 0, cv.BORDER_REPLICATE);
    return out;
  }

  /**
   * Finds the document page in a picture.
   * @param cv OpenCV module
   * @param src CV_8UC4 (RGBA), CV_8UC3 (RGB) or CV_8UC1 Mat – left untouched
   * @param options see DETECT_DEFAULTS
   * @returns {{ corners: number[][] | null, score: number, strategy: string | null, ms: number }}
   *          corners are normalized (0..1) and ordered TL, TR, BR, BL; null when no page was found.
   */
  function detectDocument(cv, src, options) {
    const opts = Object.assign({}, DETECT_DEFAULTS, options || {});
    const t0 = now();
    const S = scope();
    const fail = (extra) => Object.assign({ corners: null, score: 0, strategy: null, ms: Math.round((now() - t0) * 10) / 10 }, extra || {});
    try {
      const inW = src.cols, inH = src.rows;
      if (!(inW >= 32 && inH >= 32)) return fail();
      const scale = Math.min(1, opts.workSide / Math.max(inW, inH));
      const W = Math.max(1, Math.round(inW * scale)), H = Math.max(1, Math.round(inH * scale));

      let work = src;
      if (scale < 1) {
        work = S.add(new cv.Mat());
        cv.resize(src, work, new cv.Size(W, H), 0, 0, cv.INTER_AREA);
      }
      const ch = makeChannels(cv, work);
      S.add(ch.gray); S.add(ch.paper);
      const bGray = S.add(blur5(cv, ch.gray));
      const bPaper = ch.paper ? S.add(blur5(cv, ch.paper)) : bGray;

      const longSide = Math.max(W, H);
      const ctx = {
        cv, opts, W, H, area: W * H, longSide,
        bGray, bPaper,
        probe: Math.max(2, Math.round(longSide * 0.012)),   // how far from a side we compare brightness
        border: Math.max(2, Math.round(longSide * 0.008)),  // "glued to the picture border" margin
        k3: S.add(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3))),
        kClose: S.add(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(odd(longSide * 0.015), odd(longSide * 0.015)))),
        best: null,
        all: [],
        maxContours: opts.thorough ? 6 : 4,
      };

      // Strategies, cheapest/most reliable first. Live frames stop as soon as a page is clearly found.
      const strategies = [
        () => strategyThreshold(ctx, bPaper, false, 'otsu'),
        () => strategyThreshold(ctx, bPaper, false, 'otsu-strict', true),
        () => strategyCanny(ctx, bGray, 1, 'canny'),
        () => strategyAdaptive(ctx, bGray, 'adaptive'),
      ];
      if (opts.thorough) {
        if (ch.paper) strategies.push(() => strategyThreshold(ctx, bGray, false, 'otsu-gray'));
        strategies.push(() => strategyCanny(ctx, bGray, 0.5, 'canny-low'));
        if (ch.paper) strategies.push(() => strategyCanny(ctx, bPaper, 1, 'canny-paper'));
        if (ch.paper) strategies.push(() => strategyAdaptive(ctx, bPaper, 'adaptive-paper'));
        strategies.push(() => strategyThreshold(ctx, bPaper, true, 'otsu-dark-page'));
        strategies.push(() => strategyCannyCoarse(ctx, bGray, 'canny-coarse'));
      }
      const EARLY_EXIT = 0.45;
      for (const run of strategies) {
        run();
        if (!opts.thorough && ctx.best && ctx.best.score >= EARLY_EXIT && ctx.best.brighter >= 3) break;
      }

      const best = pickBest(ctx);
      if (!best || best.score < opts.minScore) return fail(opts.debug ? { candidates: ctx.all } : null);

      // Map the work-size quad to input pixels, then snap the sides to the edges at full input size.
      const sx = inW / W, sy = inH / H;
      let quad = best.quad.map(([x, y]) => [(x + 0.5) * sx - 0.5, (y + 0.5) * sy - 0.5]);
      if (opts.refine) {
        let rGray = bGray, rPaper = bPaper;
        if (scale < 1) {
          // Full-size channels, made only now (they are 4-6× bigger than the work copies).
          const full = makeChannels(cv, src);
          S.add(full.gray); S.add(full.paper);
          rGray = S.add(blur5(cv, full.gray));
          rPaper = full.paper ? S.add(blur5(cv, full.paper)) : rGray;
        }
        const refined = refineQuad(ctx, quad, best.support, rGray, rPaper, inW, inH);
        if (opts.debug) ctx.refineInfo = { refined, before: quad };
        if (refined) {
          const longIn = Math.max(inW, inH);
          let move = 0;
          for (let i = 0; i < 4; i++) move = Math.max(move, dist(refined[i], quad[i]));
          if (move <= 0.025 * longIn) {
            quad = refined;
          } else {
            // A bigger correction (typically: the outline ran over a thumb on a corner, and the sides'
            // straight edges meet further in) must be backed by the picture: the corrected quad has to
            // pass every check and keep at least the same edge support.
            const inWork = refined.map(([x, y]) => [(x + 0.5) / sx - 0.5, (y + 0.5) / sy - 0.5]);
            const ev = evaluateQuad(ctx, inWork, polygonArea(inWork), best.kind);
            const ok = !!ev && ev.support.mean >= best.support.mean - 0.02 && ev.support.min >= best.support.min - 0.05;
            if (opts.debug) Object.assign(ctx.refineInfo, { move: move / longIn, after: ev && ev.support, ok });
            if (ok) quad = refined;
          }
        }
      }
      // (Order already fixed in pixel space by evaluateQuad; normalizing must not re-order it.)
      const corners = quad.map(([x, y]) => [clamp((x + 0.5) / inW, 0, 1), clamp((y + 0.5) / inH, 0, 1)]);
      const result = {
        corners,
        score: Math.round(best.score * 1000) / 1000,
        strategy: best.strategy,
        ms: Math.round((now() - t0) * 10) / 10,
      };
      if (opts.debug) { result.candidates = ctx.all; result.best = best; result.refine = ctx.refineInfo || null; }
      return result;
    } finally {
      S.free();
    }
  }

  /**
   * (a) Global Otsu threshold: bright paper on a darker background (or the reverse for `invert`).
   * `strict` keeps only clearly white pixels (threshold halfway between Otsu's and the bright class's
   * mean): fingers, skin and light clutter touching the page then no longer merge with it.
   */
  function strategyThreshold(ctx, channel, invert, name, strict) {
    const { cv } = ctx;
    const bin = new cv.Mat();
    try {
      const t = cv.threshold(channel, bin, 0, 255, (invert ? cv.THRESH_BINARY_INV : cv.THRESH_BINARY) | cv.THRESH_OTSU);
      if (strict) {
        const h = histogram(channel, 1);
        let sum = 0, cnt = 0;
        for (let v = Math.floor(t) + 1; v < 256; v++) { sum += v * h[v]; cnt += h[v]; }
        if (!cnt) return;
        const t2 = (t + sum / cnt) / 2;
        if (t2 - t < 4) return; // no clear gap: same as the normal threshold
        cv.threshold(channel, bin, t2, 255, cv.THRESH_BINARY);
      }
      // Open breaks thin bright bridges to other objects; close fills small dark gaps at the border.
      cv.morphologyEx(bin, bin, cv.MORPH_OPEN, ctx.k3);
      cv.morphologyEx(bin, bin, cv.MORPH_CLOSE, ctx.kClose);
      collectCandidates(ctx, bin, name);
    } finally { bin.delete(); }
  }

  /** (b) Canny with thresholds from the median brightness, edges thickened to close small gaps. */
  function strategyCanny(ctx, channel, factor, name) {
    const { cv } = ctx;
    const med = percentile(histogram(channel, 1), 0.5);
    const lo = Math.max(8, 0.66 * med * factor);
    const hi = Math.max(lo * 2, Math.min(255, 1.33 * med * factor));
    const edges = new cv.Mat();
    try {
      cv.Canny(channel, edges, lo, hi, 3, false);
      cv.dilate(edges, edges, ctx.k3);
      collectCandidates(ctx, edges, name);
    } finally { edges.delete(); }
  }

  /** Canny on a half-size copy: wood grain, carpet and fabric textures mostly vanish. */
  function strategyCannyCoarse(ctx, channel, name) {
    const { cv } = ctx;
    const small = new cv.Mat(), edges = new cv.Mat(), up = new cv.Mat();
    try {
      const w = Math.max(16, Math.round(ctx.W / 2)), h = Math.max(16, Math.round(ctx.H / 2));
      cv.resize(channel, small, new cv.Size(w, h), 0, 0, cv.INTER_AREA);
      cv.medianBlur(small, small, 5);
      const med = percentile(histogram(small, 1), 0.5);
      const lo = Math.max(8, 0.5 * med), hi = Math.max(lo * 2, Math.min(255, med));
      cv.Canny(small, edges, lo, hi, 3, false);
      cv.dilate(edges, edges, ctx.k3);
      cv.resize(edges, up, new cv.Size(ctx.W, ctx.H), 0, 0, cv.INTER_NEAREST);
      collectCandidates(ctx, up, name);
    } finally { small.delete(); edges.delete(); up.delete(); }
  }

  /** (c) Low contrast: mark pixels brighter than their wide neighbourhood. Along the inside of a page
   *  edge that forms a closed band whose outer contour is the page outline – even when the page is
   *  only slightly brighter than the table and the light is uneven. */
  function strategyAdaptive(ctx, channel, name) {
    const { cv } = ctx;
    const bin = new cv.Mat();
    try {
      const block = clamp(odd(Math.min(ctx.W, ctx.H) / 6), 11, 151);
      cv.adaptiveThreshold(channel, bin, 255, cv.ADAPTIVE_THRESH_MEAN_C, cv.THRESH_BINARY, block, -3);
      cv.morphologyEx(bin, bin, cv.MORPH_OPEN, ctx.k3);
      cv.morphologyEx(bin, bin, cv.MORPH_CLOSE, ctx.kClose);
      collectCandidates(ctx, bin, name);
    } finally { bin.delete(); }
  }

  /**
   * Outer outlines of a binary image → 4-corner candidates → scored. Keeps ctx.best up to date.
   * RETR_CCOMP + skipping holes gives the outer outline of every blob, including blobs inside holes
   * of other blobs – e.g. a page lying on a bigger dark folder, which RETR_EXTERNAL would never see.
   */
  function collectCandidates(ctx, bin, strategy) {
    const { cv } = ctx;
    const contours = new cv.MatVector();
    const hierarchy = new cv.Mat();
    const big = [];
    try {
      cv.findContours(bin, contours, hierarchy, cv.RETR_CCOMP, cv.CHAIN_APPROX_SIMPLE);
      const minPx = ctx.area * ctx.opts.minAreaFrac * 0.8;
      const n = contours.size();
      // Copy the parent links before anything else allocates (heap growth would detach the view).
      const h = hierarchy.data32S;
      const isHole = new Uint8Array(n);
      for (let i = 0; i < n; i++) isHole[i] = h[i * 4 + 3] >= 0 ? 1 : 0;
      for (let i = 0; i < n; i++) {
        if (isHole[i]) continue;
        const c = contours.get(i);
        const r = cv.boundingRect(c);
        if (r.width * r.height < minPx) { c.delete(); continue; }
        big.push({ c, bbox: r.width * r.height });
      }
      big.sort((a, b) => b.bbox - a.bbox);
      for (let i = 0; i < big.length && i < ctx.maxContours; i++) quadsFromContour(ctx, big[i].c, strategy);
    } finally {
      for (const b of big) safeDelete(b.c);
      contours.delete();
      hierarchy.delete();
    }
  }

  /** Corners of a cv.RotatedRect (from minAreaRect), whichever helper this OpenCV build has. */
  function rectPoints(cv, rr) {
    if (typeof cv.rotatedRectPoints === 'function') return cv.rotatedRectPoints(rr).map((p) => [p.x, p.y]);
    if (typeof cv.boxPoints === 'function') return cv.boxPoints(rr).map((p) => [p.x, p.y]);
    // Same formula as OpenCV's RotatedRect::points.
    const t = rr.angle * Math.PI / 180, b = Math.cos(t) * 0.5, a = Math.sin(t) * 0.5;
    const { x: cx, y: cy } = rr.center, { width: w, height: h } = rr.size;
    const p0 = [cx - a * h - b * w, cy + b * h - a * w], p1 = [cx + a * h - b * w, cy - b * h - a * w];
    return [p0, p1, [2 * cx - p0[0], 2 * cy - p0[1]], [2 * cx - p1[0], 2 * cy - p1[1]]];
  }

  /** Turns one contour into up to 4 candidate quads (polygon fit, hull fit, hull reduction, rectangle). */
  function quadsFromContour(ctx, contour, strategy) {
    const { cv } = ctx;
    const approx = new cv.Mat();
    const hull = new cv.Mat();
    try {
      const cArea = cv.contourArea(contour);
      const peri = cv.arcLength(contour, true);
      // 1. The contour itself simplifies to a convex 4-gon (the normal case).
      for (const f of [0.02, 0.03, 0.04]) {
        cv.approxPolyDP(contour, approx, f * peri, true);
        if (approx.rows === 4 && cv.isContourConvex(approx)) {
          consider(ctx, matToPoints(cv, approx), cArea, 'poly', strategy);
          break;
        }
      }
      // 2. Its convex hull does (notches from fingers, pens or shadows across an edge are bridged).
      cv.convexHull(contour, hull, false, true);
      const hPeri = cv.arcLength(hull, true);
      let found = false;
      for (const f of [0.02, 0.03, 0.04]) {
        cv.approxPolyDP(hull, approx, f * hPeri, true);
        if (approx.rows === 4 && cv.isContourConvex(approx)) {
          consider(ctx, matToPoints(cv, approx), cArea, 'hull', strategy);
          found = true;
          break;
        }
      }
      // 3. Reduce the (lightly simplified) hull to 4 corners by extending sides. Unlike the polygon
      //    fits above, this rebuilds a corner that is cut off or covered (a thumb on the corner)
      //    instead of cutting it diagonally – the scores decide which reading is right.
      cv.approxPolyDP(hull, approx, 0.01 * hPeri, true);
      if (approx.rows > 4) {
        const quad = reduceToQuad(matToPoints(cv, approx));
        if (quad) consider(ctx, quad, cArea, 'fit', strategy);
      }
      // 4. Last resort: the minimum-area rectangle (lower score).
      if (!found) consider(ctx, rectPoints(cv, cv.minAreaRect(hull)), cArea, 'rect', strategy);
    } finally {
      approx.delete();
      hull.delete();
    }
  }

  const KIND_FACTOR = { poly: 1, hull: 0.97, fit: 0.93, rect: 0.8 };
  /** Paper is normally brighter than what it lies on. A quad whose inside is darker than its outside
   *  on every side is more likely a dark folder, laptop or mat under the page. */
  const POLARITY_FACTOR = [0.6, 0.7, 0.8, 0.92, 1]; // by number of sides where the inside is brighter

  /** Scores one candidate quad (work-size pixel coordinates) and remembers the best. */
  function consider(ctx, points, contourArea, kind, strategy) {
    const ev = evaluateQuad(ctx, points, contourArea, kind);
    if (!ev) return;
    ev.strategy = strategy;
    ctx.all.push(ev);
    if (!ctx.best || ev.score > ctx.best.score) ctx.best = ev;
  }

  /**
   * The highest score wins – except when the winner is darker inside than outside (a folder, laptop or
   * mat) and contains a well-supported quad that is brighter inside: that one is the page lying on it.
   */
  function pickBest(ctx) {
    const best = ctx.best;
    if (!best || best.brighter > 1) return best;
    let alt = null;
    for (const c of ctx.all) {
      if (c === best || c.brighter < 3 || c.support.mean < 0.8 || c.score < 0.4 * best.score) continue;
      if (!c.quad.every((p) => insideConvex(p, best.quad, 2))) continue;
      if (!alt || c.score > alt.score) alt = c;
    }
    return alt || best;
  }

  /** Point inside a convex quad (either winding), with a tolerance in pixels. */
  function insideConvex(p, q, tol) {
    let sign = 0;
    for (let i = 0; i < 4; i++) {
      const a = q[i], b = q[(i + 1) % 4];
      const len = dist(a, b) || 1;
      const c = cross3(a, b, p) / len; // signed distance from side a-b
      if (Math.abs(c) <= tol) continue;
      const s = c > 0 ? 1 : -1;
      if (!sign) sign = s; else if (s !== sign) return false;
    }
    return true;
  }

  function evaluateQuad(ctx, points, contourArea, kind) {
    const { W, H, opts } = ctx;
    if (!points || points.length !== 4) return null;
    const q = orderCorners(points);
    if (!isConvexQuad(q)) return null;
    const area = polygonArea(q);
    const areaFrac = area / ctx.area;
    if (areaFrac < opts.minAreaFrac || areaFrac > 1.02) return null;
    const angles = interiorAngles(q);
    for (const a of angles) if (a < opts.minAngle || a > opts.maxAngle) return null;
    // Very short sides are slivers, not pages.
    for (let i = 0; i < 4; i++) if (dist(q[i], q[(i + 1) % 4]) < 0.06 * ctx.longSide) return null;
    // A side lying along the picture border is the picture's edge, not the page's edge (or the page
    // runs off the picture, so its real corners are unknown).
    const m = ctx.border;
    for (let i = 0; i < 4; i++) {
      const a = q[i], b = q[(i + 1) % 4];
      if ((a[0] <= m && b[0] <= m) || (a[1] <= m && b[1] <= m) ||
          (a[0] >= W - 1 - m && b[0] >= W - 1 - m) || (a[1] >= H - 1 - m && b[1] >= H - 1 - m)) return null;
    }
    // How well the contour fills the quad: 1 for a clean page; low for clutter or an open outline.
    const rect = Math.min(contourArea, area) / Math.max(contourArea, area, 1);
    if (rect < 0.7) return null;
    let dev = 0;
    for (const a of angles) dev += Math.abs(a - 90);
    const angleReg = 1 - 0.5 * (dev / 4) / 45;  // 1 for right angles, 0.5 at the 45°/135° limits
    const support = edgeSupport(ctx, q);
    if (support.mean < 0.6 || support.min < 0.35) return null;
    const brighter = support.polarity.filter((p) => p > 0).length;
    // The weakest side counts extra: a quad that cuts across the page on one side (e.g. past a
    // covered corner) has one poorly supported side even when the other three are perfect.
    const score = Math.sqrt(areaFrac) * rect * angleReg * support.mean * Math.sqrt(support.min) *
      (KIND_FACTOR[kind] || 0.8) * POLARITY_FACTOR[brighter];
    return { quad: q, score, areaFrac, rect, angleReg, support, kind, brighter };
  }

  /**
   * Edge support: for points along the middle 80% of each side, compare the brightness just inside
   * and just outside the quad. A real page edge gives a clear difference with the same sign all along
   * the side; random clutter does not.
   * One channel judges all 4 sides: "paper whiteness" when the quad's inside is white paper (texture
   * like wood grain running parallel to a side can fool the gray channel, but not whiteness), gray
   * otherwise (coloured paper, dark documents).
   * Returns per-side support (0..1), mean, min, channel and polarity (+1 = inside brighter).
   */
  function edgeSupport(ctx, q) {
    const { W, H } = ctx;
    const G = ctx.bGray.data;
    const P = ctx.bPaper === ctx.bGray ? null : ctx.bPaper.data;
    const d = ctx.probe;
    const T = 8;
    const cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4;
    const counts = []; // per side: [K, gray+, gray−, paper+, paper−]
    let gIn = 0, pIn = 0, nIn = 0;
    for (let i = 0; i < 4; i++) {
      const a = q[i], b = q[(i + 1) % 4];
      const len = dist(a, b);
      const ux = (b[0] - a[0]) / len, uy = (b[1] - a[1]) / len;
      let nx = uy, ny = -ux; // unit normal, flipped below so it points out of the quad
      if (((a[0] + b[0]) / 2 - cx) * nx + ((a[1] + b[1]) / 2 - cy) * ny < 0) { nx = -nx; ny = -ny; }
      const K = clamp(Math.round(len / 6), 8, 48);
      let gp = 0, gn = 0, pp = 0, pn = 0;
      for (let k = 0; k < K; k++) {
        const t = 0.1 + 0.8 * (k + 0.5) / K;
        const sx = a[0] + t * (b[0] - a[0]), sy = a[1] + t * (b[1] - a[1]);
        const ix = Math.round(sx - d * nx), iy = Math.round(sy - d * ny);
        const ox = Math.round(sx + d * nx), oy = Math.round(sy + d * ny);
        if (ix < 0 || iy < 0 || ix >= W || iy >= H || ox < 0 || oy < 0 || ox >= W || oy >= H) continue;
        const ii = iy * W + ix, oi = oy * W + ox;
        const dg = G[ii] - G[oi];
        if (dg >= T) gp++; else if (dg <= -T) gn++;
        gIn += G[ii]; nIn++;
        if (P) {
          const dp = P[ii] - P[oi];
          if (dp >= T) pp++; else if (dp <= -T) pn++;
          pIn += P[ii];
        }
      }
      counts.push([K, gp, gn, pp, pn]);
    }
    // White paper inside: whiteness stays close to the gray level (colour and shade both lower it).
    const usePaper = !!P && nIn > 0 && pIn / nIn >= 60 && pIn >= 0.5 * gIn;
    const sides = [], polarity = [];
    for (const [K, gp, gn, pp, pn] of counts) {
      const pos = usePaper ? pp : gp, neg = usePaper ? pn : gn;
      sides.push(Math.max(pos, neg) / K);
      polarity.push(pos >= neg ? 1 : -1);
    }
    const mean = (sides[0] + sides[1] + sides[2] + sides[3]) / 4;
    const ch = usePaper ? 'paper' : 'gray';
    return { sides, mean, min: Math.min(...sides), polarity, channel: [ch, ch, ch, ch] };
  }

  /**
   * Moves each side onto the strongest matching brightness edge nearby (searching along the side's
   * normal, sub-pixel), fits a robust straight line per side and intersects neighbouring lines.
   * Falls back to the unrefined quad when the result looks wrong.
   */
  function refineQuad(ctx, quad, support, gMat, pMat, W, H) {
    const G = gMat.data;
    const P = pMat === gMat ? G : pMat.data;
    const longSide = Math.max(W, H);
    const R = Math.max(4, Math.round(longSide * 0.015));
    const cx = (quad[0][0] + quad[1][0] + quad[2][0] + quad[3][0]) / 4;
    const cy = (quad[0][1] + quad[1][1] + quad[2][1] + quad[3][1]) / 4;
    const lines = [];
    const prof = new Float64Array(2 * R + 3);
    for (let i = 0; i < 4; i++) {
      const a = quad[i], b = quad[(i + 1) % 4];
      const len = dist(a, b);
      const ux = (b[0] - a[0]) / len, uy = (b[1] - a[1]) / len;
      let nx = uy, ny = -ux;
      if (((a[0] + b[0]) / 2 - cx) * nx + ((a[1] + b[1]) / 2 - cy) * ny < 0) { nx = -nx; ny = -ny; }
      const data = support.channel[i] === 'paper' ? P : G;
      const pol = support.polarity[i];
      const M = clamp(Math.round(len / 6), 10, 60);
      const pts = [];
      for (let k = 0; k < M; k++) {
        const t = 0.12 + 0.76 * (k + 0.5) / M;
        const sx = a[0] + t * (b[0] - a[0]), sy = a[1] + t * (b[1] - a[1]);
        let ok = true;
        for (let j = -R - 1; j <= R + 1; j++) {
          const v = bilinear(data, W, H, sx + j * nx, sy + j * ny);
          if (v < 0) { ok = false; break; }
          prof[j + R + 1] = v;
        }
        if (!ok) continue;
        // Edge strength at offset j: brightness drop across the edge in the expected direction,
        // gently favouring positions near the current estimate.
        const strength = (j) => (prof[j + R] - prof[j + R + 2]) * pol;
        let bestJ = 0, bestS = -Infinity;
        for (let j = -R; j <= R; j++) {
          const s = strength(j) * (1 - 0.3 * Math.abs(j) / R);
          if (s > bestS) { bestS = s; bestJ = j; }
        }
        if (strength(bestJ) < 6) continue;
        let off = 0;
        if (bestJ > -R && bestJ < R) {
          const sm = strength(bestJ - 1), s0 = strength(bestJ), sp = strength(bestJ + 1);
          const den = sm - 2 * s0 + sp;
          if (den < 0) off = clamp(0.5 * (sm - sp) / den, -0.5, 0.5);
        }
        const o = bestJ + off;
        pts.push([sx + o * nx, sy + o * ny]);
      }
      if (pts.length >= Math.max(5, 0.4 * M)) {
        const line = robustLine(pts);
        lines.push(line || { px: a[0], py: a[1], dx: ux, dy: uy });
      } else {
        lines.push({ px: a[0], py: a[1], dx: ux, dy: uy });
      }
    }
    const out = [];
    for (let i = 0; i < 4; i++) {
      const l1 = lines[(i + 3) % 4], l2 = lines[i];
      const p = lineIntersection([l1.px, l1.py], [l1.px + l1.dx, l1.py + l1.dy], [l2.px, l2.py], [l2.px + l2.dx, l2.py + l2.dy]);
      if (!p) return null;
      out.push(p);
    }
    // Sanity: moderate moves only (the caller checks bigger ones against the picture), still a
    // convex quad with sane angles.
    const maxMove = Math.max(3, 0.08 * longSide);
    for (let i = 0; i < 4; i++) if (dist(out[i], quad[i]) > maxMove) return null;
    if (!isConvexQuad(out)) return null;
    for (const ang of interiorAngles(out)) if (ang < ctx.opts.minAngle || ang > ctx.opts.maxAngle) return null;
    return out;
  }

  function bilinear(data, W, H, x, y) {
    if (!(x >= 0 && y >= 0 && x <= W - 1 && y <= H - 1)) return -1;
    const x0 = Math.floor(x), y0 = Math.floor(y);
    const x1 = x0 + 1 < W ? x0 + 1 : x0, y1 = y0 + 1 < H ? y0 + 1 : y0;
    const fx = x - x0, fy = y - y0;
    const r0 = y0 * W, r1 = y1 * W;
    return (data[r0 + x0] * (1 - fx) + data[r0 + x1] * fx) * (1 - fy) +
      (data[r1 + x0] * (1 - fx) + data[r1 + x1] * fx) * fy;
  }

  /** Total-least-squares line through points; refit twice without outliers. */
  function robustLine(points) {
    let pts = points;
    let line = fitLineTLS(pts);
    for (let it = 0; it < 3 && line; it++) {
      const res = pts.map((p) => Math.abs((p[0] - line.px) * line.dy - (p[1] - line.py) * line.dx));
      const sorted = res.slice().sort((x, y) => x - y);
      const med = sorted[sorted.length >> 1];
      const lim = Math.max(0.75, 2.5 * med);
      const kept = pts.filter((p, i) => res[i] <= lim);
      if (kept.length === pts.length || kept.length < 4) break;
      pts = kept;
      line = fitLineTLS(pts);
    }
    return line;
  }

  function fitLineTLS(pts) {
    const n = pts.length;
    if (n < 2) return null;
    let mx = 0, my = 0;
    for (const p of pts) { mx += p[0]; my += p[1]; }
    mx /= n; my /= n;
    let sxx = 0, sxy = 0, syy = 0;
    for (const p of pts) {
      const dx = p[0] - mx, dy = p[1] - my;
      sxx += dx * dx; sxy += dx * dy; syy += dy * dy;
    }
    const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    return { px: mx, py: my, dx: Math.cos(ang), dy: Math.sin(ang) };
  }

  // =====================================================================================
  // Output size and aspect ratio
  // =====================================================================================

  /** Typical phone focal length in units of the long image side (iPhone main camera ≈ 0.75 for
   *  photos, ≈ 0.8 for the video stream). Used when the photo itself can't tell us. */
  const DEFAULT_FOCAL = 0.8;

  /**
   * True width/height ratio of the photographed rectangle, from its perspective (Zhang & He,
   * "Whiteboard scanning and image enhancement", 2007), assuming square pixels and the principal point
   * at the image centre.
   *
   * The method also estimates the camera's focal length from the 4 corners, but that estimate is only
   * reliable when BOTH pairs of opposite sides converge clearly. In the most common pose – phone tilted
   * above the page, so only the left/right sides converge – it is ill-conditioned (pure noise). So the
   * estimate is blended with a typical phone focal length, weighted by how strongly both pairs converge.
   * (Simulated with noisy corners this cuts the 90th-percentile shape error from ~70% to a few % for
   * strongly tilted pages, compared with trusting the raw estimate or using edge lengths.)
   * @param px pixel corners TL, TR, BR, BL
   * @returns {{ ratio, focal, focalWeight } | null} null when there is no perspective to correct
   *          (photographed straight on: the edge lengths are right) or the geometry is degenerate.
   */
  function estimateAspectRatio(px, imgW, imgH) {
    if (!px || px.length !== 4) return null;
    const L = Math.max(imgW, imgH);
    const u0 = (imgW - 1) / 2, v0 = (imgH - 1) / 2;
    // Centre on the principal point and scale to ~1 for numerical stability.
    const m = (p) => [(p[0] - u0) / L, (p[1] - v0) / L, 1];
    const m1 = m(px[0]), m2 = m(px[1]), m3 = m(px[3]), m4 = m(px[2]); // (0,0) (w,0) (0,h) (w,h)
    const cr = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const m14 = cr(m1, m4);
    const den2 = dot(cr(m2, m4), m3), den3 = dot(cr(m3, m4), m2);
    if (Math.abs(den2) < 1e-12 || Math.abs(den3) < 1e-12) return null;
    const k2 = dot(m14, m3) / den2;
    const k3 = dot(m14, m2) / den3;
    const n2 = [k2 * m2[0] - m1[0], k2 * m2[1] - m1[1], k2 - 1];
    const n3 = [k3 * m3[0] - m1[0], k3 * m3[1] - m1[1], k3 - 1];
    const len2 = Math.hypot(n2[0], n2[1]), len3 = Math.hypot(n3[0], n3[1]);
    if (!(len2 > 0 && len3 > 0)) return null;
    // Both vanishing points (practically) at infinity: no perspective to measure.
    if (Math.abs(n2[2]) < 1e-3 && Math.abs(n3[2]) < 1e-3) return null;
    // Focal length from the photo, if both directions converge enough to say anything.
    let fEst = NaN;
    if (Math.abs(n2[2] * n3[2]) > 1e-12) {
      const f2 = -(n2[0] * n3[0] + n2[1] * n3[1]) / (n2[2] * n3[2]);
      if (f2 > 0) fEst = Math.sqrt(f2);
    }
    const fOk = fEst >= 0.3 && fEst <= 4;
    // Convergence strength of each pair of sides (≈ 1 / distance of its vanishing point).
    const conv = Math.min(Math.abs(n2[2]) / len2, Math.abs(n3[2]) / len3);
    const weight = fOk ? clamp((conv - 0.03) / 0.15, 0, 1) : 0;
    const f = Math.exp(weight * Math.log(fOk ? fEst : DEFAULT_FOCAL) + (1 - weight) * Math.log(DEFAULT_FOCAL));
    const f2 = f * f;
    const num = n2[0] * n2[0] + n2[1] * n2[1] + f2 * n2[2] * n2[2];
    const den = n3[0] * n3[0] + n3[1] * n3[1] + f2 * n3[2] * n3[2];
    if (!(num > 0 && den > 0)) return null;
    const ratio = Math.sqrt(num / den);
    if (!(ratio > 0.1 && ratio < 10)) return null;
    return { ratio, focal: f * L, focalWeight: weight };
  }

  /**
   * Output size for warping the quad: from the edge lengths (longer of each opposite pair), with the
   * aspect ratio corrected for perspective when that estimate is sane. Never smaller than the measured
   * edges (no resolution lost), long edge capped at maxSide.
   */
  function computeOutputSize(px, imgW, imgH, maxSide) {
    const [tl, tr, br, bl] = px;
    const w0 = Math.max(dist(tl, tr), dist(bl, br), 1);
    const h0 = Math.max(dist(tl, bl), dist(tr, br), 1);
    const edgeRatio = w0 / h0;
    let ratio = edgeRatio, method = 'edges', focal = null;
    const est = estimateAspectRatio(px, imgW, imgH);
    // Sane = within 2.5× of the edge-length shape (edges are off by up to ~2× at a 55° tilt).
    if (est && est.ratio / edgeRatio < 2.5 && edgeRatio / est.ratio < 2.5) {
      ratio = est.ratio; method = 'perspective'; focal = est.focal;
    }
    let h = Math.max(h0, w0 / ratio);
    let w = h * ratio;
    const cap = Number(maxSide) > 0 ? Number(maxSide) : Infinity;
    const s = Math.min(1, cap / Math.max(w, h));
    w = Math.max(1, Math.round(w * s));
    h = Math.max(1, Math.round(h * s));
    return { width: w, height: h, ratio, method, focal };
  }

  // =====================================================================================
  // Warp, rotate, resize
  // =====================================================================================

  /** Fraction of the page trimmed at each edge by warpQuad (0.3%: ~10 px on a 3200 px page). */
  const EDGE_INSET = 0.003;

  /** Perspective-corrects the quad (pixel corners TL, TR, BR, BL) into an outW × outH image.
   *  `inset` (default EDGE_INSET) trims that fraction of the page at every edge. */
  function warpQuad(cv, src, px, outW, outH, interpolation, inset) {
    const s = cv.matFromArray(4, 1, cv.CV_32FC2, [px[0][0], px[0][1], px[1][0], px[1][1], px[2][0], px[2][1], px[3][0], px[3][1]]);
    // Map the quad slightly larger than the output, so the outermost pixels come from just inside the
    // page edge instead of from the blurry paper/table boundary (which B&W turns into dotted lines).
    const k = inset == null ? EDGE_INSET : inset;
    const mx = outW * k, my = outH * k;
    const d = cv.matFromArray(4, 1, cv.CV_32FC2, [-0.5 - mx, -0.5 - my, outW - 0.5 + mx, -0.5 - my,
      outW - 0.5 + mx, outH - 0.5 + my, -0.5 - mx, outH - 0.5 + my]);
    let M = null;
    try {
      M = cv.getPerspectiveTransform(s, d);
      const out = new cv.Mat();
      try {
        cv.warpPerspective(src, out, M, new cv.Size(outW, outH),
          interpolation == null ? cv.INTER_CUBIC : interpolation, cv.BORDER_REPLICATE, new cv.Scalar());
      } catch (err) { out.delete(); throw err; }
      return out;
    } finally {
      s.delete(); d.delete(); safeDelete(M);
    }
  }

  /** Rotates clockwise by 0/90/180/270. Returns `mat` itself for 0, otherwise a new Mat. */
  function rotateMat(cv, mat, rotation) {
    const r = ((Math.round((Number(rotation) || 0) / 90) * 90) % 360 + 360) % 360;
    if (r === 0) return mat;
    const out = new cv.Mat();
    try {
      if (typeof cv.rotate === 'function') {
        cv.rotate(mat, out, r === 90 ? cv.ROTATE_90_CLOCKWISE : r === 180 ? cv.ROTATE_180 : cv.ROTATE_90_COUNTERCLOCKWISE);
      } else if (r === 180) {
        cv.flip(mat, out, -1);
      } else {
        cv.transpose(mat, out);
        cv.flip(out, out, r === 90 ? 1 : 0); // transpose + mirror = quarter turn
      }
    } catch (err) { out.delete(); throw err; }
    return out;
  }

  /** Downscales so the long edge is ≤ maxSide (INTER_AREA by default). Returns `mat` itself if it fits. */
  function resizeToMax(cv, mat, maxSide, interpolation) {
    const long = Math.max(mat.cols, mat.rows);
    if (!(maxSide > 0) || long <= maxSide) return mat;
    const s = maxSide / long;
    const out = new cv.Mat();
    try {
      cv.resize(mat, out, new cv.Size(Math.max(1, Math.round(mat.cols * s)), Math.max(1, Math.round(mat.rows * s))),
        0, 0, interpolation == null ? cv.INTER_AREA : interpolation);
    } catch (err) { out.delete(); throw err; }
    return out;
  }

  // =====================================================================================
  // Filters
  // =====================================================================================

  /**
   * Evens out the paper: estimates the background (paper colour incl. shadows and tint) per channel
   * and divides by it, so the paper becomes white while ink keeps its colour. The background is a
   * morphological close (removes ink, kernel ≈ 1/20 of the short side) on a ¼-size copy, blurred and
   * scaled back up. Works in place on CV_8UC1 or CV_8UC3.
   */
  function normalizeBackground(cv, img) {
    const W = img.cols, H = img.rows;
    const sw = Math.max(4, Math.round(W / 4)), sh = Math.max(4, Math.round(H / 4));
    const small = new cv.Mat(), bg = new cv.Mat(), up = new cv.Mat(), lut = new cv.Mat(1, 256, cv.CV_8UC1);
    let kernel = null;
    try {
      cv.resize(img, small, new cv.Size(sw, sh), 0, 0, cv.INTER_AREA);
      const k = odd(Math.max(3, Math.min(sw, sh) / 20));
      kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(k, k));
      cv.morphologyEx(small, bg, cv.MORPH_CLOSE, kernel, new cv.Point(-1, -1), 1, cv.BORDER_REPLICATE);
      cv.GaussianBlur(bg, bg, new cv.Size(k, k), 0, 0, cv.BORDER_REPLICATE);
      // Floor the background at half the paper level: shadows down to half brightness still turn
      // white, while big dark areas (photos, dark headers – which the close can't remove) are only
      // brightened up to 2× instead of being washed out, and noise in dark areas is not amplified.
      const paper = percentile(histogram(bg, 1), 0.9);
      const floor = clamp(Math.round(paper * 0.5), 16, 255);
      const ld = lut.data;
      for (let v = 0; v < 256; v++) ld[v] = v < floor ? floor : v;
      cv.LUT(bg, lut, bg);
      cv.resize(bg, up, new cv.Size(W, H), 0, 0, cv.INTER_LINEAR);
      cv.divide(img, up, img, 255);
    } finally {
      small.delete(); bg.delete(); up.delete(); lut.delete(); safeDelete(kernel);
    }
  }

  /** Linear stretch so the `lowP` darkest go to 0 and (optionally) the `highP` brightest to 255. */
  function stretch(cv, img, lowP, highP, maxGain) {
    const h = histogram(img, strideFor(img));
    const lo = percentile(h, lowP);
    const hi = highP == null ? 255 : percentile(h, highP);
    if (hi - lo < 8) return;
    const alpha = Math.min(maxGain || 4, 255 / (hi - lo));
    if (Math.abs(alpha - 1) < 1e-3 && lo === 0) return;
    img.convertTo(img, -1, alpha, -lo * alpha);
  }

  /** "Enhanced": white paper, crisp ink, colours kept. In place on CV_8UC3. */
  function enhanceColor(cv, rgb) {
    normalizeBackground(cv, rgb);
    // Contrast stretch: clip ~1% darkest (but never stretch more than ~1.6×, e.g. for a page with
    // almost no ink, where the 1% darkest is still paper).
    const h = histogram(rgb, strideFor(rgb));
    const lo = Math.min(percentile(h, 0.01), 100);
    if (lo > 0) rgb.convertTo(rgb, -1, 255 / (255 - lo), -lo * 255 / (255 - lo));
    const gray = new cv.Mat(), gray3 = new cv.Mat(), soft = new cv.Mat();
    try {
      // Mild saturation boost: push each pixel 25% further away from its own grey level.
      cv.cvtColor(rgb, gray, cv.COLOR_RGB2GRAY);
      cv.cvtColor(gray, gray3, cv.COLOR_GRAY2RGB);
      gray.delete();
      cv.addWeighted(rgb, 1.25, gray3, -0.25, 0, rgb);
      gray3.delete();
      // Light unsharp mask (radius scales with the image so previews look like the final page).
      const sigma = clamp(Math.min(rgb.cols, rgb.rows) / 1600, 0.6, 2.5);
      cv.GaussianBlur(rgb, soft, new cv.Size(0, 0), sigma, sigma, cv.BORDER_REPLICATE);
      cv.addWeighted(rgb, 1.5, soft, -0.5, 0, rgb);
    } finally {
      safeDelete(gray); safeDelete(gray3); soft.delete();
    }
  }

  /**
   * Slider-independent part of a filter (the expensive part, cached by the worker for previews).
   * Input: perspective-corrected RGBA. Output (new Mat): RGB for original/enhanced, gray for gray,
   * background-normalized gray for bw.
   */
  function filterBase(cv, rgba, filter) {
    const out = new cv.Mat();
    try {
      if (filter === 'gray') {
        cv.cvtColor(rgba, out, cv.COLOR_RGBA2GRAY);
        stretch(cv, out, 0.01, 0.99, 4);
      } else if (filter === 'bw') {
        cv.cvtColor(rgba, out, cv.COLOR_RGBA2GRAY);
        normalizeBackground(cv, out);
      } else {
        cv.cvtColor(rgba, out, cv.COLOR_RGBA2RGB);
        if (filter === 'enhanced') enhanceColor(cv, out);
      }
    } catch (err) { out.delete(); throw err; }
    return out;
  }

  /** brightness, contrast −100..100 → convertTo parameters (see CONTRAST_PIVOT). */
  function bcParams(brightness, contrast) {
    const b = clamp(Number(brightness) || 0, -100, 100);
    const c = clamp(Number(contrast) || 0, -100, 100);
    const alpha = 1 + c / 100;
    return { alpha, beta: b * 1.28 + (1 - alpha) * CONTRAST_PIVOT, b, c };
  }

  /** Brightness/contrast in place on a CV_8UC1/CV_8UC3 Mat (never on RGBA: it would change alpha). */
  function applyBrightnessContrast(cv, mat, brightness, contrast) {
    const { alpha, beta, b, c } = bcParams(brightness, contrast);
    if (!b && !c) return mat;
    mat.convertTo(mat, -1, alpha, beta);
    return mat;
  }

  /**
   * Slider part of a filter: brightness/contrast (+ threshold for B&W) → new RGBA Mat.
   * `base` is left untouched unless `inPlace` is true (then it may be modified, never deleted).
   */
  function filterFinish(cv, base, filter, brightness, contrast, inPlace) {
    const { alpha, beta, b, c } = bcParams(brightness, contrast);
    let adj = base;
    const tmp = [];
    try {
      if (b || c) {
        if (inPlace) base.convertTo(base, -1, alpha, beta);
        else { adj = new cv.Mat(); tmp.push(adj); base.convertTo(adj, -1, alpha, beta); }
      }
      const out = new cv.Mat();
      try {
        if (filter === 'bw') {
          const bin = new cv.Mat();
          tmp.push(bin);
          const block = clamp(odd(Math.min(adj.cols, adj.rows) / 30), 15, 101);
          // Higher brightness = lighter result: a larger C lowers the threshold (more white).
          const C = 10 + b / 10;
          cv.adaptiveThreshold(adj, bin, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, block, C);
          cv.medianBlur(bin, bin, 3); // remove isolated specks
          cv.cvtColor(bin, out, cv.COLOR_GRAY2RGBA);
        } else {
          cv.cvtColor(adj, out, adj.channels() === 1 ? cv.COLOR_GRAY2RGBA : cv.COLOR_RGB2RGBA);
        }
      } catch (err) { out.delete(); throw err; }
      return out;
    } finally {
      for (const m of tmp) safeDelete(m);
    }
  }

  /** Whole filter: RGBA in → new RGBA out (input untouched). */
  function applyFilter(cv, rgba, filter, brightness, contrast) {
    const base = filterBase(cv, rgba, filter);
    try { return filterFinish(cv, base, filter, brightness, contrast, true); } finally { base.delete(); }
  }

  // =====================================================================================
  // Whole page
  // =====================================================================================

  /**
   * Perspective correction + filter + brightness/contrast + rotation.
   * @param src CV_8UC4 RGBA original. Left untouched, unless opts.consumeSource: then it is deleted
   *            as soon as possible (saves one full-size image of memory) – always, even on errors.
   * @param opts { corners (normalized), rotation, filter, brightness, contrast, maxSide,
   *               interpolation: 'cubic' | 'linear', consumeSource }
   * @returns {{ mat: cv.Mat (RGBA, caller deletes), width, height, method, ratio }}
   */
  function processPage(cv, src, opts) {
    const o = opts || {};
    let warped = null, base = null, finished = null;
    try {
      const W = src.cols, H = src.rows;
      const corners = sanitizeCorners(o.corners);
      const px = corners.map(([x, y]) => [x * W - 0.5, y * H - 0.5]);
      const size = computeOutputSize(px, W, H, o.maxSide);
      const filter = FILTER_IDS.includes(o.filter) ? o.filter : 'original';
      warped = warpQuad(cv, src, px, size.width, size.height, o.interpolation === 'linear' ? cv.INTER_LINEAR : cv.INTER_CUBIC);
      if (o.consumeSource) safeDelete(src);
      base = filterBase(cv, warped, filter);
      warped.delete(); warped = null;
      finished = filterFinish(cv, base, filter, o.brightness, o.contrast, true);
      base.delete(); base = null;
      const rotated = rotateMat(cv, finished, o.rotation);
      if (rotated !== finished) { finished.delete(); }
      finished = null;
      return { mat: rotated, width: rotated.cols, height: rotated.rows, method: size.method, ratio: size.ratio };
    } finally {
      safeDelete(warped); safeDelete(base); safeDelete(finished);
      if (o.consumeSource) safeDelete(src);
    }
  }

  return {
    FILTER_IDS,
    CONTRAST_PIVOT,
    DETECT_DEFAULTS,
    detectDocument,
    orderCorners,
    sanitizeCorners,
    estimateAspectRatio,
    computeOutputSize,
    warpQuad,
    rotateMat,
    resizeToMax,
    normalizeBackground,
    filterBase,
    filterFinish,
    applyFilter,
    applyBrightnessContrast,
    processPage,
    errorMessage,
    // exposed for tests
    _internal: { reduceToQuad, rectPoints, polygonArea, isConvexQuad, interiorAngles, histogram, percentile, bcParams },
  };
}));

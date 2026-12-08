/* Fast frame-to-frame motion (translation) estimate on a small grey patch, so overlays can follow the teeth between two
   model runs. Pure: works on {width,height,data} or a plain grey Float32Array. */
(function (root) {
  'use strict';
  function toGray(img) {
    const n = img.width * img.height, g = new Float32Array(n), d = img.data;
    for (let i = 0; i < n; i++) g[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
    return g;
  }
  /** Best integer shift (dx,dy) with cur(x+dx, y+dy) ≈ ref(x, y), searching ±R, then a parabolic sub-pixel refinement.
      Mean-normalised SAD over the central part of the patch. Returns {dx, dy, err}. */
  function estimate(ref, cur, w, h, R) {
    R = R || 10;
    let mr = 0, mc = 0; for (let i = 0; i < w * h; i++) { mr += ref[i]; mc += cur[i]; } mr /= w * h; mc /= w * h;
    const cost = (dx, dy) => {
      let s = 0, n = 0;
      for (let y = R; y < h - R; y += 2) for (let x = R; x < w - R; x += 2) { s += Math.abs(ref[y * w + x] - mr - (cur[(y + dy) * w + x + dx] - mc)); n++; }
      return s / n;
    };
    let best = { dx: 0, dy: 0, err: cost(0, 0) };
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) { const c = cost(dx, dy); if (c < best.err) best = { dx, dy, err: c }; }
    const sub = (cm, c0, cp) => { const den = cm - 2 * c0 + cp; return den > 1e-9 ? Math.max(-0.5, Math.min(0.5, 0.5 * (cm - cp) / den)) : 0; };
    let fx = 0, fy = 0;
    if (Math.abs(best.dx) < R && Math.abs(best.dy) < R) {
      fx = sub(cost(best.dx - 1, best.dy), best.err, cost(best.dx + 1, best.dy));
      fy = sub(cost(best.dx, best.dy - 1), best.err, cost(best.dx, best.dy + 1));
    }
    return { dx: best.dx + fx, dy: best.dy + fy, err: best.err };
  }
  const api = { toGray, estimate };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.Motion = api;
})(typeof window !== 'undefined' ? window : globalThis);

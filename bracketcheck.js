/* Bracket guidance: tooth typing (central/lateral/canine from the midline), an mm scale without a marker (from the width of
   the central incisors), detection of a real METAL bracket on a tooth, and its offset from the planned position.
   Pure functions; detectBracket works on any {width,height,data(RGBA)}. */
(function (root) {
  'use strict';
  // Average mesio-distal crown widths (mm) used only to turn pixels into mm when no marker is visible.
  const CENTRAL_MM = { upper: 8.5, lower: 5.4 };
  const TYPES = ['central', 'lateral', 'canine'];

  /** Adds t.type ('central'|'lateral'|'canine'|'posterior'), t.side (-1 left / +1 right of the midline), t.distalDir. */
  function typeTeeth(teeth) {
    const up = teeth.filter(t => t.upper).sort((a, b) => cx(a) - cx(b));
    const lo = teeth.filter(t => !t.upper).sort((a, b) => cx(a) - cx(b));
    let mid = null;
    if (up.length >= 2) {                                   // upper centrals: the widest adjacent pair near the middle
      const x0 = cx(up[0]), x1 = cx(up[up.length - 1]); let best = -1;
      for (let i = 0; i + 1 < up.length; i++) {
        const m = (cx(up[i]) + cx(up[i + 1])) / 2; if (up.length > 3 && Math.abs(m - (x0 + x1) / 2) > 0.3 * (x1 - x0)) continue;
        const w = Math.min(width(up[i]), width(up[i + 1])); if (w > best) { best = w; mid = (right(up[i]) + left(up[i + 1])) / 2; }
      }
    }
    if (mid === null && teeth.length) mid = teeth.reduce((s, t) => s + cx(t), 0) / teeth.length;
    [up, lo].forEach(arch => {
      const L = arch.filter(t => cx(t) < mid).reverse(), R = arch.filter(t => cx(t) >= mid);
      [[L, -1], [R, 1]].forEach(([side, sgn]) => side.forEach((t, i) => { t.type = TYPES[i] || 'posterior'; t.side = sgn; }));
    });
    return mid;
  }
  const cx = t => (t.box[0] + t.box[2]) / 2, width = t => t.m ? t.m.width : t.box[2] - t.box[0];
  const left = t => t.box[0], right = t => t.box[2];

  /** px per mm for each arch from its central incisors (null if they were not found). */
  // Widths are not hidden by the lip (only heights are), so clipped crowns are fine here.
  const WIDTH_MM = { upper: { central: 8.5, lateral: 6.5, canine: 7.5 }, lower: { central: 5.4, lateral: 5.9, canine: 6.9 } };
  function archScale(teeth, centralMm) {
    if (centralMm) WIDTH_MM.upper.central = centralMm;
    const out = {};
    ['upper', 'lower'].forEach(a => {
      for (const type of ['central', 'lateral', 'canine']) {             // best reference first
        const c = teeth.filter(t => (a === 'upper') === t.upper && t.type === type);
        if (c.length) { out[a] = c.reduce((s, t) => s + t.m.width, 0) / c.length / WIDTH_MM[a][type]; out[a + 'From'] = type; break; }
      }
    });
    return out;
  }

  // ---- metal bracket detection inside one tooth ----
  const LIN = new Float32Array(256);
  for (let i = 0; i < 256; i++) { const c = i / 255; LIN[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
  const f = t => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  function lab(r, g, b) {
    const R = LIN[r], G = LIN[g], B = LIN[b];
    const fx = f((R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047), fy = f(R * 0.2126 + G * 0.7152 + B * 0.0722), fz = f((R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883);
    return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
  }
  function inPoly(x, y, P) {
    let c = false;
    for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
      const [xi, yi] = P[i], [xj, yj] = P[j];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi + 1e-12) + xi) c = !c;
    }
    return c;
  }
  /** Finds a grey metallic blob inside the tooth outline. expectedAreaPx = bracket face area in px (from the STL size).
      Returns {center:[x,y], areaPx} in image px, or null. */
  function detectBracket(img, tooth, expectedAreaPx) {
    const W = img.width, H = img.height, D = img.data, P = tooth.outline;
    const x0 = Math.max(0, Math.floor(tooth.box[0])), y0 = Math.max(0, Math.floor(tooth.box[1]));
    const x1 = Math.min(W - 1, Math.ceil(tooth.box[2])), y1 = Math.min(H - 1, Math.ceil(tooth.box[3]));
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1; if (bw < 8 || bh < 8) return null;
    const inside = new Uint8Array(bw * bh), C = new Float32Array(bw * bh), Lv = new Float32Array(bw * bh);
    const enamelChroma = [];
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
      if (!inPoly(x0 + x + 0.5, y0 + y + 0.5, P)) continue;
      const o = ((y0 + y) * W + x0 + x) * 4, c = lab(D[o], D[o + 1], D[o + 2]), k = y * bw + x;
      inside[k] = 1; Lv[k] = c[0]; C[k] = Math.hypot(c[1], c[2]); enamelChroma.push(C[k]);
    }
    if (enamelChroma.length < 50) return null;
    enamelChroma.sort((a, b) => a - b);
    const eC = enamelChroma[Math.floor(enamelChroma.length * 0.6)];      // typical enamel chroma (yellowish)
    const thr = Math.min(9, 0.55 * eC);
    const metal = new Uint8Array(bw * bh);
    for (let k = 0; k < bw * bh; k++) if (inside[k] && C[k] < thr && Lv[k] > 22 && Lv[k] < 88) metal[k] = 1;
    // largest 4-connected blob
    const seen = new Uint8Array(bw * bh), q = new Int32Array(bw * bh); let best = null;
    for (let s = 0; s < bw * bh; s++) if (metal[s] && !seen[s]) {
      let h = 0, t = 0, n = 0, sx = 0, sy = 0; q[t++] = s; seen[s] = 1;
      while (h < t) { const c = q[h++], x = c % bw, y = (c / bw) | 0; n++; sx += x; sy += y;
        for (const k of [c - 1, c + 1, c - bw, c + bw]) if (k >= 0 && k < bw * bh && metal[k] && !seen[k] && Math.abs((k % bw) - x) <= 1) { seen[k] = 1; q[t++] = k; } }
      if (!best || n > best.n) best = { n, sx, sy };
    }
    if (!best) return null;
    const ok = best.n >= 0.3 * expectedAreaPx && best.n <= 2.5 * expectedAreaPx;
    if (!ok) return null;
    return { center: [x0 + best.sx / best.n + 0.5, y0 + best.sy / best.n + 0.5], areaPx: best.n };
  }

  // ---- shape matching: find the bracket by its own outline/slot edges (template rendered from the STL) ----
  function grayOf(img, x0, y0, w, h, f) {               // box-downsampled grey, factor f
    const W = img.width, D = img.data, gw = Math.floor(w / f), gh = Math.floor(h / f), g = new Float32Array(gw * gh), C = new Float32Array(gw * gh);
    x0 -= img.ox || 0; y0 -= img.oy || 0;                     // frame coords -> crop coords
    for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
      let s = 0, c = 0, n = 0;
      for (let j = 0; j < f; j++) for (let i = 0; i < f; i++) {
        const xx = x0 + x * f + i, yy = y0 + y * f + j; if (xx < 0 || yy < 0 || xx >= W || yy >= img.height) continue;
        const o = (yy * W + xx) * 4, r = D[o], gg = D[o + 1], b = D[o + 2];
        s += 0.299 * r + 0.587 * gg + 0.114 * b; c += Math.max(r, gg, b) - Math.min(r, gg, b); n++;
      }
      g[y * gw + x] = n ? s / n : 0; C[y * gw + x] = n ? c / n : 0;
    }
    return { g, C, w: gw, h: gh };
  }
  function sobel(g, w, h) {
    const o = new Float32Array(w * h);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = g[i - w + 1] + 2 * g[i + 1] + g[i + w + 1] - g[i - w - 1] - 2 * g[i - 1] - g[i + w - 1];
      const gy = g[i + w - 1] + 2 * g[i + w] + g[i + w + 1] - g[i - w - 1] - 2 * g[i - w] - g[i - w + 1];
      o[i] = Math.hypot(gx, gy);
    }
    return o;
  }
  /** tmpl = {w,h,gray:Float32Array,alpha:Uint8Array} rendered at image scale/orientation, centred.
      Searches the tooth box for the template's edge pattern (normalised cross-correlation on gradient magnitude) and
      requires the matched area to be grey (metal). Returns {center, score, metal} or null. */
  function matchBracket(img, tooth, tmpl, opt) {
    opt = opt || {};
    // keep the search cheap whatever the sizes: template <= ~40 px and <= ~40000 search positions after downsampling
    let bx0 = tooth.box[0], by0 = tooth.box[1], bx1 = tooth.box[2], by1 = tooth.box[3];
    if (opt.center && opt.radius) {                            // only near the planned position: much less work
      bx0 = Math.max(bx0, opt.center[0] - opt.radius); bx1 = Math.min(bx1, opt.center[0] + opt.radius);
      by0 = Math.max(by0, opt.center[1] - opt.radius); by1 = Math.min(by1, opt.center[1] + opt.radius);
      if (bx1 <= bx0 || by1 <= by0) return null;
    }
    const regW = bx1 - bx0 + tmpl.w, regH = by1 - by0 + tmpl.h;
    const f = Math.max(opt.factor || 2, Math.ceil(tmpl.w / 40), Math.ceil(Math.sqrt(regW * regH / 40000)));
    const minScore = opt.minScore || 0.45, maxChroma = opt.maxChroma || 28;
    if (regW * regH > 4e6) return null;                       // absurd size: not a tooth
    const tw = Math.floor(tmpl.w / f), th = Math.floor(tmpl.h / f);
    if (tw < 6 || th < 6) return null;
    // template (downsampled) gradient + mask
    const T = { w: tw, h: th, g: new Float32Array(tw * th), m: new Uint8Array(tw * th) };
    for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
      let s = 0, a = 0;
      for (let j = 0; j < f; j++) for (let i = 0; i < f; i++) { const k = (y * f + j) * tmpl.w + x * f + i; s += tmpl.gray[k]; a += tmpl.alpha[k]; }
      T.g[y * tw + x] = s / (f * f); T.m[y * tw + x] = a / (f * f) > 128 ? 1 : 0;
    }
    const Tg = sobel(T.g, tw, th);
    const idx = []; for (let k = 0; k < tw * th; k++) { const x = k % tw, y = (k / tw) | 0; if (T.m[k] && x > 0 && y > 0 && x < tw - 1 && y < th - 1) idx.push(k); }
    let tm = 0; idx.forEach(k => tm += Tg[k]); tm /= idx.length;
    let tv = 0; idx.forEach(k => tv += (Tg[k] - tm) ** 2); const ts = Math.sqrt(tv);
    if (ts < 1e-6) return null;
    // search area: the tooth box
    const x0 = Math.floor(bx0) - tmpl.w / 2, y0 = Math.floor(by0) - tmpl.h / 2;
    const R = grayOf(img, Math.floor(x0), Math.floor(y0), Math.ceil(bx1 - bx0 + tmpl.w), Math.ceil(by1 - by0 + tmpl.h), f);
    const Rg = sobel(R.g, R.w, R.h);
    let best = null;
    for (let oy = 0; oy + th <= R.h; oy++) for (let ox = 0; ox + tw <= R.w; ox++) {
      let m = 0; for (const k of idx) m += Rg[(oy + ((k / tw) | 0)) * R.w + ox + (k % tw)]; m /= idx.length;
      let num = 0, den = 0;
      for (const k of idx) { const v = Rg[(oy + ((k / tw) | 0)) * R.w + ox + (k % tw)] - m; num += v * (Tg[k] - tm); den += v * v; }
      const sc = den > 1e-6 ? num / (Math.sqrt(den) * ts) : 0;
      if (!best || sc > best.sc) best = { sc, ox, oy };
    }
    if (!best) return null;
    let chroma = 0, eb = 0; for (const k of idx) { const j = (best.oy + ((k / tw) | 0)) * R.w + best.ox + (k % tw); chroma += R.C[j]; eb += Rg[j]; }
    chroma /= idx.length; eb /= idx.length;
    let er = 0; for (let k = 0; k < Rg.length; k++) er += Rg[k]; er /= Rg.length;
    const contrast = eb / (er + 1e-6);                     // metal edges are much sharper than enamel
    const center = [Math.floor(x0) + (best.ox + tw / 2) * f, Math.floor(y0) + (best.oy + th / 2) * f];
    const minContrast = opt.minContrast || 1.6;
    const found = best.sc >= minScore && chroma <= maxChroma && contrast >= minContrast;
    return { found, center, score: best.sc, chroma, contrast };
  }

  /** Offset of the detected bracket from the target, in mm along the tooth axes (+v = gingival, +h = distal). */
  function offsetMm(tooth, center, pxPerMm) {
    const d = [center[0] - tooth.bracket[0], center[1] - tooth.bracket[1]];
    const U = tooth.su || tooth.m.u, Rr = tooth.sr || tooth.m.r;          // slot frame (parallel to the incisal edge)
    const v = (d[0] * U[0] + d[1] * U[1]) / pxPerMm;
    const hr = (d[0] * Rr[0] + d[1] * Rr[1]) / pxPerMm;                   // r points to screen right
    return { v, h: hr * (tooth.side || 1) };                                // positive h = away from the midline = distal
  }

  const api = { WIDTH_MM, typeTeeth, archScale, detectBracket, matchBracket, offsetMm, CENTRAL_MM };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.BracketCheck = api;
})(typeof window !== 'undefined' ? window : globalThis);

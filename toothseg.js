/* Tooth instance segmentation in the browser (YOLO11n-seg trained on the Dentalai dataset, exported to ONNX, run with
   onnxruntime-web) + per-tooth landmarks and bracket position. Postprocessing is pure and runs in Node for tests. */
(function (root) {
  'use strict';

  // ---------- pure postprocessing ----------
  function iou(a, b) {
    const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]), x2 = Math.min(a[2], b[2]), y2 = Math.min(a[3], b[3]);
    const i = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
    return i / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - i + 1e-9);
  }

  /** out0: Float32Array [C x N] with C = 4 + 1 + nm (single class); proto: Float32Array [nm x ph x pw].
      Returns detections in letterbox (input) pixels with a mask sampler. */
  function decode(out0, N, proto, nm, ph, pw, S, opt) {
    const conf = opt.conf || 0.35, iouT = opt.iou || 0.5, maxDet = opt.maxDet || 40;
    let cand = [];
    for (let i = 0; i < N; i++) {
      const s = out0[4 * N + i];
      if (s < conf) continue;
      const cx = out0[i], cy = out0[N + i], w = out0[2 * N + i], h = out0[3 * N + i];
      cand.push({ score: s, box: [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2], i });
    }
    cand.sort((a, b) => b.score - a.score);
    const keep = [];
    for (const c of cand) { if (keep.length >= maxDet) break; if (keep.every(k => iou(k.box, c.box) < iouT)) keep.push(c); }
    const sx = pw / S, sy = ph / S, plane = ph * pw;
    return keep.map(k => {
      const coef = new Float32Array(nm);
      for (let j = 0; j < nm; j++) coef[j] = out0[(5 + j) * N + k.i];
      // mask logits on the prototype grid, only inside the (slightly enlarged) box
      const gx0 = Math.max(0, Math.floor(k.box[0] * sx) - 1), gy0 = Math.max(0, Math.floor(k.box[1] * sy) - 1);
      const gx1 = Math.min(pw - 1, Math.ceil(k.box[2] * sx) + 1), gy1 = Math.min(ph - 1, Math.ceil(k.box[3] * sy) + 1);
      const gw = gx1 - gx0 + 1, gh = gy1 - gy0 + 1, grid = new Float32Array(gw * gh);
      for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
        let v = 0; const o = (gy0 + y) * pw + gx0 + x;
        for (let j = 0; j < nm; j++) v += coef[j] * proto[j * plane + o];
        grid[y * gw + x] = v;
      }
      const sm = new Float32Array(gw * gh);                        // 3x3 binomial blur of the logits
      for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
        let s = 0, w = 0;
        for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
          const xx = x + i, yy = y + j; if (xx < 0 || yy < 0 || xx >= gw || yy >= gh) continue;
          const k = (i ? 1 : 2) * (j ? 1 : 2); s += grid[yy * gw + xx] * k; w += k;
        }
        sm[y * gw + x] = s / w;
      }
      grid.set(sm);
      /** mask logit at a letterbox pixel (bilinear on the prototype grid); outside the box = -inf */
      const at = (x, y) => {
        if (x < k.box[0] || x > k.box[2] || y < k.box[1] || y > k.box[3]) return -1e9;
        const fx = Math.min(Math.max((x + 0.5) * sx - 0.5 - gx0, 0), gw - 1), fy = Math.min(Math.max((y + 0.5) * sy - 0.5 - gy0, 0), gh - 1);
        const x0 = Math.floor(fx), y0 = Math.floor(fy), x1 = Math.min(x0 + 1, gw - 1), y1 = Math.min(y0 + 1, gh - 1), ax = fx - x0, ay = fy - y0;
        return (grid[y0 * gw + x0] * (1 - ax) + grid[y0 * gw + x1] * ax) * (1 - ay) + (grid[y1 * gw + x0] * (1 - ax) + grid[y1 * gw + x1] * ax) * ay;
      };
      return { score: k.score, box: k.box, at };
    });
  }

  /** Rasterises each detection's mask (letterbox px, step 1) and returns the pixel list. */
  function maskPixels(det) {
    const [x0, y0, x1, y1] = det.box.map(Math.round), px = [];
    for (let y = Math.max(0, y0); y <= y1; y++) for (let x = Math.max(0, x0); x <= x1; x++) if (det.at(x, y) > 0) px.push([x + 0.5, y + 0.5]);
    return px;
  }

  /** Landmarks of one crown from its pixels. up = unit vector pointing to the gingiva (screen coords). */
  function landmarks(px, up, contour) {
    const n = px.length; if (n < 30) return null;
    let cx = 0, cy = 0; px.forEach(p => { cx += p[0] / n; cy += p[1] / n; });
    let sxx = 0, syy = 0, sxy = 0;
    px.forEach(p => { const dx = p[0] - cx, dy = p[1] - cy; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; });
    const th = 0.5 * Math.atan2(2 * sxy, sxx - syy), l1 = (sxx + syy) / 2 + Math.hypot((sxx - syy) / 2, sxy), l2 = (sxx + syy) / 2 - Math.hypot((sxx - syy) / 2, sxy);
    let u = [Math.cos(th), Math.sin(th)];
    if (u[0] * up[0] + u[1] * up[1] < 0) u = [-u[0], -u[1]];
    // trust the crown's own long axis only if it is clearly elongated and not far from the arch's "up"
    if (l1 < 1.4 * l2 || u[0] * up[0] + u[1] * up[1] < Math.cos(35 * Math.PI / 180)) u = up.slice();
    let r = [-u[1], u[0]]; if (r[0] < 0) r = [-r[0], -r[1]];
    const E = contour && contour.length > 20 ? contour : px, ne = E.length;   // extremes from the smooth contour
    let smin = Infinity, smax = -Infinity; const T = new Float32Array(ne), S = new Float32Array(ne);
    for (let k = 0; k < ne; k++) { const dx = E[k][0] - cx, dy = E[k][1] - cy; T[k] = dx * u[0] + dy * u[1]; S[k] = dx * r[0] + dy * r[1]; if (S[k] < smin) smin = S[k]; if (S[k] > smax) smax = S[k]; }
    const sMid = (smin + smax) / 2, band = 0.2 * (smax - smin);
    let tmin = Infinity, tmax = -Infinity, tl = 0, tln = 0, tr = 0, trn = 0;
    for (let k = 0; k < ne; k++) {
      if (Math.abs(S[k] - sMid) < band) { if (T[k] < tmin) tmin = T[k]; if (T[k] > tmax) tmax = T[k]; }
      if (S[k] < smin + 1.5) { tl += T[k]; tln++; }
      if (S[k] > smax - 1.5) { tr += T[k]; trn++; }
    }
    const P = (t, s) => [cx + u[0] * t + r[0] * s, cy + u[1] * t + r[1] * s];
    // incisal-edge direction: principal axis of the outline points in the incisal 15 % of the crown (central 70 %)
    let inc = r.slice();
    { const span = tmax - tmin, sw = smax - smin; let n2 = 0, mx = 0, my = 0; const pts = [];
      for (let k = 0; k < ne; k++) if (T[k] <= tmin + 0.15 * span && Math.abs(S[k] - sMid) < 0.35 * sw) { pts.push(E[k]); mx += E[k][0]; my += E[k][1]; n2++; }
      if (n2 >= 6) {
        mx /= n2; my /= n2; let a2 = 0, b2 = 0, c2 = 0;
        pts.forEach(p => { const dx = p[0] - mx, dy = p[1] - my; a2 += dx * dx; b2 += dy * dy; c2 += dx * dy; });
        const th2 = 0.5 * Math.atan2(2 * c2, a2 - b2); let d = [Math.cos(th2), Math.sin(th2)];
        if (d[0] * r[0] + d[1] * r[1] < 0) d = [-d[0], -d[1]];
        if (d[0] * r[0] + d[1] * r[1] > Math.cos(30 * Math.PI / 180)) inc = d;   // ignore implausible tilts (> 30 deg)
      } }
    const pad = E === px ? 0.5 : 0;
    return { centroid: [cx, cy], u, r, inc, incisal: P(tmin - pad, sMid), gingival: P(tmax + pad, sMid), left: P(tl / tln, smin - pad), right: P(tr / trn, smax + pad) };
  }

  /** Upper/lower decision per tooth (a tooth with an overlapping tooth below it is upper), gum direction, landmarks. */
  function analyse(dets, opt) {
    opt = opt || {};
    const teeth = dets.map(d => ({ det: d, px: maskPixels(d) })).filter(t => t.px.length >= 30);
    teeth.forEach(t => { let cx = 0, cy = 0; t.px.forEach(p => { cx += p[0]; cy += p[1]; }); t.c = [cx / t.px.length, cy / t.px.length]; t.h = t.det.box[3] - t.det.box[1]; });
    // drop non-teeth: much bigger than a typical tooth (retractor, lip) or far away from every other tooth
    if (teeth.length >= 4) {
      const area = t => t.px.length, medA = teeth.map(area).sort((a, b) => a - b)[teeth.length >> 1];
      const medW = teeth.map(t => t.det.box[2] - t.det.box[0]).sort((a, b) => a - b)[teeth.length >> 1];
      for (let i = teeth.length - 1; i >= 0; i--) {
        const t = teeth[i], dn = Math.min(...teeth.filter(o => o !== t).map(o => Math.hypot(o.c[0] - t.c[0], o.c[1] - t.c[1])));
        if (area(t) > 4 * medA || dn > 3 * medW) teeth.splice(i, 1);
      }
    }
    const medH = teeth.length ? teeth.map(t => t.h).sort((a, b) => a - b)[teeth.length >> 1] : 0;
    // fallback split: the largest vertical gap between tooth centres
    const ys = teeth.map(t => t.c[1]).sort((a, b) => a - b); let gap = 0, cut = Infinity;
    for (let i = 1; i < ys.length; i++) if (ys[i] - ys[i - 1] > gap) { gap = ys[i] - ys[i - 1]; cut = (ys[i] + ys[i - 1]) / 2; }
    const splitOk = gap > 0.35 * medH;
    teeth.forEach(t => {
      const [a0, , a1] = t.det.box; let below = 0, above = 0;
      teeth.forEach(o => {
        if (o === t) return;
        const ov = Math.min(a1, o.det.box[2]) - Math.max(a0, o.det.box[0]);
        if (ov < 0.3 * Math.min(a1 - a0, o.det.box[2] - o.det.box[0])) return;
        if (o.c[1] > t.c[1] + 0.4 * medH) below++; else if (o.c[1] < t.c[1] - 0.4 * medH) above++;
      });
      t.upper = below > above ? true : above > below ? false : (splitOk ? t.c[1] < cut : (opt.defaultUpper !== false));
    });
    const midX = teeth.length ? teeth.reduce((s, t) => s + t.c[0], 0) / teeth.length : 0;
    const out = [];
    teeth.forEach(t => {
      const contour = outline(t.px);
      const L = landmarks(t.px, t.upper ? [0, -1] : [0, 1], contour); if (!L) return;
      const leftIsMesial = Math.abs(L.left[0] - midX) < Math.abs(L.right[0] - midX);
      out.push({ score: t.det.score, box: t.det.box, upper: t.upper, outline: contour,
        incisal: L.incisal, gingival: L.gingival, mesial: leftIsMesial ? L.left : L.right, distal: leftIsMesial ? L.right : L.left, u: L.u, r: L.r, inc: L.inc });
    });
    return out;
  }

  /** Ordered outer contour of the pixel set (Moore-neighbour tracing), smoothed with a circular moving average. */
  function outline(px, win) {
    win = win || 9;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    px.forEach(p => { const x = p[0] | 0, y = p[1] | 0; if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; });
    const W = x1 - x0 + 3, H = y1 - y0 + 3, g = new Uint8Array(W * H);
    px.forEach(p => { g[((p[1] | 0) - y0 + 1) * W + (p[0] | 0) - x0 + 1] = 1; });
    // keep the largest blob only
    const lab = new Int32Array(W * H), q = new Int32Array(W * H); let best = 0, bestN = 0, id = 0;
    for (let i = 0; i < W * H; i++) if (g[i] && !lab[i]) {
      id++; let h = 0, t = 0, n = 0; q[t++] = i; lab[i] = id;
      while (h < t) { const c = q[h++]; n++; for (const d of [-1, 1, -W, W]) { const k = c + d; if (g[k] && !lab[k]) { lab[k] = id; q[t++] = k; } } }
      if (n > bestN) { bestN = n; best = id; }
    }
    let start = -1; for (let i = 0; i < W * H; i++) if (lab[i] === best) { start = i; break; }
    if (start < 0) return [];
    const dirs = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
    const inside = (x, y) => x >= 0 && y >= 0 && x < W && y < H && lab[y * W + x] === best;
    let cx = start % W, cy = (start / W) | 0, dir = 7; const pts = [];
    for (let guard = 0; guard < 4 * W * H; guard++) {
      pts.push([cx, cy]);
      let found = false;
      for (let k = 0; k < 8; k++) {
        const d = (dir + 6 + k) % 8, nx = cx + dirs[d][0], ny = cy + dirs[d][1];
        if (inside(nx, ny)) { cx = nx; cy = ny; dir = d; found = true; break; }
      }
      if (!found || (cx === start % W && cy === ((start / W) | 0) && pts.length > 2)) break;
    }
    const n = pts.length, h = Math.min(win >> 1, Math.max(1, n >> 3)), out = [];
    for (let i = 0; i < n; i++) {
      let sx = 0, sy = 0;
      for (let k = -h; k <= h; k++) { const p = pts[(i + k + n) % n]; sx += p[0]; sy += p[1]; }
      out.push([sx / (2 * h + 1) + x0 - 1 + 0.5, sy / (2 * h + 1) + y0 - 1 + 0.5]);
    }
    return out;
  }

  // ---------- browser side ----------
  let lb = null;
  async function load(url) {
    const ort = root.ort; ort.env.wasm.numThreads = 1; ort.env.wasm.proxy = !!root.Worker;   // run the model in a worker: UI never blocks ort.env.wasm.wasmPaths = new URL(root.ORT_WASM_PATH || 'vendor/ort/', root.location.href).href;
    return ort.InferenceSession.create(url, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
  }
  /** source: video / image / canvas. Returns teeth in SOURCE pixel coordinates. */
  async function detect(session, source, sw, sh, opt) {
    opt = opt || {};
    const tStart = performance.now(), S = opt.size || 640, ort = root.ort;
    if (!lb) { lb = document.createElement('canvas'); lb.width = lb.height = S; }
    const g = lb.getContext('2d', { willReadFrequently: true });
    const r = Math.min(S / sw, S / sh), nw = Math.round(sw * r), nh = Math.round(sh * r), dx = (S - nw) / 2, dy = (S - nh) / 2;
    g.fillStyle = 'rgb(114,114,114)'; g.fillRect(0, 0, S, S); g.drawImage(source, dx, dy, nw, nh);
    const px = g.getImageData(0, 0, S, S).data, input = new Float32Array(3 * S * S), A = S * S;
    for (let i = 0; i < A; i++) { input[i] = px[i * 4] / 255; input[A + i] = px[i * 4 + 1] / 255; input[2 * A + i] = px[i * 4 + 2] / 255; }
    const tPre = performance.now() - tStart, t0 = performance.now();
    const res = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, S, S]) });
    const o0 = res[session.outputNames[0]], o1 = res[session.outputNames[1]];
    const N = o0.dims[2], nm = o1.dims[1], ph = o1.dims[2], pw = o1.dims[3];
    const tRun = performance.now() - t0, t1 = performance.now();
    const dets = decode(o0.data, N, o1.data, nm, ph, pw, S, opt);
    const teeth = analyse(dets, opt);
    const back = p => [(p[0] - dx) / r, (p[1] - dy) / r];
    teeth.forEach(t => {
      ['incisal', 'gingival', 'mesial', 'distal'].forEach(k => { t[k] = back(t[k]); });
      t.box = [...back([t.box[0], t.box[1]]), ...back([t.box[2], t.box[3]])];
      t.outline = t.outline.map(back);
    });
    return { teeth, ms: performance.now() - t0, t: { pre: tPre, run: tRun, post: performance.now() - t1 } };
  }

  const api = { decode, maskPixels, landmarks, analyse, load, detect, iou };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.ToothSeg = api;
})(typeof window !== 'undefined' ? window : globalThis);

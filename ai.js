/* Bracket AI: live tooth segmentation -> per-tooth landmarks -> automatic bracket position. No marker required.
   Optional: if a printed ArUco marker (id 7) is visible, values are also given in mm (approximate, marker plane). */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const canvas = $('view'), ctx = canvas.getContext('2d'), video = $('cam');
  const S = { running: false, demo: null, dpr: 1, cw: 0, ch: 0, s: 1, ox: 0, oy: 0, sw: 0, sh: 0 };
  let session = null, busy = false, held = false, teeth = [], lastMs = 0, selected = -1, pxPerMm = 0, mmAt = 0;
  const store = { get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch (e) { return d; } },
                  set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} } };
  ['vKey', 'hKey', 'conf', 'markerMm'].forEach(id => { $(id).value = store.get('ai_' + id, $(id).value); $(id).addEventListener('change', () => { store.set('ai_' + id, $(id).value); planAll(); }); });
  const markerDet = new AR.Detector({ dictionaryName: 'ARUCO_MIP_36h12' });
  const scratch = document.createElement('canvas'), sctx = scratch.getContext('2d', { willReadFrequently: true });
  const shown = document.createElement('canvas'), shctx = shown.getContext('2d');   // the frame the current teeth belong to

  // ---------- model ----------
  ToothSeg.load('models/tooth-seg.onnx').then(s => { session = s; $('load').textContent = 'AI model ready.'; status(); })
    .catch(e => { $('load').textContent = 'Could not load the AI model: ' + (e && e.message || e); });

  // ---------- sources ----------
  async function startCamera() {
    $('err').textContent = '';
    try {
      const st = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
      video.srcObject = st; await video.play(); S.demo = null; begin();
    } catch (e) { $('err').textContent = 'Camera error: ' + (e && e.message || e) + '. Allow camera access (HTTPS required).'; }
  }
  function startDemo() {
    const img = new Image();
    img.onload = () => { S.demo = img; begin(); };
    img.src = 'samples/frontal.jpg';
  }
  function begin() { $('start').hidden = true; S.running = true; requestAnimationFrame(loop); }
  $('startBtn').addEventListener('click', startCamera);
  $('demoBtn').addEventListener('click', startDemo);

  const src = () => S.demo || video;
  const srcW = () => S.demo ? S.demo.naturalWidth : video.videoWidth;
  const srcH = () => S.demo ? S.demo.naturalHeight : video.videoHeight;

  // ---------- layout ----------
  function layout() {
    const dpr = Math.min(window.devicePixelRatio || 1, 3), cw = innerWidth, ch = innerHeight;
    if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) { canvas.width = Math.round(cw * dpr); canvas.height = Math.round(ch * dpr); }
    Object.assign(S, { dpr, cw, ch, sw: srcW(), sh: srcH() });
    S.s = (S.demo ? Math.min : Math.max)(cw / S.sw, ch / S.sh);
    S.ox = (cw - S.sw * S.s) / 2; S.oy = (ch - S.sh * S.s) / 2;
  }
  const toScreen = p => [p[0] * S.s + S.ox, p[1] * S.s + S.oy];
  const toSrc = (x, y) => [(x - S.ox) / S.s, (y - S.oy) / S.s];

  // ---------- detection ----------
  async function runDetection() {
    if (!session || busy || held) return;
    busy = true;
    try {
      const sw = srcW(), sh = srcH();
      if (scratch.width !== sw || scratch.height !== sh) { scratch.width = sw; scratch.height = sh; }
      sctx.drawImage(src(), 0, 0, sw, sh);                     // freeze one frame for both the model and the marker
      const r = await ToothSeg.detect(session, scratch, sw, sh, { size: 512, conf: parseFloat($('conf').value) || 0.4 });
      if (shown.width !== sw || shown.height !== sh) { shown.width = sw; shown.height = sh; }
      shctx.drawImage(scratch, 0, 0);                         // show exactly the analysed frame with its overlay
      teeth = stabilise(teeth, r.teeth); lastMs = r.ms; planAll(); findScale(sw, sh);
      if (selected >= teeth.length) selected = -1;
    } catch (e) { $('err').textContent = String(e && e.message || e); }
    busy = false;
  }
  const KEYS = ['incisal', 'gingival', 'mesial', 'distal'];
  function stabilise(prev, next) {
    if (S.demo) return next;                                   // still photo: nothing to stabilise
    next.forEach(t => {
      let best = null, bi = 0.5;
      prev.forEach(p => { const i = ToothSeg.iou(p.box, t.box); if (i > bi) { bi = i; best = p; } });
      if (!best) return;
      const w = t.box[2] - t.box[0];
      const move = Math.max(...KEYS.map(k => Math.hypot(t[k][0] - best[k][0], t[k][1] - best[k][1])));
      const a = move < 0.06 * w ? 0.35 : move < 0.15 * w ? 0.6 : 1;   // jitter -> heavy smoothing, real motion -> follow
      KEYS.forEach(k => { t[k] = [best[k][0] * (1 - a) + t[k][0] * a, best[k][1] * (1 - a) + t[k][1] * a]; });
    });
    return next;
  }
  function planAll() {
    teeth.forEach(t => {
      const m = Tooth.measure({ incisal: t.incisal, gingival: t.gingival, mesial: t.mesial, distal: t.distal });
      const p = Tooth.plan(m, $('vKey').value, $('hKey').value, 0);
      t.m = m; t.bracket = p.point; t.fromIncisalPx = p.mmFromIncisal;   // "mm" here = source pixels
      t.clipped = m.height < 0.85 * m.width;                       // crowns are taller than wide: this one looks cut off
    });
    showInfo();
  }
  function findScale(sw, sh) {          // optional printed marker -> px per mm (approximate)
    const dw = Math.min(960, sw), dh = Math.round(sh * dw / sw);
    const c = document.createElement('canvas'); c.width = dw; c.height = dh; const g = c.getContext('2d');
    g.drawImage(scratch, 0, 0, dw, dh);
    const m = markerDet.detect(g.getImageData(0, 0, dw, dh)).filter(x => x.id === 7)[0];
    if (!m) return;
    const k = sw / dw, P = m.corners.map(p => [p.x * k, p.y * k]);
    let side = 0; for (let i = 0; i < 4; i++) side += Math.hypot(P[i][0] - P[(i + 1) % 4][0], P[i][1] - P[(i + 1) % 4][1]) / 4;
    pxPerMm = side / (parseFloat($('markerMm').value) || 20); mmAt = performance.now();
  }
  const haveMm = () => pxPerMm > 0 && performance.now() - mmAt < 3000;

  // ---------- drawing ----------
  function draw() {
    ctx.setTransform(S.dpr, 0, 0, S.dpr, 0, 0);
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, S.cw, S.ch);
    ctx.drawImage(shown.width ? shown : src(), S.ox, S.oy, S.sw * S.s, S.sh * S.s);
    teeth.forEach((t, i) => {
      const sel = i === selected;
      if (($('showOutline').checked || sel) && t.outline.length > 2) {
        ctx.beginPath();
        t.outline.forEach((p, k) => { const q = toScreen(p); k ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]); });
        ctx.closePath(); ctx.lineJoin = 'round'; ctx.lineWidth = sel ? 2.5 : 1.8;
        ctx.strokeStyle = sel ? 'rgba(255,210,77,.95)' : t.clipped ? 'rgba(255,150,60,.95)' : 'rgba(0,220,255,.9)'; ctx.stroke();
      }
      // bracket: a small pad aligned with the tooth axis, ~35% of the crown width
      const w = 0.35 * t.m.width, h = Math.min(0.25 * t.m.height, w), u = t.m.u, r = t.m.r, b = t.bracket;
      const q = [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]].map(([a, c]) => toScreen([b[0] + r[0] * a + u[0] * c, b[1] + r[1] * a + u[1] * c]));
      ctx.beginPath(); q.forEach((p, k) => k ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])); ctx.closePath();
      ctx.fillStyle = sel ? 'rgba(255,210,77,.75)' : 'rgba(40,200,255,.6)'; ctx.fill();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.2; ctx.stroke();
      if (sel) ['incisal', 'gingival', 'mesial', 'distal'].forEach((k, j) => {
        const p = toScreen(t[k]); ctx.fillStyle = ['#ff4d4d', '#4dff88', '#4da6ff', '#ffd24d'][j];
        ctx.beginPath(); ctx.arc(p[0], p[1], 5, 0, 7); ctx.fill(); ctx.strokeStyle = '#fff'; ctx.stroke();
      });
    });
  }

  function status() {
    $('status').textContent = !session ? 'Model: loading…' : !S.running ? 'Model ready' :
      'Teeth: ' + teeth.length + (lastMs ? ' · ' + Math.round(lastMs) + ' ms' : '') + (held ? ' · HOLD' : '') + (haveMm() ? ' · marker: mm on' : '');
    $('status').className = 'chip ' + (teeth.length ? 'ok' : 'bad');
    const clipped = teeth.filter(t => t.clipped).length;
    if (S.running) $('hint').textContent = !teeth.length ? 'Point the camera at the teeth (frontal view).'
      : clipped ? clipped + ' tooth/teeth look cut off (orange): the gum line is hidden. Use a retractor and good light.'
      : selected < 0 ? 'Bracket placed on each tooth. Tap a tooth for details.' : 'Tap another tooth, or tap outside to close.';
  }
  function showInfo() {
    const r = $('result'), t = teeth[selected];
    if (!t) { r.hidden = true; return; }
    const f = v => haveMm() ? (v / pxPerMm).toFixed(1) + ' mm' : Math.round(v) + ' px';
    const pct = Math.round(100 * t.fromIncisalPx / Math.max(t.m.height, 1e-6));
    r.hidden = false;
    r.textContent = (t.upper ? 'Upper' : 'Lower') + ' tooth (confidence ' + Math.round(t.score * 100) + '%)\n' +
      (t.clipped ? 'WARNING: crown looks cut off (lip/gum hides it) - bracket position not reliable\n' : '') +
      'Crown height: ' + f(t.m.height) + ' · width: ' + f(t.m.width) + '\n' +
      'Bracket: ' + $('vKey').value + ' / ' + $('hKey').value + ' = ' + pct + '% of the crown from the incisal edge' +
      (haveMm() ? ' (' + f(t.fromIncisalPx) + ')' : '') + (haveMm() ? '\nmm values are approximate (marker plane).' : '');
  }

  // ---------- loop / input ----------
  function loop() {
    if (S.running) requestAnimationFrame(loop);
    if (!S.demo && (video.readyState < 2 || !video.videoWidth)) return;
    layout(); if (!held) runDetection(); draw(); status();
  }
  canvas.addEventListener('click', e => {
    const p = toSrc(e.clientX, e.clientY); let best = -1, bd = Infinity;
    teeth.forEach((t, i) => { const [x0, y0, x1, y1] = t.box; if (p[0] >= x0 && p[0] <= x1 && p[1] >= y0 && p[1] <= y1) { const d = Math.hypot(p[0] - t.bracket[0], p[1] - t.bracket[1]); if (d < bd) { bd = d; best = i; } } });
    selected = best; showInfo(); status();
  });
  $('hold').addEventListener('click', () => { held = !held; $('hold').textContent = held ? '▶' : '⏸'; status(); });

  window.__ai = { teeth: () => teeth, ready: () => !!session, select: i => { selected = i; showInfo(); }, toScreen };
})();

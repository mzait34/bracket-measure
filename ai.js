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
  ['vKey', 'hKey', 'conf', 'markerMm', 'tolMm', 'centralMm', 'mm_central', 'mm_lateral', 'mm_canine'].forEach(id => { $(id).value = store.get('ai_' + id, $(id).value); $(id).addEventListener('change', () => { store.set('ai_' + id, $(id).value); planAll(); if (shown.width) { checkBrackets(shown.width, shown.height); while (bq) stepBrackets(); } }); });
  const markerDet = new AR.Detector({ dictionaryName: 'ARUCO_MIP_36h12' });
  const scratch = document.createElement('canvas'), sctx = scratch.getContext('2d', { willReadFrequently: true });
  const shown = document.createElement('canvas'), shctx = shown.getContext('2d');   // the frame the current teeth belong to

  // ---------- bracket sprites (rendered from the STL files, see train/stl_to_sprite.py) ----------
  const SPR = {};
  fetch('brackets/brackets.json?v=19').then(r => r.json()).then(meta => Object.entries(meta).forEach(([k, m]) => {
    const im = new Image(); im.onload = () => { SPR[k] = { img: im, ...m }; }; im.src = m.png;
  })).catch(() => {});
  let scales = {};
  const sprFor = t => SPR[t.type] || null;

  // ---------- model ----------
  ToothSeg.load('models/tooth-seg.onnx?v=19').then(s => { session = s; $('load').textContent = 'AI model ready.'; status(); })
    .catch(e => { $('load').textContent = 'Could not load the AI model: ' + (e && e.message || e); });

  // ---------- sources ----------
  let facing = 'environment';
  // camera chooser: names are only available after the first permission grant
  async function listCameras() {
    try {
      const sel = $('camSel'), keep = sel.value || store.get('ai_cam', '');
      const cams = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
      sel.innerHTML = '<option value="">Default (back camera)</option>' + cams.map((c, i) => '<option value="' + c.deviceId + '">' + (c.label || 'Camera ' + (i + 1)) + '</option>').join('');
      if (cams.some(c => c.deviceId === keep)) sel.value = keep;
    } catch (e) {}
  }
  $('camSel').addEventListener('change', () => { store.set('ai_cam', $('camSel').value); if (S.running && !S.demo) { facing = 'environment'; startCamera(); } });
  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) navigator.mediaDevices.addEventListener('devicechange', listCameras);
  listCameras();
  async function startCamera() {
    $('err').textContent = '';
    try {
      if (video.srcObject) video.srcObject.getTracks().forEach(t => t.stop());
      const dev = $('camSel').value;
      const v = dev && facing === 'environment' ? { deviceId: { exact: dev } } : { facingMode: { ideal: facing } };
      const st = await navigator.mediaDevices.getUserMedia({ audio: false, video: { ...v, width: { ideal: 1920 }, height: { ideal: 1080 } } });
      listCameras();
      video.srcObject = st; await video.play(); S.demo = null; teeth = []; if (!S.running) begin(); setupTorch(st); $('flip').hidden = false; $('shot').hidden = false; S.mirror = facing === 'user';
    } catch (e) { $('err').textContent = 'Camera error: ' + (e && e.message || e) + '. Allow camera access (HTTPS required).'; }
  }
  function startDemo() {
    const img = new Image();
    img.onload = () => { S.demo = img; S.mirror = false; $('shot').hidden = false; begin(); };
    img.src = 'samples/frontal.jpg';
  }
  // ---------- flash (torch) ----------
  let torchOn = false, torchTrack = null;
  function setupTorch(stream) {
    torchTrack = stream.getVideoTracks()[0];
    const caps = torchTrack && torchTrack.getCapabilities ? torchTrack.getCapabilities() : {};
    $('torch').hidden = false;                              // shown always on camera; tells the user if the phone refuses
    $('torch').dataset.supported = caps && 'torch' in caps ? '1' : '0';
  }
  $('torch').addEventListener('click', async () => {
    const want = !torchOn;
    let hw = false;
    if (torchTrack && $('torch').dataset.supported === '1') {
      try { await torchTrack.applyConstraints({ advanced: [{ torch: want }] }); hw = true; } catch (e) { hw = false; }
    }
    // no LED (front camera, or Safari refuses it): light the face with a bright white screen frame instead
    $('ring').hidden = hw || !want;
    torchOn = want; $('torch').classList.toggle('on', torchOn);
    if (want && !hw) note('Screen light on (this camera has no usable flash). Turn the screen brightness up.');
  });
  $('flip').addEventListener('click', () => {
    facing = facing === 'environment' ? 'user' : 'environment';
    torchOn = false; $('torch').classList.remove('on'); $('ring').hidden = true; startCamera();
  });
  let noteUntil = 0;
  function note(t) { $('hint').textContent = t; noteUntil = performance.now() + 4000; }
  function begin() { $('start').hidden = true; S.running = true; keepAwake(); requestAnimationFrame(loop); }
  $('startBtn').addEventListener('click', () => { facing = 'environment'; startCamera(); });
  $('selfieBtn').addEventListener('click', () => { facing = 'user'; startCamera(); });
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
  // shift = how far the image moved (source px) since the analysed frame; overlays follow it between model runs
  let shift = [0, 0];
  const eff = () => (S.demo || held ? [0, 0] : shift);
  const toScreen = p => { const e = eff(), x = (p[0] + e[0]) * S.s + S.ox, y = (p[1] + e[1]) * S.s + S.oy; return [S.mirror ? S.cw - x : x, y]; };
  const toSrc = (x, y) => { const e = eff(); return [((S.mirror ? S.cw - x : x) - S.ox) / S.s - e[0], (y - S.oy) / S.s - e[1]]; };

  // ---------- motion tracking between model runs ----------
  const mcv = document.createElement('canvas'), mctx = mcv.getContext('2d', { willReadFrequently: true });
  let mref = null;
  function setMotionRef(sw, sh) {
    shift = [0, 0]; mref = null;
    if (!teeth.length || S.demo) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    teeth.forEach(t => { x0 = Math.min(x0, t.box[0]); y0 = Math.min(y0, t.box[1]); x1 = Math.max(x1, t.box[2]); y1 = Math.max(y1, t.box[3]); });
    const mx = 0.25 * (x1 - x0), my = 0.4 * (y1 - y0);
    const roi = [Math.max(0, x0 - mx), Math.max(0, y0 - my), Math.min(sw, x1 + mx), Math.min(sh, y1 + my)];
    const q = Math.min(1, 140 / Math.max(roi[2] - roi[0], roi[3] - roi[1]));
    const pw = Math.max(24, Math.round((roi[2] - roi[0]) * q)), ph = Math.max(24, Math.round((roi[3] - roi[1]) * q));
    mcv.width = pw; mcv.height = ph; mctx.drawImage(shown, roi[0], roi[1], roi[2] - roi[0], roi[3] - roi[1], 0, 0, pw, ph);
    mref = { roi, q, pw, ph, g: Motion.toGray(mctx.getImageData(0, 0, pw, ph)) };
  }
  function trackMotion() {
    if (!mref || S.demo || held || video.readyState < 2) return;
    const { roi, q, pw, ph } = mref;
    // look where the teeth were last seen (roi + current shift) and measure the remaining motion
    mctx.drawImage(video, roi[0] + shift[0], roi[1] + shift[1], roi[2] - roi[0], roi[3] - roi[1], 0, 0, pw, ph);
    const r = Motion.estimate(mref.g, Motion.toGray(mctx.getImageData(0, 0, pw, ph)), pw, ph, 8);
    shift = [shift[0] + r.dx / q, shift[1] + r.dy / q];
  }

  // ---------- detection ----------
  let demoDone = null, lastEnd = 0, perf = null;
  async function runDetection() {
    if (!session || busy || held) return;
    if (S.demo && demoDone === S.demo) return;               // a still photo only needs one pass
    if (S.demo) demoDone = S.demo;
    if (performance.now() - lastEnd < 40) return;           // small breather between runs (inference runs in a worker)
    busy = true;
    try {
      const sw = srcW(), sh = srcH();
      if (scratch.width !== sw || scratch.height !== sh) { scratch.width = sw; scratch.height = sh; }
      sctx.drawImage(src(), 0, 0, sw, sh);                     // freeze one frame for both the model and the marker
      const r = await ToothSeg.detect(session, scratch, sw, sh, { size: 512, conf: parseFloat($('conf').value) || 0.4 });
      if (shown.width !== sw || shown.height !== sh) { shown.width = sw; shown.height = sh; }
      shctx.drawImage(scratch, 0, 0);                         // show exactly the analysed frame with its overlay
      const T = performance.now, p0 = performance.now();
      teeth = stabilise(teeth, plausible(r.teeth, sw, sh).filter(t => t.upper)); lastMs = r.ms;
      const p1 = performance.now(); findScale(sw, sh); const p2 = performance.now(); planAll(); const p3 = performance.now();
      checkBrackets(sw, sh); if (S.demo) while (bq) stepBrackets(); const p4 = performance.now(); setMotionRef(sw, sh); const p5 = performance.now();
      perf = { ...r.t, stab: p1 - p0, marker: p2 - p1, plan: p3 - p2, brackets: p4 - p3, motionRef: p5 - p4 };   // upper arch only
      if (selected >= teeth.length) selected = -1;
    } catch (e) { $('err').textContent = String(e && e.message || e); }
    busy = false; lastEnd = performance.now();
  }
  // Remove detections that cannot be teeth: far too big for a tooth (faces, glasses), or alone and not confident.
  function plausible(list, sw, sh) {
    const ok = list.filter(t => (t.box[2] - t.box[0]) < 0.22 * sw && (t.box[3] - t.box[1]) < 0.3 * sh);
    return ok.filter(t => {
      if (t.score >= 0.6) return true;
      const w = t.box[2] - t.box[0], c = [(t.box[0] + t.box[2]) / 2, (t.box[1] + t.box[3]) / 2];
      return ok.some(o => o !== t && Math.hypot((o.box[0] + o.box[2]) / 2 - c[0], (o.box[1] + o.box[3]) / 2 - c[1]) < 2.5 * w);
    });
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
    teeth.forEach(t => { t.m = Tooth.measure({ incisal: t.incisal, gingival: t.gingival, mesial: t.mesial, distal: t.distal }); });
    BracketCheck.typeTeeth(teeth);
    scales = haveMm() ? { upper: pxPerMm, lower: pxPerMm, marker: true } : BracketCheck.archScale(teeth, parseFloat($('centralMm').value) || 8.5);
    const s = scales.upper;
    teeth.forEach(t => {
      const m = t.m, exp = BracketCheck.WIDTH_MM.upper[t.type];
      t.fs = exp && s ? Math.min(1, Math.max(0.45, m.width / (exp * s))) : 1;   // foreshortening of a turned tooth
      const mmSet = t.type && $('mm_' + t.type) ? parseFloat($('mm_' + t.type).value) || 0 : 0;
      const p = Tooth.plan(m, $('vKey').value, $('hKey').value, mmSet > 0 && s ? mmSet * s : 0);
      t.bracket = p.point; t.fromIncisalPx = p.mmFromIncisal; t.fixedMm = mmSet > 0 && s ? mmSet : 0;
      // slot direction: incisors -> parallel to the incisal edge; canine (V-shaped cusp) -> parallel to the mesial-distal line
      let sr = t.inc || m.r;
      if (t.type === 'canine') { const d = [t.distal[0] - t.mesial[0], t.distal[1] - t.mesial[1]], l = Math.hypot(d[0], d[1]) || 1; sr = [d[0] / l, d[1] / l]; }
      if (sr[0] * m.r[0] + sr[1] * m.r[1] < 0) sr = [-sr[0], -sr[1]];
      if (sr[0] * m.r[0] + sr[1] * m.r[1] < Math.cos(20 * Math.PI / 180)) sr = m.r.slice();   // never tilt > 20 deg from the long-axis perpendicular
      let su = [-sr[1], sr[0]]; if (su[0] * m.u[0] + su[1] * m.u[1] < 0) su = [-su[0], -su[1]];
      t.sr = sr; t.su = su;
      t.tiltDeg = Math.round(Math.acos(Math.min(1, Math.abs(sr[0] * m.r[0] + sr[1] * m.r[1]))) * 180 / Math.PI);
      t.clipped = m.height < 0.85 * m.width;                       // crowns are taller than wide: this one looks cut off
    });
    // label rows alternate between neighbouring anterior teeth so the numbers never overlap
    teeth.filter(t => ['central', 'lateral', 'canine'].includes(t.type)).sort((x, y) => x.box[0] - y.box[0]).forEach((t, i) => { t.alt = i % 2; });
    showInfo();
  }
  function checkBrackets(sw, sh) {
    const tol = parseFloat($('tolMm').value) || 0.5, ant = teeth.filter(t => sprFor(t) && !t.clipped);
    if (!ant.length || !scales.upper) { teeth.forEach(t => { t.real = null; t.off = null; t.good = null; }); return; }
    let rx0 = Infinity, ry0 = Infinity, rx1 = -Infinity, ry1 = -Infinity;
    ant.forEach(t => { rx0 = Math.min(rx0, t.box[0]); ry0 = Math.min(ry0, t.box[1]); rx1 = Math.max(rx1, t.box[2]); ry1 = Math.max(ry1, t.box[3]); });
    const pad = 8 * scales.upper; rx0 = Math.max(0, Math.floor(rx0 - pad)); ry0 = Math.max(0, Math.floor(ry0 - pad));
    rx1 = Math.min(sw, Math.ceil(rx1 + pad)); ry1 = Math.min(sh, Math.ceil(ry1 + pad));
    const crop = shctx.getImageData(rx0, ry0, rx1 - rx0, ry1 - ry0), img = { width: crop.width, height: crop.height, data: crop.data, ox: rx0, oy: ry0 };
    // time-sliced: one tooth per animation frame, so the screen never stalls (results appear within a few frames)
    bq = { img, list: teeth.slice(), i: 0, tol };
  }
  let bq = null;
  function stepBrackets() {
    if (!bq) return;
    const start = performance.now();
    while (bq && performance.now() - start < 8) {                 // ~8 ms budget per frame
      if (bq.i >= bq.list.length) { bq = null; showInfo(); return; }
      const t = bq.list[bq.i++];
      t.real = null; t.off = null; t.good = null;
      const s = scales.upper, sp = sprFor(t);
      if (!s || !sp || t.clipped) continue;
      const tm = template(sp, s, t);
      const d = BracketCheck.matchBracket(bq.img, t, tm, { center: t.bracket, radius: 4 * s });   // search ±4 mm around the plan
      t.match = d;
      if (!d || !d.found) continue;
      t.real = d.center; t.off = BracketCheck.offsetMm(t, d.center, s);
      t.good = Math.abs(t.off.v) <= bq.tol && Math.abs(t.off.h) <= bq.tol;
    }
  }
  // bracket template = the STL sprite drawn at the image scale and the tooth's orientation (like the ghost)
  const tcv = document.createElement('canvas'), tctx = tcv.getContext('2d', { willReadFrequently: true });
  function template(sp, s, t) {
    const k = s / sp.pxPerMm, u = t.su, side = t.side || 1, fs = t.fs || 1, dv = [t.sr[0] * side * fs, t.sr[1] * side * fs];
    const n = Math.ceil(Math.hypot(sp.img.width, sp.img.height) * k) + 4;
    tcv.width = tcv.height = n; tctx.setTransform(1, 0, 0, 1, 0, 0); tctx.clearRect(0, 0, n, n);
    tctx.setTransform(dv[0] * k, dv[1] * k, -u[0] * k, -u[1] * k, n / 2, n / 2);
    tctx.drawImage(sp.img, -sp.img.width / 2, -sp.img.height / 2);
    const d = tctx.getImageData(0, 0, n, n).data, gray = new Float32Array(n * n), alpha = new Uint8Array(n * n);
    for (let i = 0; i < n * n; i++) { gray[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]; alpha[i] = d[i * 4 + 3]; }
    return { w: n, h: n, gray, alpha };
  }
  let markerRun = 0;
  function findScale(sw, sh) {          // optional printed marker -> px per mm (approximate)
    if (!S.demo && (markerRun++ % 5) !== 0) return;          // cheap: look for a marker every 5th run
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
    if (S.mirror) { ctx.save(); ctx.translate(S.cw, 0); ctx.scale(-1, 1); }
    const live = !S.demo && !held && video.readyState >= 2;      // live camera at full frame rate; overlay follows each analysis
    ctx.drawImage(live ? video : (shown.width ? shown : src()), S.ox, S.oy, S.sw * S.s, S.sh * S.s);
    if (S.mirror) ctx.restore();
    teeth.forEach((t, i) => {
      const sel = i === selected;
      if (($('showOutline').checked || sel) && t.outline.length > 2) {
        ctx.beginPath();
        t.outline.forEach((p, k) => { const q = toScreen(p); k ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]); });
        ctx.closePath(); ctx.lineJoin = 'round'; ctx.lineWidth = sel ? 2.5 : 1.8;
        ctx.strokeStyle = sel ? 'rgba(255,210,77,.95)' : t.clipped ? 'rgba(255,150,60,.95)' : 'rgba(0,220,255,.9)'; ctx.stroke();
      }
      drawBracket(t, sel);
      if ($('showMeasure').checked) drawMeasure(t);
      if (sel) ['incisal', 'gingival', 'mesial', 'distal'].forEach((k, j) => {
        const p = toScreen(t[k]); ctx.fillStyle = ['#ff4d4d', '#4dff88', '#4da6ff', '#ffd24d'][j];
        ctx.beginPath(); ctx.arc(p[0], p[1], 5, 0, 7); ctx.fill(); ctx.strokeStyle = '#fff'; ctx.stroke();
      });
    });
  }

  function drawBracket(t, sel) {
    const sp = sprFor(t), s = scales[t.upper ? 'upper' : 'lower'], b = toScreen(t.bracket);
    const color = t.good === true ? '#2ee66b' : t.good === false ? '#ff4040' : sel ? '#ffd24d' : '#ffffff';
    if (sp && s && $('showGhost').checked) {
      const u = t.su, side = t.side || 1, fs = t.fs || 1, dv = [t.sr[0] * side * fs, t.sr[1] * side * fs];   // slot parallel to the incisal edge, squashed by foreshortening
      const k = s * S.s / sp.pxPerMm, w = sp.img.width, h = sp.img.height, D = S.dpr;
      ctx.save();
      const mx = S.mirror ? -1 : 1;                           // mirror the sprite axes on the selfie view
      ctx.setTransform(D * mx * dv[0] * k, D * dv[1] * k, -D * mx * u[0] * k, -D * u[1] * k, D * b[0], D * b[1]);
      ctx.globalAlpha = t.real ? 0.35 : 0.75; ctx.drawImage(sp.img, -w / 2, -h / 2);
      if (t.good !== null && t.good !== undefined) { ctx.globalAlpha = 1; ctx.lineWidth = 3 / k; ctx.strokeStyle = color; ctx.strokeRect(-w / 2, -h / 2, w, h); }
      ctx.restore();
    } else if (!sp) {                                         // premolars/molars: no bracket planned
      return;
    } else {                                                  // scale not known yet: simple pad
      const w = 0.35 * t.m.width, hh = Math.min(0.25 * t.m.height, w), u = t.m.u, r = t.m.r, p = t.bracket;
      const q = [[-w / 2, -hh / 2], [w / 2, -hh / 2], [w / 2, hh / 2], [-w / 2, hh / 2]].map(([a2, c]) => toScreen([p[0] + r[0] * a2 + u[0] * c, p[1] + r[1] * a2 + u[1] * c]));
      ctx.beginPath(); q.forEach((p2, j) => j ? ctx.lineTo(p2[0], p2[1]) : ctx.moveTo(p2[0], p2[1])); ctx.closePath();
      ctx.fillStyle = 'rgba(40,200,255,.5)'; ctx.fill(); ctx.strokeStyle = color; ctx.lineWidth = 1.5; ctx.stroke();
    }
    if (t.real) {                                            // real bracket centre and an arrow to where it should go
      const c = toScreen(t.real);
      ctx.fillStyle = color; ctx.beginPath(); ctx.arc(c[0], c[1], 4, 0, 7); ctx.fill();
      if (t.good === false) {
        ctx.strokeStyle = color; ctx.lineWidth = 2.5; ctx.beginPath(); ctx.moveTo(c[0], c[1]); ctx.lineTo(b[0], b[1]); ctx.stroke();
        const a3 = Math.atan2(b[1] - c[1], b[0] - c[0]);
        ctx.beginPath(); ctx.moveTo(b[0], b[1]); ctx.lineTo(b[0] - 9 * Math.cos(a3 - 0.5), b[1] - 9 * Math.sin(a3 - 0.5));
        ctx.lineTo(b[0] - 9 * Math.cos(a3 + 0.5), b[1] - 9 * Math.sin(a3 + 0.5)); ctx.closePath(); ctx.fillStyle = color; ctx.fill();
      }
    }
  }
  function label(txt, x, y, color) {
    ctx.font = '700 ' + (glassesOn ? 17 : 11) + 'px -apple-system,system-ui,sans-serif'; ctx.textAlign = 'center'; ctx.lineJoin = 'round';
    ctx.lineWidth = 3.5; ctx.strokeStyle = 'rgba(0,0,0,.85)'; ctx.strokeText(txt, x, y); ctx.fillStyle = color || '#fff'; ctx.fillText(txt, x, y);
    ctx.textAlign = 'start';
  }
  function drawMeasure(t) {
    const s = scales.upper, name = { central: 'C', lateral: 'L', canine: 'K' }[t.type];
    if (!s || !name) return;                                   // anterior teeth only
    const g = toScreen(t.gingival), i = toScreen(t.incisal);
    const stag = (t.alt ? (glassesOn ? 20 : 13) : 0);                              // neighbours at different heights so labels never overlap
    label(name + ' ' + (t.m.width / s).toFixed(1) + '×' + (t.m.height / s).toFixed(1), g[0], g[1] - 6 - stag, '#bff4ff');  // MD × incisal-gingival
    label('B ' + (t.fromIncisalPx / s).toFixed(1), i[0], i[1] + 13 + stag, '#ffe08a');     // incisal edge -> bracket centre
  }
  // ---------- glasses mode: phone screen mirrored to display glasses over USB-C ----------
  let glassesOn = false, wake = null;
  async function keepAwake() { try { if (navigator.wakeLock && !wake) { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => { wake = null; }); } } catch (e) {} }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.running) keepAwake(); });
  $('glasses').addEventListener('click', () => {
    glassesOn = !glassesOn; document.body.classList.toggle('glasses', glassesOn); $('banner').hidden = !glassesOn; keepAwake();
  });
  function updateBanner() {
    if (!glassesOn) return;
    const b = $('banner'), checked = teeth.filter(t => t.good !== null && t.good !== undefined);
    const red = checked.filter(t => !t.good).sort((x, y) => Math.hypot(y.off.v, y.off.h) - Math.hypot(x.off.v, x.off.h));
    // FDI: the camera faces the patient, so the image's left side is the patient's right (quadrant 1)
    const nm = t => { const n = { central: 1, lateral: 2, canine: 3 }[t.type]; return n ? (t.side < 0 ? '1' : '2') + n + ' ' + t.type : 'Tooth'; };
    if (!teeth.length) { b.className = 'idle'; b.textContent = 'Point at the teeth'; }
    else if (red.length) { b.className = 'red'; b.textContent = '🔴 ' + nm(red[0]) + ': ' + moveText(red[0].off).replace('move the bracket ', ''); }
    else if (checked.length) { b.className = 'green'; b.textContent = '✅ ' + checked.length + ' bracket' + (checked.length > 1 ? 's' : '') + ' in position'; }
    else { b.className = 'idle'; b.textContent = teeth.filter(t => sprFor(t)).length + ' teeth · place the bracket'; }
  }
  function moveText(off) {
    const p = [];
    if (Math.abs(off.v) > 0.05) p.push(Math.abs(off.v).toFixed(1) + ' mm ' + (off.v > 0 ? 'incisal' : 'gingival'));
    if (Math.abs(off.h) > 0.05) p.push(Math.abs(off.h).toFixed(1) + ' mm ' + (off.h > 0 ? 'mesial' : 'distal'));
    return p.length ? 'move the bracket ' + p.join(' and ') : 'centred';
  }
  function status() {
    $('status').textContent = !session ? 'Model: loading…' : !S.running ? 'Model ready' :
      'Teeth: ' + teeth.length + (lastMs ? ' · ' + Math.round(lastMs) + ' ms' : '') + (held ? ' · HOLD' : '') + (haveMm() ? ' · marker: mm on' : '');
    $('status').className = 'chip ' + (teeth.length ? 'ok' : 'bad');
    const clipped = teeth.filter(t => t.clipped).length;
    if (S.running && performance.now() > noteUntil) $('hint').textContent = !teeth.length ? 'Point the camera at the teeth (frontal view).'
      : clipped ? clipped + ' tooth/teeth look cut off (orange): the gum line is hidden. Use a retractor and good light.'
      : teeth.some(t => t.good !== null) ? teeth.filter(t => t.good).length + ' bracket(s) GREEN, ' + teeth.filter(t => t.good === false).length + ' RED. Tap a tooth for details.'
      : selected < 0 ? 'Planned bracket shown on each tooth. Tap a tooth for details.' : 'Tap another tooth, or tap outside to close.';
  }
  function showInfo() {
    const r = $('result'), t = teeth[selected];
    if (!t) { r.hidden = true; return; }
    const sc0 = scales[t.upper ? 'upper' : 'lower'];
    const f = v => sc0 ? (v / sc0).toFixed(1) + ' mm' + (scales.marker ? '' : '*') : Math.round(v) + ' px';
    const pct = Math.round(100 * t.fromIncisalPx / Math.max(t.m.height, 1e-6));
    r.hidden = false;
    const sc = scales[t.upper ? 'upper' : 'lower'];
    // bracket centre position along the tooth axes (r: mesial -> distal)
    const b = t.bracket, m = t.m, dm = (b[0] - t.mesial[0]) * m.r[0] + (b[1] - t.mesial[1]) * m.r[1];
    const dd = (t.distal[0] - b[0]) * m.r[0] + (t.distal[1] - b[1]) * m.r[1];
    const fromG = m.height - t.fromIncisalPx;
    r.textContent = 'Upper ' + (t.type || 'tooth') + ' (confidence ' + Math.round(t.score * 100) + '%)\n' +
      (t.off ? (t.good ? 'GREEN: bracket in position (' : 'RED: ' + moveText(t.off) + ' (') + 'offset ' + Math.hypot(t.off.v, t.off.h).toFixed(1) + ' mm)\n'
        : sprFor(t) && sc ? 'No real bracket detected on this tooth yet\n' : '') +
      (t.clipped ? 'WARNING: crown looks cut off (lip/gum hides it) - bracket position not reliable\n' : '') +
      'Mesio-distal width: ' + f(m.width) + (t.fs < 0.95 ? ' (visible; tooth turned ~' + Math.round(Math.acos(t.fs) * 180 / Math.PI) + '° so it looks narrower)' : '') + '\n' +
      'Incisal edge → gingival margin: ' + f(m.height) + '\n' +
      'Bracket centre: ' + f(t.fromIncisalPx) + ' from the incisal edge, ' + f(fromG) + ' from the gingival margin' +
      (t.fixedMm ? ' (set in Settings)' : ' (' + pct + '% = ' + $('vKey').value + ')') + '\n' +
      '                ' + f(dm) + ' from mesial, ' + f(dd) + ' from distal\n' +
      'Slot: ' + (t.type === 'canine' ? 'parallel to the mesial-distal line' : 'parallel to the incisal edge') + ', ' + (t.tiltDeg || 0) + '° from the long-axis perpendicular' +
      (sc0 && !scales.marker ? '\n* mm from the central incisor width = ' + ($('centralMm').value || 8.5) + ' mm (Settings)' + (scales.upperFrom !== 'central' ? '; reference tooth: ' + scales.upperFrom : '') : '');
  }

  // ---------- loop / input ----------
  function loop() {
    if (S.running) requestAnimationFrame(loop);
    if (!S.demo && (video.readyState < 2 || !video.videoWidth)) return;
    layout(); if (!held) runDetection(); stepBrackets(); trackMotion(); draw(); status(); updateBanner();
  }
  canvas.addEventListener('click', e => {
    const p = toSrc(e.clientX, e.clientY); let best = -1, bd = Infinity;
    teeth.forEach((t, i) => { const [x0, y0, x1, y1] = t.box; if (p[0] >= x0 && p[0] <= x1 && p[1] >= y0 && p[1] <= y1) { const d = Math.hypot(p[0] - t.bracket[0], p[1] - t.bracket[1]); if (d < bd) { bd = d; best = i; } } });
    selected = best; showInfo(); status();
  });
  $('shot').addEventListener('click', () => {
    canvas.toBlob(async blob => {
      if (!blob) return;
      const name = 'bracket-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.png';
      const file = new File([blob], name, { type: 'image/png' });
      try {
        if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: 'Bracket AI' }); return; }
      } catch (e) { if (e && e.name === 'AbortError') return; }
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove();
      note('Photo saved.');
    }, 'image/png');
  });
  $('hold').addEventListener('click', () => { held = !held; $('hold').textContent = held ? '▶' : '⏸'; status(); });

  window.__ai = { teeth: () => teeth, ready: () => !!session, select: i => { selected = i; showInfo(); }, toScreen, scales: () => scales,
    sprites: () => SPR, shift: () => shift, perf: () => perf,
    // test hook: freeze the current camera frame, update the tracked shift on it, and run the model on that same frame
    probe: async () => {
      const c = document.createElement('canvas'); c.width = video.videoWidth; c.height = video.videoHeight; c.getContext('2d').drawImage(video, 0, 0);
      const before = teeth.map(t => [(t.box[0] + t.box[2]) / 2, (t.box[1] + t.box[3]) / 2]);
      const { roi, q, pw, ph } = mref;
      mctx.drawImage(c, roi[0] + shift[0], roi[1] + shift[1], roi[2] - roi[0], roi[3] - roi[1], 0, 0, pw, ph);
      const m = Motion.estimate(mref.g, Motion.toGray(mctx.getImageData(0, 0, pw, ph)), pw, ph, 8);
      const tracked = [shift[0] + m.dx / q, shift[1] + m.dy / q];
      held = true;                                          // stop the loop from replacing teeth while we test
      while (busy) await new Promise(r => setTimeout(r, 20));
      const r = await ToothSeg.detect(session, c, c.width, c.height, { size: 512, conf: 0.4 });
      held = false;
      return { before, tracked, now: r.teeth.filter(t => t.upper).map(t => [(t.box[0] + t.box[2]) / 2, (t.box[1] + t.box[3]) / 2]) };
    }, matches: () => teeth.map(t => t.match ? { type: t.type, upper: t.upper, score: t.match.score, chroma: t.match.chroma, contrast: t.match.contrast, found: t.match.found } : null), useImage: im => { S.demo = im; teeth = []; } };
})();

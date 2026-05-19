'use strict';

// ——— CONFIG ———
const COLS = 6, ROWS = 8, N = COLS * ROWS;
const PERMANENT_COUNT = 6;
const PERMANENT_MIN_FRACTION = 0.70;
const PERMANENT_MAX_FRACTION = 0.90;

const LAYER_OVERLAY  = [
  'rgba(18,14,10,0.64)', 'rgba(18,14,10,0.54)', 'rgba(18,14,10,0.44)',
  'rgba(18,14,10,0.34)', 'rgba(18,14,10,0.24)', 'rgba(18,14,10,0.14)',
  'rgba(18,14,10,0.04)'
];
const LAYER_FALLBACK = ['#363028','#3e3830','#464038','#504540','#5a4f4a','#645a54','#706860'];
const EDGE_HIGHLIGHT = 'rgba(255,248,230,0.38)';
const LERP1 = 0.12;

// ——— STATE ———
const o1 = new Float32Array(N), o2 = new Float32Array(N), o3 = new Float32Array(N);
const o4 = new Float32Array(N), o5 = new Float32Array(N), o6 = new Float32Array(N);
const o7 = new Float32Array(N), t1 = new Float32Array(N);

let idleMode      = true;
let dragState     = null;
let openCells     = []; // [{ index, openedAt, permanent? }] — non-permanents capped at 15, auto-close 12 s
let allClosedSince = Date.now();
let permanentWindows = []; // [{ index, fraction, sign }] — always-open windows, identical across peers

// ——— NETWORK STATE ———
let socket         = null;
let peer           = null;
let myRole         = null;
let remoteVideoEl  = null;
let peerConnected  = false;
let cameraStream   = null;
let peerInitPending = null;
let pendingSignals = [];
let lastDragEmitX  = null;

// ——— CANVAS ———
const canvas = document.getElementById('c');
const ctx    = canvas.getContext('2d');
function resize() { canvas.width = window.innerWidth; canvas.height = window.innerHeight; }
window.addEventListener('resize', resize);
resize();

// ——— TEXTURE ———
const texStone = new Image();
let   texLoaded = false;
texStone.onload = () => { texLoaded = true; };
texStone.src    = 'images/Texturelabs_Concrete_147S.jpg';

// ——— SLIDE ICON ———
const iconSlide = new Image();
let   iconLoaded = false;
iconSlide.onload = () => { iconLoaded = true; };
iconSlide.src    = 'images/slide-left-right-icon.png';

// ——— CAMERA ———
const video = document.createElement('video');
video.setAttribute('playsinline', ''); video.muted = true;
let cameraReady = false;

function setupCamera() {
  if (!navigator.mediaDevices?.getUserMedia) return;
  navigator.mediaDevices
    .getUserMedia({ video: { facingMode: { ideal: 'user' } }, audio: false })
    .then(stream => {
      cameraStream = stream;
      video.srcObject = stream; video.play();
      video.addEventListener('canplay', () => { cameraReady = true; }, { once: true });
      if (peerInitPending !== null) {
        const initiator = peerInitPending;
        peerInitPending = null;
        initWebRTCPeer(initiator);
      }
    }).catch(() => {});
}

// ——— AUDIO ———
const AC = new AudioContext();
const noiseBuffer = (() => {
  const buf = AC.createBuffer(1, AC.sampleRate * 3, AC.sampleRate);
  const d   = buf.getChannelData(0);
  let b = 0;
  for (let i = 0; i < d.length; i++) { b = (b + (Math.random() * 2 - 1) * 0.02) / 1.02; d[i] = b * 4; }
  return buf;
})();

let scrapeSource = null, scrapeGain = null, lastDragX = 0;
function ensureAudio() { if (AC.state === 'suspended') AC.resume(); }

function startScrape(x) {
  ensureAudio(); lastDragX = x;
  if (scrapeSource) return;
  scrapeSource = AC.createBufferSource();
  scrapeSource.buffer = noiseBuffer; scrapeSource.loop = true;
  const f = AC.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = 600; f.Q.value = 1.2;
  scrapeGain = AC.createGain(); scrapeGain.gain.value = 0;
  scrapeSource.connect(f); f.connect(scrapeGain); scrapeGain.connect(AC.destination);
  scrapeSource.start();
}

function updateScrape(x) {
  const vel = Math.abs(x - lastDragX); lastDragX = x;
  if (scrapeGain) scrapeGain.gain.setTargetAtTime(Math.min(0.28, vel * 0.013), AC.currentTime, 0.04);
}

function stopScrape() {
  if (scrapeGain) scrapeGain.gain.setTargetAtTime(0, AC.currentTime, 0.08);
  if (scrapeSource) {
    const s = scrapeSource; scrapeSource = null; scrapeGain = null;
    setTimeout(() => { try { s.stop(); } catch (_) {} }, 250);
  }
  const osc = AC.createOscillator(), g = AC.createGain();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(110, AC.currentTime);
  osc.frequency.exponentialRampToValueAtTime(35, AC.currentTime + 0.18);
  g.gain.setValueAtTime(0.45, AC.currentTime);
  g.gain.exponentialRampToValueAtTime(0.001, AC.currentTime + 0.35);
  osc.connect(g); g.connect(AC.destination);
  osc.start(); osc.stop(AC.currentTime + 0.35);
}

// ——— GEOMETRY ———
const ci       = (col, row) => row * COLS + col;
const brickW   = ()         => Math.round(canvas.width / COLS);
const rowShift = row        => row % 2 === 1 ? Math.round(brickW() / 2) : 0;
const cellX    = (col, row) => col * brickW() + rowShift(row);
const cellY    = row        => Math.round(row * canvas.height / ROWS);
const cellH    = row        => cellY(row + 1) - cellY(row);

// ——— PERMANENT WINDOWS ———
function generatePermanentWindows() {
  const CENTER_LO = 3, CENTER_HI = 4;
  const all = [];
  // for (let r = 0; r < ROWS; r++) {
  //   const weight = (r >= CENTER_LO && r <= CENTER_HI) ? 8 : 1; // 8× instead of 3×
  //   for (let c = 0; c < COLS; c++) all.push({ index: ci(c, r), col: c, row: r, weight });
  // }
  for (let r = 0; r < ROWS; r++) {
    const rowW = (r >= CENTER_LO && r <= CENTER_HI) ? 3 : 1;
    for (let c = 0; c < COLS; c++) {
      const colCenter = (COLS - 1) / 2; // 2.5 for 6 cols
      const colW = (Math.abs(c - colCenter) < 1.5) ? 3 : 1; // cols 1–4 favored
      all.push({ index: ci(c, r), col: c, row: r, weight: rowW * colW });
    }
  }
  const chosen = [];
  const adjacent = (a, b) => Math.abs(a.row - b.row) <= 1 && Math.abs(a.col - b.col) <= 1;

  for (let i = 0; i < PERMANENT_COUNT; i++) {
    let pool = all.filter(x => !chosen.some(y => y.index === x.index || adjacent(x, y)));
    if (pool.length === 0) pool = all.filter(x => !chosen.some(y => y.index === x.index));
    if (pool.length === 0) break;

    let total = 0;
    for (const x of pool) total += x.weight;
    let pick = Math.random() * total;
    let sel  = pool[pool.length - 1];
    for (const x of pool) { pick -= x.weight; if (pick <= 0) { sel = x; break; } }
    chosen.push(sel);
  }

  return chosen.map(c => ({
    index: c.index,
    fraction: PERMANENT_MIN_FRACTION + Math.random() * (PERMANENT_MAX_FRACTION - PERMANENT_MIN_FRACTION),
    sign: Math.random() < 0.5 ? -1 : 1,
  }));
}

function applyPermanentWindows(windows) {
  for (let i = openCells.length - 1; i >= 0; i--) {
    if (openCells[i].permanent) {
      t1[openCells[i].index] = 0;
      openCells.splice(i, 1);
    }
  }
  permanentWindows = windows.slice();
  for (const w of permanentWindows) {
    openCells.push({ index: w.index, openedAt: Infinity, permanent: true });
  }
}

function permanentTarget(w) { return w.fraction * brickW() * w.sign; }

function permanentByIndex(idx) { return permanentWindows.find(w => w.index === idx); }

function bottomMostPermanent() {
  if (permanentWindows.length === 0) return null;
  let best = permanentWindows[0];
  let bestRow = Math.floor(best.index / COLS), bestCol = best.index % COLS;
  for (const w of permanentWindows) {
    const r = Math.floor(w.index / COLS), c = w.index % COLS;
    if (r > bestRow || (r === bestRow && c < bestCol)) { best = w; bestRow = r; bestCol = c; }
  }
  return best;
}

// ——— UPDATE ———
function update() {
  const now = Date.now();

  // Permanent windows: re-pin targets each frame so canvas resize stays proportional
  for (const w of permanentWindows) {
    if (!dragState || dragState.index !== w.index) t1[w.index] = permanentTarget(w);
  }

  // Lerp + cascade in a single pass
  for (let i = 0; i < N; i++) {
    if (dragState?.index !== i) o1[i] += (t1[i] - o1[i]) * LERP1;
    if (dragState?.index === i) {
      o2[i] = o1[i] * 0.9775; o3[i] = o1[i] * 0.9550; o4[i] = o1[i] * 0.9325;
      o5[i] = o1[i] * 0.9100; o6[i] = o1[i] * 0.8875; o7[i] = o1[i] * 0.8650;
    } else {
      o2[i] += (o1[i] * 0.9775 - o2[i]) * LERP1; o3[i] += (o1[i] * 0.9550 - o3[i]) * LERP1;
      o4[i] += (o1[i] * 0.9325 - o4[i]) * LERP1; o5[i] += (o1[i] * 0.9100 - o5[i]) * LERP1;
      o6[i] += (o1[i] * 0.8875 - o6[i]) * LERP1; o7[i] += (o1[i] * 0.8650 - o7[i]) * LERP1;
    }
  }

  // Auto-close non-permanent bricks after 12 s
  let nonPermanentOpen = 0;
  for (let k = openCells.length - 1; k >= 0; k--) {
    if (openCells[k].permanent) continue;
    nonPermanentOpen++;
    if (now - openCells[k].openedAt > 12000) {
      if (socket) socket.emit('brick-close', { index: openCells[k].index });
      t1[openCells[k].index] = 0;
      openCells.splice(k, 1);
      nonPermanentOpen--;
    }
  }
  if (nonPermanentOpen > 0) allClosedSince = now;

  // Auto-activate idle 5 s after all user-opened bricks closed
  if (!idleMode && !dragState && nonPermanentOpen === 0 && now - allClosedSince > 5000) {
    idleMode = true;
  }
}

// ——— RENDER ———
function drawBackground() {
  const remoteReady = peerConnected && remoteVideoEl &&
    remoteVideoEl.videoWidth > 0 && remoteVideoEl.readyState >= 2;
  const activeVideo = remoteReady ? remoteVideoEl : video;
  const activeReady = remoteReady ? true : cameraReady;

  if (activeReady && activeVideo.videoWidth > 0) {
    const vw = activeVideo.videoWidth, vh = activeVideo.videoHeight;
    const ta = canvas.width / canvas.height, sa = vw / vh;
    let sx = 0, sy = 0, sw = vw, sh = vh;
    if (sa > ta) { sw = vh * ta; sx = (vw - sw) * 0.5; }
    else         { sh = vw / ta; sy = (vh - sh) * 0.5; }
    ctx.save();
    ctx.translate(canvas.width, 0); ctx.scale(-1, 1);
    ctx.drawImage(activeVideo, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    ctx.restore();
  } else {
    ctx.fillStyle = '#16140f';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const gd = ctx.createRadialGradient(
      canvas.width * 0.5, canvas.height * 0.5, 0,
      canvas.width * 0.5, canvas.height * 0.5, Math.max(canvas.width, canvas.height) * 0.65
    );
    gd.addColorStop(0, 'rgba(160,90,18,0.28)'); gd.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = gd; ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
}

function drawLayerBlock(px, cy, bw, bh, layer, cellIdx, offset) {
  if (texLoaded) {
    const iw = texStone.naturalWidth, ih = texStone.naturalHeight;
    const scale = Math.max(bw / iw, bh / ih);
    const sw = Math.floor(bw / scale), sh = Math.floor(bh / scale);
    const maxSx = Math.max(0, iw - sw), maxSy = Math.max(0, ih - sh);
    ctx.drawImage(texStone,
      maxSx > 0 ? Math.floor((cellIdx * 83) % (maxSx + 1)) : 0,
      maxSy > 0 ? Math.floor((cellIdx * 61) % (maxSy + 1)) : 0,
      sw, sh, px, cy, bw, bh);
    ctx.fillStyle = LAYER_OVERLAY[layer];
  } else {
    ctx.fillStyle = LAYER_FALLBACK[layer];
  }
  ctx.fillRect(px, cy, bw, bh);

  const bev = Math.max(4, Math.round(bh * 0.07));
  const tg  = ctx.createLinearGradient(0, cy, 0, cy + bev);
  tg.addColorStop(0, 'rgba(255,245,220,0.22)'); tg.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = tg; ctx.fillRect(px, cy, bw, bev);

  const bg = ctx.createLinearGradient(0, cy + bh - bev, 0, cy + bh);
  bg.addColorStop(0, 'rgba(0,0,0,0)'); bg.addColorStop(1, 'rgba(0,0,0,0.32)');
  ctx.fillStyle = bg; ctx.fillRect(px, cy + bh - bev, bw, bev);

  if (layer === 0) {
    ctx.fillStyle = 'rgba(6,5,3,0.70)';
    ctx.fillRect(px, cy, bw, 1); ctx.fillRect(px + bw - 1, cy, 1, bh);
  }
  if (Math.abs(offset) > 1) {
    ctx.fillStyle = EDGE_HIGHLIGHT;
    ctx.fillRect(offset > 0 ? px : px + bw - 2, cy, 2, bh);
  }
}

function drawBrick(cx, cy, bw, bh, idx, a1, a2, a3, a4, a5, a6, a7) {
  ctx.save(); ctx.beginPath(); ctx.rect(cx, cy, bw, bh); ctx.clip();
  drawLayerBlock(cx+a7,cy,bw,bh,6,idx,a7); drawLayerBlock(cx+a6,cy,bw,bh,5,idx,a6);
  drawLayerBlock(cx+a5,cy,bw,bh,4,idx,a5); drawLayerBlock(cx+a4,cy,bw,bh,3,idx,a4);
  drawLayerBlock(cx+a3,cy,bw,bh,2,idx,a3); drawLayerBlock(cx+a2,cy,bw,bh,1,idx,a2);
  drawLayerBlock(cx+a1,cy,bw,bh,0,idx,a1);
  ctx.restore();
}

function draw() {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  drawBackground();
  const bw = brickW();

  // Pass 1 — all bricks clipped to their cells
  for (let row = 0; row < ROWS; row++) {
    const bh = cellH(row), cy = cellY(row);
    if (row % 2 === 1) {
      const hw = Math.round(bw / 2), ei = N + row;
      ctx.save(); ctx.beginPath(); ctx.rect(0, cy, hw, bh); ctx.clip();
      for (let l = 6; l >= 0; l--) drawLayerBlock(-hw, cy, bw, bh, l, ei, 0);
      ctx.restore();
    }
    for (let col = 0; col < COLS; col++) {
      const i = ci(col, row);
      drawBrick(cellX(col,row), cy, bw, bh, i, o1[i],o2[i],o3[i],o4[i],o5[i],o6[i],o7[i]);
    }
  }

  // Pass 2 — sliding front faces rendered on top, overlap neighbours
  for (let row = 0; row < ROWS; row++) {
    const bh = cellH(row), cy = cellY(row);
    for (let col = 0; col < COLS; col++) {
      const i = ci(col, row);
      if (Math.abs(o1[i]) > 1) drawLayerBlock(cellX(col,row)+o1[i], cy, bw, bh, 0, i, o1[i]);
    }
  }

  drawIdleIcon();
}

function drawIdleIcon() {
  if (!iconLoaded || !idleMode) return;
  const anchor = bottomMostPermanent();
  if (!anchor) return;

  const t    = Date.now() / 1000;
  const bw   = brickW();
  const row  = Math.floor(anchor.index / COLS);
  const col  = anchor.index % COLS;
  const bh   = cellH(row);
  const bottomY = cellY(row) + bh;

  const iconH = bh * 0.85;
  const iconW = iconH * (iconSlide.naturalWidth / Math.max(1, iconSlide.naturalHeight));
  const iconX = cellX(col, row) + bw / 2 - iconW / 2;
  const iconY = bottomY + 14 + Math.sin(t * 1.8) * 5;

  const pulse = 0.80 + 0.20 * Math.sin(t * 2.2);

  ctx.save();
  ctx.globalAlpha = pulse;
  ctx.shadowColor = 'rgba(255,225,150,1.0)';
  ctx.shadowBlur  = 35 + 15 * Math.sin(t * 1.5);
  ctx.drawImage(iconSlide, iconX, iconY, iconW, iconH);
  ctx.shadowBlur  = 20;
  ctx.drawImage(iconSlide, iconX, iconY, iconW, iconH);
  ctx.restore();
}

// ——— INPUT ———
function getXY(e) {
  if (e.touches?.length) {
    const r = canvas.getBoundingClientRect();
    return { x: e.touches[0].clientX - r.left, y: e.touches[0].clientY - r.top };
  }
  return { x: e.offsetX, y: e.offsetY };
}

function hitCell(px, py) {
  const row = Math.floor(py * ROWS / canvas.height);
  if (row < 0 || row >= ROWS) return -1;
  const bw = brickW();
  for (let col = 0; col < COLS; col++) {
    const i = ci(col, row);
    if (Math.abs(o1[i]) > 1) {
      const fx = cellX(col, row) + o1[i];
      if (px >= fx && px < fx + bw) return i;
    }
  }
  const col = Math.floor((px - rowShift(row)) / bw);
  return col >= 0 && col < COLS ? ci(col, row) : -1;
}

function pressAt(px, py) {
  const idx = hitCell(px, py);
  if (idx < 0) return;
  if (idleMode) idleMode = false;
  const existing = openCells.find(c => c.index === idx);
  if (existing) {
    if (!existing.permanent) existing.openedAt = Date.now();
  } else {
    if (openCells.length >= 15) {
      const k = openCells.findIndex(c => !c.permanent);
      if (k >= 0) { t1[openCells[k].index] = 0; openCells.splice(k, 1); }
    }
    t1[idx] = o1[idx];
    openCells.push({ index: idx, openedAt: Date.now() });
  }
  startScrape(px);
  dragState = { index: idx, startX: px, startOffset: o1[idx] };
  if (socket) socket.emit('brick-open', { index: idx, target: t1[idx] });
}

function moveAt(px) {
  if (!dragState) return;
  const mx = brickW();
  const v  = Math.max(-mx, Math.min(mx, dragState.startOffset + px - dragState.startX));
  o1[dragState.index] = t1[dragState.index] = v;
  updateScrape(px);
  if (socket && Math.abs(px - (lastDragEmitX ?? px)) > 2) {
    lastDragEmitX = px;
    socket.emit('brick-drag', { index: dragState.index, offset: v });
  }
}

function endDrag() {
  if (dragState) {
    const perm = permanentByIndex(dragState.index);
    if (perm) t1[dragState.index] = permanentTarget(perm);
    if (socket) socket.emit('brick-release', { index: dragState.index, target: t1[dragState.index] });
  }
  lastDragEmitX = null;
  stopScrape();
  dragState = null;
}

canvas.addEventListener('mousedown',  e => { const {x,y} = getXY(e); pressAt(x,y); });
canvas.addEventListener('mousemove',  e => { if (dragState) moveAt(getXY(e).x); });
canvas.addEventListener('mouseup',    () => endDrag());
canvas.addEventListener('mouseleave', () => endDrag());
canvas.addEventListener('touchstart', e => { e.preventDefault(); const {x,y} = getXY(e); pressAt(x,y); }, { passive: false });
canvas.addEventListener('touchmove',  e => { e.preventDefault(); moveAt(getXY(e).x); }, { passive: false });
canvas.addEventListener('touchend',   e => { e.preventDefault(); endDrag(); }, { passive: false });

// ——— WEBRTC ———
function initWebRTCPeer(initiator) {
  remoteVideoEl = document.createElement('video');
  remoteVideoEl.setAttribute('autoplay', '');
  remoteVideoEl.setAttribute('playsinline', '');
  remoteVideoEl.muted = true;
  remoteVideoEl.style.display = 'none';
  document.body.appendChild(remoteVideoEl);

  peer = new SimplePeer({ initiator, trickle: true, stream: cameraStream });

  peer.on('signal', (data) => socket.emit('signal', { data }));

  peer.on('stream', (remoteStream) => {
    peerConnected = true;
    remoteVideoEl.srcObject = remoteStream;
    remoteVideoEl.play().catch(e => console.error('Remote video play error:', e));
  });

  peer.on('error', (err) => console.error('SimplePeer error:', err));

  pendingSignals.forEach(d => peer.signal(d));
  pendingSignals = [];
}

// ——— NETWORK ———
function setupNetwork() {
  socket = io();

  socket.on('role-assigned', ({ role }) => {
    myRole = role;
    console.log('Role assigned:', role);
    if (role === 'mac') {
      const windows = generatePermanentWindows();
      applyPermanentWindows(windows);
      socket.emit('windows-config', { windows });
    }
  });

  socket.on('peer-joined', () => {
    const isInitiator = myRole === 'mac';
    if (cameraStream) {
      initWebRTCPeer(isInitiator);
    } else {
      peerInitPending = isInitiator;
    }
    if (myRole === 'mac' && permanentWindows.length > 0) {
      socket.emit('windows-config', { windows: permanentWindows });
    }
  });

  socket.on('remote-windows-config', ({ windows }) => {
    if (!Array.isArray(windows)) return;
    applyPermanentWindows(windows);
  });

  socket.on('signal', ({ data }) => {
    if (!peer) {
      pendingSignals.push(data);
      if (cameraStream) {
        initWebRTCPeer(false);
      } else {
        peerInitPending = false;
      }
    } else {
      peer.signal(data);
    }
  });

  socket.on('remote-brick-open', ({ index, target }) => {
    const existing = openCells.find(c => c.index === index);
    if (existing) {
      if (!existing.permanent) existing.openedAt = Date.now();
    } else {
      if (openCells.length >= 15) {
        const k = openCells.findIndex(c => !c.permanent);
        if (k >= 0) { t1[openCells[k].index] = 0; openCells.splice(k, 1); }
      }
      openCells.push({ index, openedAt: Date.now() });
    }
    t1[index] = target;
    if (idleMode) idleMode = false;
  });

  socket.on('remote-brick-drag', ({ index, offset }) => {
    o1[index] = offset;
  });

  socket.on('remote-brick-release', ({ index, target }) => {
    const perm = permanentByIndex(index);
    t1[index] = perm ? permanentTarget(perm) : target;
  });

  socket.on('remote-brick-close', ({ index }) => {
    if (permanentByIndex(index)) return; // permanents never close
    t1[index] = 0;
    const k = openCells.findIndex(c => c.index === index);
    if (k !== -1) openCells.splice(k, 1);
  });

  socket.on('peer-left', () => {
    peerConnected = false;
    remoteVideoEl = null;
    if (peer) { peer.destroy(); peer = null; }
    console.log('Other device disconnected');
  });

  socket.emit('join');
}

// ——— BOOTSTRAP ———
setupCamera();
setupNetwork();
(function loop() { update(); draw(); requestAnimationFrame(loop); })();

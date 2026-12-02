'use strict';

/* =========================================================
   Soundkiste – speichert die Tonspur von Videos (z. B. aus
   TikTok) lokal auf dem Gerät. Kein Server, alles im Browser.
   ========================================================= */

const $ = (id) => document.getElementById(id);
const ICON_PLAY = '<svg viewBox="0 0 24 24"><path d="M7 4.5v15l13-7.5z"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 24 24"><rect x="6" y="4.5" width="4" height="15" rx="1"/><rect x="14" y="4.5" width="4" height="15" rx="1"/></svg>';
const PEAKS = 240;

/* ---------- Datenbank (IndexedDB) ---------- */
let dbPromise = null;
function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open('soundkiste', 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        d.createObjectStore('meta', { keyPath: 'id' });
        d.createObjectStore('files', { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}
async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const s = t.objectStore(store);
    const r = fn(s);
    t.oncomplete = () => resolve(r && 'result' in r ? r.result : undefined);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Speichern abgebrochen'));
  });
}
const dbAll = () => tx('meta', 'readonly', (s) => s.getAll());
const dbPutMeta = (m) => tx('meta', 'readwrite', (s) => s.put(m));
const dbPutFile = (f) => tx('files', 'readwrite', (s) => s.put(f));
const dbGetFile = (id) => tx('files', 'readonly', (s) => s.get(id));
async function dbDelete(id) {
  await tx('meta', 'readwrite', (s) => s.delete(id));
  await tx('files', 'readwrite', (s) => s.delete(id));
}

/* ---------- Audio-Hilfen ---------- */
let actx = null;
function audioCtx() {
  if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)();
  return actx;
}
function decode(arrayBuffer) {
  // Ältere Safari-Versionen kennen nur die Callback-Variante.
  return new Promise((resolve, reject) => {
    const p = audioCtx().decodeAudioData(arrayBuffer, resolve, reject);
    if (p && p.then) p.then(resolve, reject);
  });
}
function computePeaks(buffer, from = 0, to = buffer.length) {
  const chans = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) chans.push(buffer.getChannelData(c));
  const len = to - from;
  const step = len / PEAKS;
  const peaks = new Array(PEAKS).fill(0);
  for (let i = 0; i < PEAKS; i++) {
    const a = from + Math.floor(i * step);
    const b = from + Math.max(Math.floor((i + 1) * step), Math.floor(i * step) + 1);
    const stride = Math.max(1, Math.floor((b - a) / 400));
    let max = 0;
    for (const ch of chans) {
      for (let j = a; j < b; j += stride) {
        const v = Math.abs(ch[j] || 0);
        if (v > max) max = v;
      }
    }
    peaks[i] = max;
  }
  const top = Math.max(...peaks, 0.0001);
  return peaks.map((p) => Math.round((p / top) * 1000) / 1000);
}
function encodeWav(buffer, from = 0, to = buffer.length) {
  const nCh = Math.min(buffer.numberOfChannels, 2);
  const rate = buffer.sampleRate;
  const frames = to - from;
  const bytes = frames * nCh * 2;
  const out = new ArrayBuffer(44 + bytes);
  const v = new DataView(out);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + bytes, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
  v.setUint16(22, nCh, true); v.setUint32(24, rate, true);
  v.setUint32(28, rate * nCh * 2, true); v.setUint16(32, nCh * 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, bytes, true);
  const chans = [];
  for (let c = 0; c < nCh; c++) chans.push(buffer.getChannelData(c));
  let o = 44;
  for (let i = from; i < to; i++) {
    for (let c = 0; c < nCh; c++) {
      let s = chans[c][i];
      s = s < -1 ? -1 : s > 1 ? 1 : s;
      v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      o += 2;
    }
  }
  return new Blob([out], { type: 'audio/wav' });
}
function mediaDuration(blob) {
  return new Promise((resolve) => {
    const a = document.createElement('audio');
    const url = URL.createObjectURL(blob);
    const done = (d) => { URL.revokeObjectURL(url); resolve(isFinite(d) ? d : 0); };
    a.preload = 'metadata';
    a.onloadedmetadata = () => done(a.duration);
    a.onerror = () => done(0);
    a.src = url;
  });
}

/* ---------- Zustand ---------- */
const state = {
  sounds: [],        // Metadaten, neueste zuerst
  filter: 'all',
  query: '',
  currentId: null,   // was gerade im Player geladen ist
  sheetId: null,     // was im Detail-Blatt offen ist
  loop: false,
  rate: 1,
  pitch: false,      // true = Tonhöhe ändert sich mit dem Tempo (Sped-up-Effekt)
  sel: null,         // {start, end} in Sekunden, Auswahl zum Zuschneiden
};
const audio = $('audio');
let currentUrl = null;

const fmt = (s) => {
  s = Math.max(0, s || 0);
  const m = Math.floor(s / 60);
  const r = Math.floor(s % 60);
  return m + ':' + String(r).padStart(2, '0');
};
const fmtSize = (b) => b < 1e6 ? Math.max(1, Math.round(b / 1e3)) + ' KB' : (b / 1e6).toFixed(1).replace('.', ',') + ' MB';
const byId = (id) => state.sounds.find((s) => s.id === id);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

function toast(msg, ms = 2200) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), ms);
}
function busy(on, text) {
  $('busy').hidden = !on;
  if (text) $('busyText').textContent = text;
}

/* ---------- Import ---------- */
function niceName(file, index) {
  let n = (file.name || '').replace(/\.[^.]+$/, '').trim();
  const generic = !n || /^(img|rpreplay|video|trim|screenrecording|bildschirmaufnahme|movie|audio)[\s_-]?/i.test(n)
    || /^[0-9a-f-]{16,}$/i.test(n) || /^\d+$/.test(n);
  if (generic) {
    const d = new Date();
    n = 'Sound ' + d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit' }) +
      ' ' + d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' }) +
      (index ? ' (' + (index + 1) + ')' : '');
  }
  return n;
}

async function importFiles(files) {
  if (!files.length) return;
  let ok = 0, lastId = null;
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    busy(true, files.length > 1 ? `Sound ${i + 1} von ${files.length} wird gespeichert …` : 'Sound wird gespeichert …');
    try {
      const id = uid();
      const name = niceName(file, files.length > 1 ? i : 0);
      let blob, peaks = null, duration = 0;
      try {
        const ab = await file.arrayBuffer();
        // 1. Versuch: Original-Tonspur 1:1 übernehmen (klein, bitgenau)
        try {
          const r = Remux.extractAac(ab);
          const buf = await decode(await r.blob.arrayBuffer());
          if (!buf.length) throw new Error('leer');
          peaks = computePeaks(buf);
          duration = buf.duration;
          blob = r.blob;
        } catch (e) {
          // 2. Versuch: Ton dekodieren und als WAV speichern
          console.warn('Remux ging nicht, nehme WAV', e);
          const buf = await decode(ab);
          if (!buf.length) throw new Error('leer');
          peaks = computePeaks(buf);
          duration = buf.duration;
          blob = encodeWav(buf);
        }
      } catch (e) {
        // Kann der Browser die Datei nicht zerlegen, wird sie unverändert behalten.
        console.warn('Dekodieren fehlgeschlagen, speichere Original', e);
        if (!/^(audio|video)\//.test(file.type)) throw new Error('Keine Audio- oder Videodatei');
        blob = file.slice(0, file.size, file.type);
        duration = await mediaDuration(blob);
        if (!duration) throw new Error('Datei hat keinen Ton');
      }
      await dbPutFile({ id, blob, orig: null });
      const meta = { id, name, created: Date.now(), duration, peaks, fav: false, trimmed: false, size: blob.size };
      await dbPutMeta(meta);
      state.sounds.unshift(meta);
      ok++; lastId = id;
    } catch (e) {
      console.error(e);
      toast(`„${file.name || 'Datei'}“ ging nicht: ${e.message || e}`, 3500);
    }
  }
  busy(false);
  render();
  if (ok === 1) { toast('Gespeichert ✓ Das Video in Fotos kannst du jetzt löschen.', 3500); openSheet(lastId); }
  else if (ok > 1) toast(`${ok} Sounds gespeichert ✓ Die Videos kannst du jetzt löschen.`, 3500);
}

$('file').addEventListener('change', (e) => {
  const files = Array.from(e.target.files || []);
  e.target.value = '';
  importFiles(files);
});

/* ---------- Liste ---------- */
function miniWave(peaks) {
  const n = 40, w = 160, h = 20, bw = w / n;
  let rects = '';
  for (let i = 0; i < n; i++) {
    const p = peaks ? peaks[Math.floor((i / n) * peaks.length)] : 0.3;
    const bh = Math.max(2, p * h);
    rects += `<rect x="${(i * bw).toFixed(1)}" y="${((h - bh) / 2).toFixed(1)}" width="${(bw * 0.6).toFixed(1)}" height="${bh.toFixed(1)}" rx="1"/>`;
  }
  return `<svg class="item-wave" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">${rects}</svg>`;
}
function esc(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function render() {
  const q = state.query.trim().toLowerCase();
  const list = state.sounds.filter((s) =>
    (state.filter === 'all' || s.fav) && (!q || s.name.toLowerCase().includes(q)));
  const playing = !audio.paused;
  $('list').innerHTML = list.map((s) => {
    const cur = s.id === state.currentId;
    return `<li class="item${cur ? ' playing' : ''}" data-id="${s.id}">
      <button class="item-play" data-act="play" aria-label="${cur && playing ? 'Pause' : 'Abspielen'}">${cur && playing ? ICON_PAUSE : ICON_PLAY}</button>
      <div class="item-main" data-act="open">
        <div class="item-name">${esc(s.name)}</div>
        <div class="item-meta">${miniWave(s.peaks)}<span>${fmt(s.duration)}</span></div>
      </div>
      <button class="item-star${s.fav ? ' on' : ''}" data-act="fav" aria-label="Favorit">${s.fav ? '★' : '☆'}</button>
    </li>`;
  }).join('');
  const total = state.sounds.length;
  const bytes = state.sounds.reduce((a, s) => a + (s.size || 0), 0);
  $('count').textContent = total ? `${total} Sound${total === 1 ? '' : 's'} · ${fmtSize(bytes)}` : '';
  $('empty').hidden = total > 0;
  if (total && !list.length) {
    $('list').innerHTML = `<li class="empty"><p>${state.filter === 'fav' ? 'Noch keine Favoriten. Tippe auf ☆ bei einem Sound.' : 'Nichts gefunden.'}</p></li>`;
  }
  renderMini();
}

$('list').addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  const li = e.target.closest('.item');
  if (!el || !li) return;
  const id = li.dataset.id;
  if (el.dataset.act === 'play') togglePlay(id);
  else if (el.dataset.act === 'open') openSheet(id);
  else if (el.dataset.act === 'fav') toggleFav(id);
});
$('search').addEventListener('input', (e) => { state.query = e.target.value; render(); });
document.querySelectorAll('.chips .chip').forEach((c) => c.addEventListener('click', () => {
  document.querySelectorAll('.chips .chip').forEach((x) => x.classList.toggle('active', x === c));
  state.filter = c.dataset.filter;
  render();
}));

async function toggleFav(id) {
  const s = byId(id);
  if (!s) return;
  s.fav = !s.fav;
  await dbPutMeta(s);
  render();
  if (state.sheetId === id) renderSheetHead();
}

/* ---------- Abspielen ---------- */
async function load(id) {
  if (state.currentId === id && audio.src) return;
  const f = await dbGetFile(id);
  if (!f) { toast('Datei nicht gefunden'); return; }
  if (currentUrl) URL.revokeObjectURL(currentUrl);
  currentUrl = URL.createObjectURL(f.blob);
  state.currentId = id;
  audio.src = currentUrl;
  applyRate();
  const s = byId(id);
  if ('mediaSession' in navigator && s) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: s.name, artist: 'Soundkiste',
      artwork: [{ src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' }],
    });
  }
}
async function play(id) {
  await load(id);
  if (state.sheetId === id && state.sel && (audio.currentTime < state.sel.start || audio.currentTime >= state.sel.end - 0.05)) {
    audio.currentTime = state.sel.start;
  }
  try { await audio.play(); } catch (e) { console.warn(e); }
}
function togglePlay(id = state.currentId) {
  if (!id) return;
  if (id === state.currentId && !audio.paused) audio.pause();
  else play(id);
}
function applyRate() {
  audio.playbackRate = state.rate;
  audio.defaultPlaybackRate = state.rate;
  const keep = !state.pitch;
  if ('preservesPitch' in audio) audio.preservesPitch = keep;
  if ('webkitPreservesPitch' in audio) audio.webkitPreservesPitch = keep;
  if ('mozPreservesPitch' in audio) audio.mozPreservesPitch = keep;
}
audio.addEventListener('play', () => { render(); renderSheetControls(); tick(); });
audio.addEventListener('pause', () => { render(); renderSheetControls(); });
audio.addEventListener('ended', () => {
  if (state.loop) { audio.currentTime = state.sel ? state.sel.start : 0; audio.play(); }
  else { audio.currentTime = 0; render(); renderSheetControls(); drawAll(); }
});
if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('play', () => togglePlay());
  navigator.mediaSession.setActionHandler('pause', () => audio.pause());
}
// iOS: Ton auch bei Lautlos-Schalter abspielen
try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) {}

// Fortschritt + Ausschnitt-Schleife (genauer als 'timeupdate')
let ticking = false;
function tick() {
  if (ticking) return;
  ticking = true;
  const step = () => {
    if (state.sheetId === state.currentId && state.sel && audio.currentTime >= state.sel.end) {
      if (state.loop) audio.currentTime = state.sel.start;
      else { audio.pause(); audio.currentTime = state.sel.start; }
    }
    drawAll();
    if (!audio.paused) requestAnimationFrame(step);
    else ticking = false;
  };
  requestAnimationFrame(step);
}

/* ---------- Mini-Player ---------- */
function renderMini() {
  const s = byId(state.currentId);
  $('mini').hidden = !s;
  if (!s) return;
  $('miniName').textContent = s.name;
  $('miniPlay').innerHTML = audio.paused ? ICON_PLAY : ICON_PAUSE;
  $('miniPlay').classList.add('fill');
  drawMini();
}
function drawMini() {
  const s = byId(state.currentId);
  if (!s) return;
  const c = $('miniProgress');
  const w = c.clientWidth, h = c.clientHeight, dpr = devicePixelRatio || 1;
  if (c.width !== w * dpr) { c.width = w * dpr; c.height = h * dpr; }
  const g = c.getContext('2d');
  g.clearRect(0, 0, c.width, c.height);
  const dur = audio.duration || s.duration || 1;
  g.fillStyle = '#ff5a36';
  g.fillRect(0, 0, (audio.currentTime / dur) * c.width, c.height);
  $('miniTime').textContent = `${fmt(audio.currentTime)} / ${fmt(dur)}`;
}
$('miniPlay').addEventListener('click', () => togglePlay());
$('miniOpen').addEventListener('click', () => state.currentId && openSheet(state.currentId));

/* ---------- Detail-Blatt ---------- */
async function openSheet(id) {
  const s = byId(id);
  if (!s) return;
  if (state.sheetId !== id) state.sel = null;
  state.sheetId = id;
  if (state.currentId !== id) { audio.pause(); await load(id); }
  renderSheetHead();
  renderSheetControls();
  $('backdrop').hidden = false;
  $('sheet').classList.add('open');
  $('sheet').setAttribute('aria-hidden', 'false');
  requestAnimationFrame(drawAll);
}
function closeSheet() {
  $('sheet').classList.remove('open');
  $('sheet').setAttribute('aria-hidden', 'true');
  $('backdrop').hidden = true;
  $('nameInput').blur();
  state.sheetId = null;
  state.sel = null;
}
function renderSheetHead() {
  const s = byId(state.sheetId);
  if (!s) return;
  if (document.activeElement !== $('nameInput')) $('nameInput').value = s.name;
  $('favBtn').textContent = s.fav ? '★' : '☆';
  $('favBtn').classList.toggle('on', s.fav);
  $('restoreBtn').hidden = !s.trimmed;
  $('tDur').textContent = fmt(s.duration);
}
function renderSheetControls() {
  const playingHere = state.sheetId && state.sheetId === state.currentId && !audio.paused;
  $('bigPlay').innerHTML = playingHere ? ICON_PAUSE : ICON_PLAY;
  $('loopBtn').classList.toggle('on', state.loop);
  $('pitchBtn').classList.toggle('on', state.pitch);
  document.querySelectorAll('.speed .chip').forEach((c) =>
    c.classList.toggle('active', parseFloat(c.dataset.rate) === state.rate));
  const s = byId(state.sheetId);
  const selActive = !!(state.sel && s);
  $('trimBar').hidden = !selActive;
  $('tSel').textContent = selActive ? `Ausschnitt ${fmt(state.sel.end - state.sel.start)}` : '';
}

$('backdrop').addEventListener('click', closeSheet);
$('bigPlay').addEventListener('click', () => togglePlay(state.sheetId));
$('loopBtn').addEventListener('click', () => { state.loop = !state.loop; renderSheetControls(); toast(state.loop ? 'Wiederholen an' : 'Wiederholen aus', 1200); });
$('pitchBtn').addEventListener('click', () => {
  state.pitch = !state.pitch; applyRate(); renderSheetControls();
  toast(state.pitch ? 'Sped-up-Effekt: Tonhöhe geht mit' : 'Tonhöhe bleibt gleich', 1600);
});
document.querySelectorAll('.speed .chip').forEach((c) => c.addEventListener('click', () => {
  state.rate = parseFloat(c.dataset.rate); applyRate(); renderSheetControls();
}));
$('back5').addEventListener('click', () => { audio.currentTime = Math.max(0, audio.currentTime - 5); drawAll(); });
$('fwd5').addEventListener('click', () => { audio.currentTime = Math.min((audio.duration || 0) - 0.05, audio.currentTime + 5); drawAll(); });
$('favBtn').addEventListener('click', () => toggleFav(state.sheetId));

$('nameInput').addEventListener('change', async (e) => {
  const s = byId(state.sheetId);
  const v = e.target.value.trim();
  if (!s || !v) { renderSheetHead(); return; }
  s.name = v;
  await dbPutMeta(s);
  render();
});
$('nameInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });

$('deleteBtn').addEventListener('click', async () => {
  const s = byId(state.sheetId);
  if (!s) return;
  if (!confirm(`„${s.name}“ wirklich löschen? Das kann nicht rückgängig gemacht werden.`)) return;
  if (state.currentId === s.id) {
    audio.pause(); audio.removeAttribute('src'); audio.load();
    state.currentId = null;
  }
  await dbDelete(s.id);
  state.sounds = state.sounds.filter((x) => x.id !== s.id);
  closeSheet();
  render();
  toast('Gelöscht');
});

$('shareBtn').addEventListener('click', async () => {
  const s = byId(state.sheetId);
  if (!s) return;
  const f = await dbGetFile(s.id);
  const ext = { 'audio/wav': 'wav', 'audio/mp4': 'm4a', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'audio/mpeg': 'mp3', 'audio/x-m4a': 'm4a' }[f.blob.type] || 'm4a';
  const safe = s.name.replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'Sound';
  const file = new File([f.blob], `${safe}.${ext}`, { type: f.blob.type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: s.name }); }
    catch (e) { if (e.name !== 'AbortError') toast('Teilen ging nicht'); }
  } else {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = file.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }
});

/* ---------- Wellenform + Zuschneiden ---------- */
const wave = $('wave');
function drawAll() { drawWave(); drawMini(); if (state.sheetId) $('tCur').textContent = fmt(audio.currentTime); }
function drawWave() {
  const s = byId(state.sheetId);
  if (!s) return;
  const w = wave.clientWidth, h = wave.clientHeight, dpr = devicePixelRatio || 1;
  if (!w) return;
  if (wave.width !== Math.round(w * dpr)) { wave.width = Math.round(w * dpr); wave.height = Math.round(h * dpr); }
  const g = wave.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const pad = 14, iw = w - pad * 2;
  const dur = s.duration || audio.duration || 1;
  const x = (t) => pad + (t / dur) * iw;
  const sel = state.sel || { start: 0, end: dur };
  const here = state.sheetId === state.currentId;
  const pos = here ? audio.currentTime : 0;
  const peaks = s.peaks || new Array(PEAKS).fill(0.25);
  const n = Math.min(peaks.length, Math.floor(iw / 3));
  const bw = iw / n;
  for (let i = 0; i < n; i++) {
    const t = ((i + 0.5) / n) * dur;
    const p = peaks[Math.floor((i / n) * peaks.length)];
    const bh = Math.max(2, p * (h - 16));
    const inSel = t >= sel.start && t <= sel.end;
    g.fillStyle = !inSel ? '#2a2a36' : t <= pos ? '#ff5a36' : '#6b6b7d';
    g.fillRect(pad + i * bw + bw * 0.2, (h - bh) / 2, Math.max(1, bw * 0.6), bh);
  }
  // Abspielposition
  g.fillStyle = '#ffffff';
  g.fillRect(x(pos) - 1, 4, 2, h - 8);
  // Griffe
  if (state.sel) {
    for (const t of [sel.start, sel.end]) {
      g.fillStyle = '#ffb23f';
      g.fillRect(x(t) - 1.5, 0, 3, h);
      g.beginPath();
      g.roundRect ? g.roundRect(x(t) - 7, h / 2 - 14, 14, 28, 5) : g.rect(x(t) - 7, h / 2 - 14, 14, 28);
      g.fill();
    }
  } else {
    // dezente Griffe an den Rändern als Hinweis
    g.fillStyle = 'rgba(255,178,63,.55)';
    for (const t of [0, dur]) {
      g.beginPath();
      g.roundRect ? g.roundRect(x(t) - 5, h / 2 - 11, 10, 22, 4) : g.rect(x(t) - 5, h / 2 - 11, 10, 22);
      g.fill();
    }
  }
}

let drag = null;
function timeAt(clientX) {
  const s = byId(state.sheetId);
  const r = wave.getBoundingClientRect();
  const pad = 14;
  const f = Math.min(1, Math.max(0, (clientX - r.left - pad) / (r.width - pad * 2)));
  return f * (s.duration || audio.duration || 0);
}
wave.addEventListener('pointerdown', (e) => {
  const s = byId(state.sheetId);
  if (!s) return;
  wave.setPointerCapture(e.pointerId);
  const dur = s.duration;
  const sel = state.sel || { start: 0, end: dur };
  const r = wave.getBoundingClientRect();
  const pxPerSec = (r.width - 28) / dur;
  const t = timeAt(e.clientX);
  const dS = Math.abs(t - sel.start) * pxPerSec;
  const dE = Math.abs(t - sel.end) * pxPerSec;
  if (Math.min(dS, dE) < 24) {
    drag = dS <= dE ? 'start' : 'end';
    if (!state.sel) state.sel = { start: 0, end: dur };
  } else {
    drag = 'seek';
    seekTo(t);
  }
  drawAll();
});
wave.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const s = byId(state.sheetId);
  const t = timeAt(e.clientX);
  const minLen = Math.min(0.5, s.duration / 4);
  if (drag === 'start') {
    state.sel.start = Math.min(t, state.sel.end - minLen);
    seekTo(state.sel.start);
  } else if (drag === 'end') {
    state.sel.end = Math.max(t, state.sel.start + minLen);
  } else seekTo(t);
  renderSheetControls();
  drawAll();
});
const endDrag = () => {
  if (drag && drag !== 'seek' && state.sel) {
    const s = byId(state.sheetId);
    if (state.sel.start < 0.05 && state.sel.end > s.duration - 0.05) state.sel = null;
    renderSheetControls();
    drawAll();
  }
  drag = null;
};
wave.addEventListener('pointerup', endDrag);
wave.addEventListener('pointercancel', endDrag);

async function seekTo(t) {
  if (state.currentId !== state.sheetId) await load(state.sheetId);
  audio.currentTime = t;
}

$('trimReset').addEventListener('click', () => { state.sel = null; renderSheetControls(); drawAll(); });

$('trimApply').addEventListener('click', async () => {
  const s = byId(state.sheetId);
  if (!s || !state.sel) return;
  busy(true, 'Wird zugeschnitten …');
  try {
    const f = await dbGetFile(s.id);
    let blob = null, buf = null;
    if (f.blob.type === 'audio/mp4') {
      // AAC direkt schneiden, ohne Neukodierung
      try {
        blob = Remux.extractAac(await f.blob.arrayBuffer(), state.sel.start, state.sel.end).blob;
        buf = await decode(await blob.arrayBuffer());
      } catch (e) { console.warn('AAC-Schnitt ging nicht, nehme WAV', e); blob = null; }
    }
    if (!blob) {
      const full = await decode(await f.blob.arrayBuffer());
      const a = Math.floor(state.sel.start * full.sampleRate);
      const b = Math.min(full.length, Math.ceil(state.sel.end * full.sampleRate));
      blob = encodeWav(full, a, b);
      buf = await decode(await blob.arrayBuffer());
    }
    await dbPutFile({ id: s.id, blob, orig: f.orig || f.blob });
    s.peaks = computePeaks(buf);
    s.duration = buf.duration;
    s.size = blob.size + (f.orig || f.blob).size;
    s.trimmed = true;
    await dbPutMeta(s);
    state.sel = null;
    await reloadCurrent(s.id);
    toast('Zugeschnitten ✓ (Original bleibt gesichert)');
  } catch (e) {
    console.error(e);
    toast('Zuschneiden ging bei dieser Datei nicht', 3000);
  }
  busy(false);
});

$('restoreBtn').addEventListener('click', async () => {
  const s = byId(state.sheetId);
  if (!s) return;
  busy(true, 'Original wird geladen …');
  try {
    const f = await dbGetFile(s.id);
    if (!f.orig) throw new Error('kein Original');
    const buf = await decode(await f.orig.arrayBuffer());
    await dbPutFile({ id: s.id, blob: f.orig, orig: null });
    s.peaks = computePeaks(buf);
    s.duration = buf.duration;
    s.size = f.orig.size;
    s.trimmed = false;
    await dbPutMeta(s);
    state.sel = null;
    await reloadCurrent(s.id);
    toast('Original wiederhergestellt ✓');
  } catch (e) {
    console.error(e);
    toast('Original nicht gefunden', 3000);
  }
  busy(false);
});

async function reloadCurrent(id) {
  const wasCurrent = state.currentId === id;
  if (wasCurrent) { audio.pause(); state.currentId = null; }
  await load(id);
  render();
  renderSheetHead();
  renderSheetControls();
  drawAll();
}

addEventListener('resize', () => drawAll());

/* ---------- Start ---------- */
(async function init() {
  try {
    state.sounds = (await dbAll()).sort((a, b) => b.created - a.created);
    for (const s of state.sounds) {
      if (s.size == null) {
        const f = await dbGetFile(s.id);
        s.size = f ? f.blob.size + (f.orig ? f.orig.size : 0) : 0;
        await dbPutMeta(s);
      }
    }
  } catch (e) {
    console.error(e);
    toast('Speicher nicht verfügbar. Privates Surfen aus?', 4000);
  }
  render();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW', e));
  }
})();

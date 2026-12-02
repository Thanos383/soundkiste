'use strict';

/* =========================================================
   SoundVault (früher Soundkiste) – speichert die Tonspur von Videos (z. B. aus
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
  sel: null,         // {start, end} in Sekunden, Auswahl zum Zuschneiden
  // Was nach dem Ende passiert: 'shuffle' (zufällig), 'next' (Sound darunter), 'repeat'
  mode: (() => {
    try {
      const m = localStorage.getItem('soundkiste-mode');
      if (m) return m;
      return localStorage.getItem('soundkiste-shuffle') === '0' ? 'next' : 'shuffle';
    } catch (e) { return 'shuffle'; }
  })(),
  recent: [],        // zuletzt gespielte IDs, damit sich nichts zu schnell wiederholt
  history: [],       // für „Zurück“ im Zufallsmodus
  sorting: false,    // Sortier-Modus in der Liste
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

/* ---------- TikTok-Abspann entfernen ---------- */
// Beim Speichern hängt TikTok ans Video einen Abspann mit eigenem Jingle an.
// Deshalb werden die letzten Sekunden jedes Sounds abgeschnitten.
const OUTRO_SEC = 4;
const APP_VERSION = 9;
async function cutOutro(blob, buf) {
  if (buf.duration <= OUTRO_SEC + 1) return null; // zu kurz, nichts abschneiden
  const end = buf.duration - OUTRO_SEC;
  const frames = Math.floor(end * buf.sampleRate);
  let cut = null;
  if (blob.type === 'audio/mp4') {
    try { cut = Remux.extractAac(await blob.arrayBuffer(), 0, end).blob; } catch (e) { console.warn('AAC-Schnitt ging nicht', e); }
  }
  if (!cut) cut = encodeWav(buf, 0, frames);
  return { blob: cut, peaks: computePeaks(buf, 0, frames), duration: end };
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
      let blob, peaks = null, duration = 0, orig = null, buf = null;
      try {
        const ab = await file.arrayBuffer();
        // 1. Versuch: Original-Tonspur 1:1 übernehmen (klein, bitgenau)
        try {
          const r = Remux.extractAac(ab);
          buf = await decode(await r.blob.arrayBuffer());
          if (!buf.length) throw new Error('leer');
          peaks = computePeaks(buf);
          duration = buf.duration;
          blob = r.blob;
        } catch (e) {
          // 2. Versuch: Ton dekodieren und als WAV speichern
          console.warn('Remux ging nicht, nehme WAV', e);
          buf = await decode(ab);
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
        buf = null;
      }
      if (buf) {
        const c = await cutOutro(blob, buf);
        if (c) { blob = c.blob; peaks = c.peaks; duration = c.duration; }
      }
      await dbPutFile({ id, blob, orig: null });
      const top = state.sounds.reduce((m, x) => Math.min(m, x.order ?? 0), 0);
      const meta = {
        id, name, created: Date.now(), duration, peaks, fav: false,
        outroCut: true, origCleaned: true, size: blob.size, order: top - 1,
      };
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
const PALETTE = [
  ['#ff5b3a', '#ffb340'], ['#7c5cff', '#ff6ec7'], ['#00b4d8', '#7cf29c'], ['#ff3d77', '#ff9e5e'],
  ['#3d7bff', '#46e0ff'], ['#f7b500', '#ff6b3d'], ['#b44dff', '#5cc8ff'], ['#16c79a', '#d4f55a'],
];
function artStyle(s) {
  let h = 0;
  for (const c of s.id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const [a, b] = PALETTE[h % PALETTE.length];
  return `--g1:${a};--g2:${b}`;
}
const EQ = '<span class="eq"><i></i><i></i><i></i><i></i></span>';
function setArt(el, s, playing) {
  el.setAttribute('style', artStyle(s));
  el.classList.toggle('playing', !!playing);
  if (!el.firstChild) el.innerHTML = EQ;
}
const STAR = '<svg class="fav" viewBox="0 0 24 24"><path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.8l-5.2 2.8 1-5.8-4.3-4.1 5.9-.9z"/></svg>';
const MORE = '<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>';
function esc(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const HANDLE = '<svg viewBox="0 0 24 24"><path d="M5 8h14M5 12h14M5 16h14"/></svg>';
const sortSounds = () => state.sounds.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
const fmtDate = (t) => new Date(t).toLocaleDateString('de-DE', { day: 'numeric', month: 'short' });
function render() {
  const q = state.query.trim().toLowerCase();
  const list = state.sounds.filter((s) =>
    (state.filter === 'all' || s.fav) && (!q || s.name.toLowerCase().includes(q)));
  const playing = !audio.paused;
  $('list').innerHTML = list.map((s) => {
    const cur = s.id === state.currentId;
    return `<li class="item${cur ? ' current' : ''}" data-id="${s.id}" data-act="${state.sorting ? 'none' : 'play'}">
      <span class="art${cur && playing ? ' playing' : ''}" style="${artStyle(s)}">${EQ}</span>
      <div class="item-main">
        <div class="item-name">${esc(s.name)}</div>
        <div class="item-meta">${s.fav ? STAR : ''}<span>${fmt(s.duration)} · ${fmtDate(s.created)}</span></div>
      </div>
      ${state.sorting
        ? `<span class="item-handle" data-act="none" aria-label="Verschieben">${HANDLE}</span>`
        : `<button class="item-more" data-act="open" aria-label="Details">${MORE}</button>`}
    </li>`;
  }).join('');
  const total = state.sounds.length;
  const bytes = state.sounds.reduce((a, s) => a + (s.size || 0), 0);
  $('count').textContent = total
    ? `${total} Sound${total === 1 ? '' : 's'} · ${fmtSize(bytes)}`
    : 'Deine Sounds, genau wie auf TikTok';
  $('empty').hidden = total > 0;
  $('tools').hidden = total === 0 || state.sorting;
  $('sortBar').hidden = !state.sorting;
  $('list').classList.toggle('sorting', state.sorting);
  if (total && !list.length) {
    $('list').innerHTML = `<li class="list-msg">${state.filter === 'fav' ? 'Noch keine Favoriten.<br>Öffne einen Sound und tippe auf den Stern.' : 'Nichts gefunden.'}</li>`;
  }
  renderMini();
}

$('list').addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  const li = e.target.closest('.item');
  if (!el || !li) return;
  const id = li.dataset.id;
  if (state.sorting || el.dataset.act === 'none') return;
  if (el.dataset.act === 'open') openSheet(id);
  else togglePlay(id);
});
$('search').addEventListener('input', (e) => { state.query = e.target.value; render(); });
document.querySelectorAll('.tools .seg').forEach((c) => c.addEventListener('click', () => {
  document.querySelectorAll('.tools .seg').forEach((x) => x.classList.toggle('active', x === c));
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
  state.recent = state.recent.filter((x) => x !== id).concat(id).slice(-20);
  audio.src = currentUrl;
  const s = byId(id);
  if ('mediaSession' in navigator && s) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: s.name, artist: 'SoundVault',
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
audio.addEventListener('play', () => { render(); renderSheetControls(); tick(); });
audio.addEventListener('pause', () => { render(); renderSheetControls(); });
audio.addEventListener('ended', () => {
  if (state.mode === 'repeat') { audio.currentTime = state.sel ? state.sel.start : 0; audio.play(); }
  else nextSound(true);
});

/* ---------- Weiter / Zurück ---------- */
// Die Auswahl richtet sich nach der gerade sichtbaren Liste (Suche/Favoriten zählen mit).
function visibleSounds() {
  const q = state.query.trim().toLowerCase();
  return state.sounds.filter((s) => (state.filter === 'all' || s.fav) && (!q || s.name.toLowerCase().includes(q)));
}
function pickRandom() {
  let pool = visibleSounds();
  if (pool.length < 2) pool = state.sounds;
  pool = pool.filter((s) => s.id !== state.currentId);
  if (!pool.length) return null;
  // zuletzt gehörte Sounds meiden, solange es Alternativen gibt
  const past = state.recent.filter((x) => x !== state.currentId);
  const keep = Math.min(past.length, Math.floor(pool.length / 2));
  const avoid = new Set(keep ? past.slice(-keep) : []);
  const fresh = pool.filter((s) => !avoid.has(s.id));
  const from = fresh.length ? fresh : pool;
  return from[Math.floor(Math.random() * from.length)];
}
function neighbor(step) {
  let list = visibleSounds();
  if (!list.some((s) => s.id === state.currentId)) list = state.sounds;
  if (!list.length) return null;
  const i = list.findIndex((s) => s.id === state.currentId);
  return list[(i + step + list.length) % list.length];
}
async function switchTo(id, { back = false } = {}) {
  if (!id) return;
  if (!back && state.currentId && state.currentId !== id) state.history = state.history.concat(state.currentId).slice(-50);
  const sheetWasCurrent = state.sheetId && state.sheetId === state.currentId;
  if (sheetWasCurrent) { state.sheetId = id; state.sel = null; }
  await load(id);
  audio.currentTime = 0;
  try { await audio.play(); } catch (e) { console.warn(e); }
  if (sheetWasCurrent) { renderSheetHead(); renderSheetControls(); drawAll(); }
  render();
}
async function nextSound(auto = false) {
  if (!state.currentId) return;
  const target = state.mode === 'shuffle' ? pickRandom() : neighbor(1);
  if (!target || target.id === state.currentId) {
    if (auto) { audio.currentTime = 0; render(); renderSheetControls(); drawAll(); }
    else { audio.currentTime = 0; audio.play(); }
    return;
  }
  await switchTo(target.id);
}
async function prevSound() {
  if (!state.currentId) return;
  if (audio.currentTime > 3) { audio.currentTime = 0; drawAll(); return; }
  if (state.mode === 'shuffle') {
    while (state.history.length) {
      const id = state.history.pop();
      if (byId(id)) return switchTo(id, { back: true });
    }
  }
  const target = neighbor(-1);
  if (target && target.id !== state.currentId) await switchTo(target.id, { back: true });
  else { audio.currentTime = 0; drawAll(); }
}
if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('play', () => togglePlay());
  navigator.mediaSession.setActionHandler('pause', () => audio.pause());
  try { navigator.mediaSession.setActionHandler('nexttrack', () => nextSound()); } catch (e) {}
  try { navigator.mediaSession.setActionHandler('previoustrack', () => prevSound()); } catch (e) {}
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
      if (state.mode === 'repeat') audio.currentTime = state.sel.start;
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
  setArt($('miniArt'), s, !audio.paused);
  $('miniPlay').innerHTML = audio.paused ? ICON_PLAY : ICON_PAUSE;
  drawMini();
}
function drawMini() {
  const s = byId(state.currentId);
  if (!s) return;
  const dur = audio.duration || s.duration || 1;
  $('miniFill').style.width = Math.min(100, (audio.currentTime / dur) * 100) + '%';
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
  $('favBtn').classList.toggle('on', s.fav);
  setArt($('sheetArt'), s, s.id === state.currentId && !audio.paused);
  $('tDur').textContent = fmt(s.duration);
}
function renderSheetControls() {
  const playingHere = state.sheetId && state.sheetId === state.currentId && !audio.paused;
  $('bigPlay').innerHTML = playingHere ? ICON_PAUSE : ICON_PLAY;
  if (state.sheetId) $('sheetArt').classList.toggle('playing', !!playingHere);
  document.querySelectorAll('.mode-opt').forEach((b) => {
    const on = b.dataset.mode === state.mode;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', on ? 'true' : 'false');
  });
  const s = byId(state.sheetId);
  const selActive = !!(state.sel && s);
  $('trimBar').hidden = !selActive;
  $('tSel').textContent = selActive ? `Ausschnitt ${fmt(state.sel.end - state.sel.start)}` : '';
}

$('backdrop').addEventListener('click', closeSheet);
$('bigPlay').addEventListener('click', () => togglePlay(state.sheetId));
document.querySelectorAll('.mode-opt').forEach((b) => b.addEventListener('click', () => {
  state.mode = b.dataset.mode;
  try { localStorage.setItem('soundkiste-mode', state.mode); } catch (e) {}
  renderSheetControls();
}));
$('nextBtn').addEventListener('click', () => nextSound());
$('prevBtn').addEventListener('click', () => prevSound());
$('miniNext').addEventListener('click', () => nextSound());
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
    g.fillStyle = !inSel ? '#24242c' : t <= pos ? '#ff5b3a' : '#5d5d6b';
    g.fillRect(pad + i * bw + bw * 0.2, (h - bh) / 2, Math.max(1, bw * 0.6), bh);
  }
  // Abspielposition
  g.fillStyle = '#ffffff';
  g.fillRect(x(pos) - 1, 4, 2, h - 8);
  // Griffe
  if (state.sel) {
    for (const t of [sel.start, sel.end]) {
      g.fillStyle = '#ffb340';
      g.fillRect(x(t) - 1.5, 0, 3, h);
      g.beginPath();
      g.roundRect ? g.roundRect(x(t) - 7, h / 2 - 14, 14, 28, 5) : g.rect(x(t) - 7, h / 2 - 14, 14, 28);
      g.fill();
    }
  } else {
    // dezente Griffe an den Rändern als Hinweis
    g.fillStyle = 'rgba(255,179,64,.5)';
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
    await dbPutFile({ id: s.id, blob, orig: null });
    s.peaks = computePeaks(buf);
    s.duration = buf.duration;
    s.size = blob.size;
    await dbPutMeta(s);
    state.sel = null;
    await reloadCurrent(s.id);
    toast('Zugeschnitten ✓');
  } catch (e) {
    console.error(e);
    toast('Zuschneiden ging bei dieser Datei nicht', 3000);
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

/* ---------- Sortieren ---------- */
function setSorting(on) {
  state.sorting = on;
  if (on) {
    // beim Sortieren immer die ganze Liste zeigen
    state.filter = 'all'; state.query = ''; $('search').value = '';
    document.querySelectorAll('.tools .seg').forEach((x) => x.classList.toggle('active', x.dataset.filter === 'all'));
  }
  render();
}
$('sortBtn').addEventListener('click', () => setSorting(true));
$('sortDone').addEventListener('click', () => setSorting(false));

let rowDrag = null;
$('list').addEventListener('pointerdown', (e) => {
  const handle = e.target.closest('.item-handle');
  if (!state.sorting || !handle) return;
  e.preventDefault();
  const li = handle.closest('.item');
  try { handle.setPointerCapture(e.pointerId); } catch (err) {}
  rowDrag = { li, startY: e.clientY };
  li.classList.add('dragging');
  if (navigator.vibrate) navigator.vibrate(10);
});
$('list').addEventListener('pointermove', (e) => {
  if (!rowDrag) return;
  const { li } = rowDrag;
  const list = $('list');
  // Nachbarn tauschen, sobald die Mitte überschritten ist
  const prev = li.previousElementSibling, next = li.nextElementSibling;
  const before = li.offsetTop;
  if (prev && e.clientY < prev.getBoundingClientRect().top + prev.offsetHeight / 2) list.insertBefore(li, prev);
  else if (next && e.clientY > next.getBoundingClientRect().top + next.offsetHeight / 2) list.insertBefore(next, li);
  rowDrag.startY += li.offsetTop - before;
  li.style.transform = `translateY(${e.clientY - rowDrag.startY}px)`;
  // am Rand mitscrollen
  if (e.clientY < 140) scrollBy(0, -10);
  else if (e.clientY > innerHeight - 120) scrollBy(0, 10);
});
async function endRowDrag() {
  if (!rowDrag) return;
  const { li } = rowDrag;
  rowDrag = null;
  li.classList.remove('dragging');
  li.style.transform = '';
  const ids = [...$('list').querySelectorAll('.item')].map((x) => x.dataset.id);
  for (let i = 0; i < ids.length; i++) {
    const s = byId(ids[i]);
    if (s && s.order !== i) { s.order = i; await dbPutMeta(s); }
  }
  sortSounds();
}
$('list').addEventListener('pointerup', endRowDrag);
$('list').addEventListener('pointercancel', endRowDrag);

/* ---------- Anleitung ---------- */
function openGuide(anchor) {
  $('guide').classList.add('open');
  $('guide').setAttribute('aria-hidden', 'false');
  $('guide').scrollTop = 0;
  if (anchor) requestAnimationFrame(() => $(anchor).scrollIntoView({ block: 'start' }));
  try { localStorage.setItem('soundkiste-guide-seen', '1'); } catch (e) {}
}
function closeGuide() {
  $('guide').classList.remove('open');
  $('guide').setAttribute('aria-hidden', 'true');
}
$('helpBtn').addEventListener('click', () => openGuide());
$('emptyHelp').addEventListener('click', () => openGuide());
$('guideClose').addEventListener('click', closeGuide);
$('installTip').addEventListener('click', () => openGuide());
$('file').addEventListener('click', closeGuide);

const isStandalone = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
$('installTip').hidden = !(isIOS && !isStandalone());
$('version').textContent = `Version ${APP_VERSION} · schneidet ${OUTRO_SEC} s am Ende ab`;

// Einmalig: Sounds von vor diesem Update ebenfalls ohne Abspann.
// Selbst zugeschnittene Sounds bleiben unberührt; das Original bleibt gesichert.
async function cutOutroOfOldSounds() {
  const todo = state.sounds.filter((s) => s.outroCut === undefined);
  let n = 0;
  for (const s of todo) {
    try {
      if (!s.trimmed) {
        busy(true, 'Abspann wird entfernt …');
        const f = await dbGetFile(s.id);
        const buf = await decode(await f.blob.arrayBuffer());
        const c = await cutOutro(f.blob, buf);
        if (c) {
          await dbPutFile({ id: s.id, blob: c.blob, orig: null });
          Object.assign(s, { peaks: c.peaks, duration: c.duration, trimmed: true, size: c.blob.size });
          n++;
        }
      }
    } catch (e) { console.warn('Abspann bei', s.name, e); }
    s.outroCut = true;
    await dbPutMeta(s);
  }
  busy(false);
  if (n) toast(`Bei ${n} Sound${n === 1 ? '' : 's'} den TikTok-Abspann entfernt ✓`, 3000);
}

/* ---------- Start ---------- */
(async function init() {
  try {
    state.sounds = (await dbAll()).sort((a, b) => b.created - a.created);
    // Reihenfolge: ältere Daten ohne 'order' bekommen die bisherige Sortierung (neueste oben)
    if (state.sounds.some((s) => s.order == null)) {
      for (let i = 0; i < state.sounds.length; i++) { state.sounds[i].order = i; await dbPutMeta(state.sounds[i]); }
    }
    sortSounds();
    // Gesicherte Original-Kopien gibt es nicht mehr: Speicher freigeben
    for (const s of state.sounds) {
      if (s.origCleaned) continue;
      const f = await dbGetFile(s.id);
      if (f && f.orig) await dbPutFile({ id: s.id, blob: f.blob, orig: null });
      s.size = f ? f.blob.size : 0;
      s.origCleaned = true;
      await dbPutMeta(s);
    }
  } catch (e) {
    console.error(e);
    toast('Speicher nicht verfügbar. Privates Surfen aus?', 4000);
  }
  await cutOutroOfOldSounds();
  render();
  let seen = false;
  try { seen = !!localStorage.getItem('soundkiste-guide-seen'); } catch (e) {}
  if (!seen && !state.sounds.length) openGuide();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    // Neue Version automatisch laden: sobald ein neuer Service Worker übernimmt, einmal neu laden.
    const hadController = !!navigator.serviceWorker.controller;
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloaded) return;
      reloaded = true;
      if (audio.paused) location.reload();
    });
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((reg) => {
      // Beim Zurückkehren in die App nach Updates schauen
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') reg.update().catch(() => {});
      });
      reg.update().catch(() => {});
    }).catch((e) => console.warn('SW', e));
  }
})();

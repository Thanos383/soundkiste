'use strict';

/* =========================================================
   Remux: holt die AAC-Tonspur 1:1 aus einer MP4/MOV-Datei
   und packt sie in eine kleine .m4a – ohne Neukodierung.
   Der Ton bleibt bitgenau so wie im Video, die Datei ist
   etwa 5–10× kleiner als WAV. Optional nur ein Ausschnitt.
   ========================================================= */
(function (root) {
  const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts']);

  function str4(dv, o) {
    return String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));
  }
  function boxes(dv, start, end) {
    const out = [];
    let o = start;
    while (o + 8 <= end) {
      let size = dv.getUint32(o);
      const type = str4(dv, o + 4);
      let hdr = 8;
      if (size === 1) { size = Number(dv.getBigUint64(o + 8)); hdr = 16; }
      else if (size === 0) size = end - o;
      if (size < hdr || o + size > end) break;
      out.push({ type, start: o, end: o + size, body: o + hdr });
      o += size;
    }
    return out;
  }
  const child = (dv, box, type) => boxes(dv, box.body, box.end).find((b) => b.type === type);

  function parse(buf) {
    const dv = new DataView(buf);
    const top = boxes(dv, 0, buf.byteLength);
    const moov = top.find((b) => b.type === 'moov');
    if (!moov) throw new Error('kein moov');
    if (top.some((b) => b.type === 'moof')) throw new Error('fragmentiertes MP4');
    for (const trak of boxes(dv, moov.body, moov.end).filter((b) => b.type === 'trak')) {
      const mdia = child(dv, trak, 'mdia'); if (!mdia) continue;
      const hdlr = child(dv, mdia, 'hdlr'); if (!hdlr) continue;
      if (str4(dv, hdlr.body + 8) !== 'soun') continue;
      const mdhd = child(dv, mdia, 'mdhd');
      const v = dv.getUint8(mdhd.body);
      const timescale = dv.getUint32(mdhd.body + (v === 1 ? 20 : 12));
      const stbl = child(dv, child(dv, mdia, 'minf'), 'stbl');
      const get = (t) => child(dv, stbl, t);
      const stsd = get('stsd');
      if (str4(dv, stsd.body + 12) !== 'mp4a') throw new Error('kein AAC');

      // Dauer jedes Samples
      const stts = get('stts');
      const deltas = [];
      for (let i = 0, n = dv.getUint32(stts.body + 4); i < n; i++) {
        const cnt = dv.getUint32(stts.body + 8 + i * 8);
        const d = dv.getUint32(stts.body + 12 + i * 8);
        for (let k = 0; k < cnt; k++) deltas.push(d);
      }
      // Größe jedes Samples
      const stsz = get('stsz');
      const fixed = dv.getUint32(stsz.body + 4);
      const count = dv.getUint32(stsz.body + 8);
      const sizes = new Array(count);
      for (let i = 0; i < count; i++) sizes[i] = fixed || dv.getUint32(stsz.body + 12 + i * 4);
      // Chunk-Positionen
      const co = get('stco') || get('co64');
      const is64 = co.type === 'co64';
      const nChunks = dv.getUint32(co.body + 4);
      const chunkOff = [];
      for (let i = 0; i < nChunks; i++) {
        chunkOff.push(is64 ? Number(dv.getBigUint64(co.body + 8 + i * 8)) : dv.getUint32(co.body + 8 + i * 4));
      }
      // Samples pro Chunk
      const stsc = get('stsc');
      const runs = [];
      for (let i = 0, n = dv.getUint32(stsc.body + 4); i < n; i++) {
        runs.push({ first: dv.getUint32(stsc.body + 8 + i * 12), per: dv.getUint32(stsc.body + 12 + i * 12) });
      }
      const offsets = new Array(count);
      let s = 0;
      for (let c = 0; c < nChunks && s < count; c++) {
        let per = 0;
        for (const r of runs) if (r.first <= c + 1) per = r.per;
        let o = chunkOff[c];
        for (let k = 0; k < per && s < count; k++, s++) { offsets[s] = o; o += sizes[s]; }
      }
      if (s < count || deltas.length < count) throw new Error('Tabellen unvollständig');
      return {
        timescale, sizes, offsets, deltas: deltas.slice(0, count),
        stsd: new Uint8Array(buf, stsd.start, stsd.end - stsd.start),
      };
    }
    throw new Error('keine Tonspur');
  }

  /* ---------- Schreiben ---------- */
  function u32(n) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n); return b; }
  function u16(n) { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, n); return b; }
  function ascii(s) { return new Uint8Array([...s].map((c) => c.charCodeAt(0))); }
  const zeros = (n) => new Uint8Array(n);
  function cat(parts) {
    const len = parts.reduce((a, p) => a + p.length, 0);
    const out = new Uint8Array(len);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  }
  function box(type, ...parts) {
    const body = cat(parts);
    return cat([u32(body.length + 8), ascii(type), body]);
  }
  const MATRIX = cat([u32(0x10000), u32(0), u32(0), u32(0), u32(0x10000), u32(0), u32(0), u32(0), u32(0x40000000)]);

  /**
   * @param {ArrayBuffer} buf  MP4/MOV/M4A
   * @param {number} [from]    Startzeit in Sekunden
   * @param {number} [to]      Endzeit in Sekunden
   * @returns {{blob: Blob, duration: number}}
   */
  function extractAac(buf, from = 0, to = Infinity) {
    const t = parse(buf);
    const n = t.sizes.length;
    // Sample-Bereich passend zur Zeit wählen
    let a = 0, b = n, time = 0;
    const fromT = from * t.timescale, toT = to * t.timescale;
    for (let i = 0; i < n; i++) {
      if (time < fromT) a = i + 1;
      if (time < toT) b = i + 1;
      time += t.deltas[i];
    }
    if (a > 0) a--; // lieber ein Frame mehr als zu wenig
    if (b - a < 1) throw new Error('Ausschnitt zu kurz');
    const sizes = t.sizes.slice(a, b);
    const deltas = t.deltas.slice(a, b);
    const dur = deltas.reduce((x, y) => x + y, 0);

    // stts lauflängenkodiert
    const sttsRuns = [];
    for (const d of deltas) {
      const last = sttsRuns[sttsRuns.length - 1];
      if (last && last[1] === d) last[0]++; else sttsRuns.push([1, d]);
    }
    const src = new Uint8Array(buf);
    const mdatLen = sizes.reduce((x, y) => x + y, 0);

    const ftyp = box('ftyp', ascii('M4A '), u32(0), ascii('M4A '), ascii('mp4 '), ascii('isom'));
    const build = (chunkOffset) => {
      const stbl = box('stbl',
        t.stsd,
        box('stts', u32(0), u32(sttsRuns.length), ...sttsRuns.flatMap(([c, d]) => [u32(c), u32(d)])),
        box('stsc', u32(0), u32(1), u32(1), u32(sizes.length), u32(1)),
        box('stsz', u32(0), u32(0), u32(sizes.length), ...sizes.map(u32)),
        box('stco', u32(0), u32(1), u32(chunkOffset)));
      const minf = box('minf',
        box('smhd', u32(0), u16(0), u16(0)),
        box('dinf', box('dref', u32(0), u32(1), box('url ', u32(1)))),
        stbl);
      const mdia = box('mdia',
        box('mdhd', u32(0), u32(0), u32(0), u32(t.timescale), u32(dur), u16(0x55c4), u16(0)),
        box('hdlr', u32(0), u32(0), ascii('soun'), zeros(12), ascii('SoundHandler'), zeros(1)),
        minf);
      const tkhd = box('tkhd', u32(3), u32(0), u32(0), u32(1), u32(0), u32(dur), zeros(8),
        u16(0), u16(0), u16(0x0100), u16(0), MATRIX, u32(0), u32(0));
      const mvhd = box('mvhd', u32(0), u32(0), u32(0), u32(t.timescale), u32(dur),
        u32(0x10000), u16(0x0100), zeros(10), MATRIX, zeros(24), u32(2));
      return box('moov', mvhd, box('trak', tkhd, mdia));
    };
    const moovLen = build(0).length;
    const moov = build(ftyp.length + moovLen + 8);

    const mdat = new Uint8Array(8 + mdatLen);
    new DataView(mdat.buffer).setUint32(0, 8 + mdatLen);
    mdat.set(ascii('mdat'), 4);
    let o = 8;
    for (let i = a; i < b; i++) {
      mdat.set(src.subarray(t.offsets[i], t.offsets[i] + t.sizes[i]), o);
      o += t.sizes[i];
    }
    return { blob: new Blob([ftyp, moov, mdat], { type: 'audio/mp4' }), duration: dur / t.timescale };
  }

  root.Remux = { extractAac };
})(typeof window !== 'undefined' ? window : globalThis);

// Turns the WebM that the browser's MediaRecorder writes (no length, no seek index, so players
// treat it like a livestream) into a normal MP4 with a full index. It only repackages:
// the video and audio data are copied as-is, so there is no quality loss.
//
// Usage: const m = new WebmToMp4(); for each recorded chunk: m.feed(uint8Array, blob);
//        then const mp4Blob = m.finish();
// Video: VP9, VP8 or H.264. Audio: Opus (or none).

const ID = {
  Segment: 0x18538067, Info: 0x1549a966, TimecodeScale: 0x2ad7b1, Tracks: 0x1654ae6b,
  TrackEntry: 0xae, TrackNumber: 0xd7, TrackType: 0x83, CodecID: 0x86, CodecPrivate: 0x63a2,
  Video: 0xe0, PixelWidth: 0xb0, PixelHeight: 0xba, Audio: 0xe1, SamplingFrequency: 0xb5,
  Channels: 0x9f, Cluster: 0x1f43b675, Timecode: 0xe7, SimpleBlock: 0xa3, BlockGroup: 0xa0, Block: 0xa1,
};
const MASTERS = new Set([ID.Segment, ID.Info, ID.Tracks, ID.TrackEntry, ID.Video, ID.Audio, ID.Cluster, ID.BlockGroup]);
const VALUES = new Set([
  ID.TimecodeScale, ID.TrackNumber, ID.TrackType, ID.CodecID, ID.CodecPrivate,
  ID.PixelWidth, ID.PixelHeight, ID.SamplingFrequency, ID.Channels, ID.Timecode,
]);

function readVint(b, p, keepMarker) {
  if (p >= b.length) return null;
  const first = b[p];
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && !(first & mask)) { len++; mask >>= 1; }
  if (len > 8) throw new Error('Corrupt recording data');
  if (p + len > b.length) return null;
  let v = keepMarker ? first : first & (mask - 1);
  let allOnes = (first & (mask - 1)) === mask - 1;
  for (let i = 1; i < len; i++) {
    v = v * 256 + b[p + i];
    if (b[p + i] !== 0xff) allOnes = false;
  }
  return { v, len, unknown: !keepMarker && allOnes };
}

const uint = (d) => d.reduce((v, x) => v * 256 + x, 0);

// ---------- MP4 writing helpers ----------
const enc = new TextEncoder();
function cat(arrs) {
  let n = 0;
  for (const a of arrs) n += a.length;
  const out = new Uint8Array(n);
  let p = 0;
  for (const a of arrs) { out.set(a, p); p += a.length; }
  return out;
}
const u8 = (n) => new Uint8Array([n & 255]);
const u16 = (n) => new Uint8Array([(n >> 8) & 255, n & 255]);
const u32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n >>> 0); return b; };
const u64 = (n) => { const b = new Uint8Array(8); const d = new DataView(b.buffer); d.setUint32(0, Math.floor(n / 2 ** 32)); d.setUint32(4, n >>> 0); return b; };
const zeros = (n) => new Uint8Array(n);
const box = (type, ...kids) => { const body = cat(kids); return cat([u32(body.length + 8), enc.encode(type), body]); };
const full = (type, version, flags, ...kids) =>
  box(type, new Uint8Array([version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255]), ...kids);
const MATRIX = cat([0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000].map(u32));

function table(values, bytes) {
  const out = new Uint8Array(values.length * bytes);
  const d = new DataView(out.buffer);
  values.forEach((v, i) => {
    if (bytes === 4) d.setUint32(i * 4, v >>> 0);
    else { d.setUint32(i * 8, Math.floor(v / 2 ** 32)); d.setUint32(i * 8 + 4, v >>> 0); }
  });
  return out;
}

function stts(durations) {
  const runs = [];
  for (const d of durations) {
    const last = runs[runs.length - 1];
    if (last && last[1] === d) last[0]++;
    else runs.push([1, d]);
  }
  return full('stts', 0, 0, u32(runs.length), table(runs.flat(), 4));
}

export class WebmToMp4 {
  constructor() {
    this.buf = new Uint8Array(0);
    this.bufStart = 0; // file offset of buf[0]
    this.skip = 0; // bytes still to skip (payload that ran past the end of what we had)
    this.chunks = [];
    this.total = 0;
    this.tracks = [];
    this.cur = null;
    this.scale = 1e6; // nanoseconds per block timecode unit
    this.clusterTime = 0;
    this.samples = [];
  }

  feed(bytes, blob) {
    this.chunks.push({ blob, start: this.total, end: this.total + bytes.length });
    this.total += bytes.length;
    let data = bytes;
    if (this.skip) {
      const n = Math.min(this.skip, data.length);
      this.skip -= n;
      this.bufStart += n;
      data = data.subarray(n);
    }
    const b = this.buf.length ? cat([this.buf, data]) : data;
    let p = 0;
    while (p < b.length) {
      const id = readVint(b, p, true);
      if (!id) break;
      const sz = readVint(b, p + id.len, false);
      if (!sz) break;
      const body = p + id.len + sz.len;
      if (MASTERS.has(id.v)) {
        if (id.v === ID.TrackEntry) this.tracks.push((this.cur = {}));
        p = body; // step inside
        continue;
      }
      if (sz.unknown) throw new Error('Unexpected recording layout');
      if (id.v === ID.SimpleBlock || id.v === ID.Block) {
        const tn = readVint(b, body, false);
        if (!tn || body + tn.len + 3 > b.length) break;
        const rel = (b[body + tn.len] << 8) | b[body + tn.len + 1];
        const flags = b[body + tn.len + 2];
        if (flags & 0x06) throw new Error('Laced audio is not supported');
        const hdr = tn.len + 3;
        this.samples.push({
          track: tn.v,
          t: this.clusterTime + (rel > 0x7fff ? rel - 0x10000 : rel),
          key: id.v === ID.SimpleBlock ? !!(flags & 0x80) : false,
          start: this.bufStart + body + hdr,
          size: sz.v - hdr,
          b0: body + hdr < b.length ? b[body + hdr] : undefined,
        });
        p = body + sz.v;
      } else if (VALUES.has(id.v)) {
        if (body + sz.v > b.length) break;
        this.value(id.v, b.subarray(body, body + sz.v));
        p = body + sz.v;
      } else {
        p = body + sz.v; // something we don't need
      }
    }
    if (p > b.length) {
      this.skip = p - b.length;
      this.bufStart += b.length;
      this.buf = new Uint8Array(0);
    } else {
      this.bufStart += p;
      this.buf = b.slice(p);
    }
  }

  value(id, d) {
    const t = this.cur;
    switch (id) {
      case ID.TimecodeScale: this.scale = uint(d); break;
      case ID.Timecode: this.clusterTime = uint(d); break;
      case ID.TrackNumber: t.number = uint(d); break;
      case ID.TrackType: t.type = uint(d); break;
      case ID.CodecID: t.codec = new TextDecoder().decode(d).replace(/\0+$/, ''); break;
      case ID.CodecPrivate: t.priv = d.slice(); break;
      case ID.PixelWidth: t.width = uint(d); break;
      case ID.PixelHeight: t.height = uint(d); break;
      case ID.Channels: t.channels = uint(d); break;
      case ID.SamplingFrequency: {
        const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
        t.rate = d.length === 4 ? dv.getFloat32(0) : dv.getFloat64(0);
        break;
      }
      default: break;
    }
  }

  finish() {
    const v = this.tracks.find((t) => t.type === 1);
    const a = this.tracks.find((t) => t.type === 2);
    if (!v) throw new Error('No video in the recording');
    const msPerUnit = this.scale / 1e6;

    let vs = this.samples.filter((s) => s.track === v.number);
    // The recorder doesn't always flag keyframes, so read it from the frame itself where we can.
    for (const s of vs) {
      if (s.b0 === undefined) continue;
      if (v.codec === 'V_VP9') {
        const profile = ((s.b0 >> 5) & 1) | (((s.b0 >> 4) & 1) << 1);
        const shift = profile === 3 ? 1 : 0; // profile 3 has one extra reserved bit
        const showExisting = (s.b0 >> (3 - shift)) & 1;
        s.key = !showExisting && ((s.b0 >> (2 - shift)) & 1) === 0;
      } else if (v.codec === 'V_VP8') {
        s.key = (s.b0 & 1) === 0;
      }
    }
    const firstKey = vs.findIndex((s) => s.key);
    if (firstKey < 0) throw new Error('No keyframes in the recording');
    vs = vs.slice(firstKey);
    vs[0].key = true;
    const as = a ? this.samples.filter((s) => s.track === a.number && s.t >= vs[0].t - 1000 / msPerUnit) : [];

    const t0 = Math.min(vs[0].t, as.length ? as[0].t : Infinity);
    const tracks = [
      { kind: 'video', info: v, samples: vs, timescale: 1000, entry: videoEntry(v, vs[0].b0) },
    ];
    if (as.length) {
      const rate = Math.round(a.rate || 48000);
      tracks.push({ kind: 'audio', info: a, samples: as, timescale: rate, entry: audioEntry(a, rate) });
    }

    for (const tr of tracks) {
      const k = tr.timescale / 1000;
      const times = tr.samples.map((s) => Math.round((s.t - t0) * msPerUnit * k));
      const durs = times.map((x, i) => (i + 1 < times.length ? Math.max(0, times[i + 1] - x) : 0));
      const typical = durs.length > 1 ? durs[durs.length - 2] : Math.round(20 * k);
      durs[durs.length - 1] = typical || 1;
      tr.durs = durs;
      tr.offsetMs = Math.round(times[0] / k); // where this track starts on the timeline
      tr.mediaDur = durs.reduce((s, x) => s + x, 0);
      tr.movieDur = tr.offsetMs + Math.round(tr.mediaDur / k);
    }
    const movieDur = Math.max(...tracks.map((t) => t.movieDur));

    // Every sample becomes its own chunk, in recorded order, so offsets are simple.
    const keep = new Set(tracks.flatMap((t) => t.samples));
    const order = this.samples.filter((s) => keep.has(s));
    const dataBytes = order.reduce((s, x) => s + x.size, 0);
    const big = dataBytes + 16 > 0xffffffff;
    const mdatHdr = big ? cat([u32(1), enc.encode('mdat'), u64(dataBytes + 16)]) : cat([u32(dataBytes + 8), enc.encode('mdat')]);
    const ftyp = box('ftyp', enc.encode('isom'), u32(0x200), enc.encode('isomiso2iso6mp41'), v.codec.includes('AVC') ? enc.encode('avc1') : zeros(0));

    const build = (base) => {
      let pos = base;
      const offsets = new Map();
      for (const s of order) { offsets.set(s, pos); pos += s.size; }
      const traks = tracks.map((tr, i) => trak(tr, i + 1, offsets, movieDur));
      const mvhd = full('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(movieDur), u32(0x10000), u16(0x100), zeros(10), MATRIX, zeros(24), u32(tracks.length + 1));
      return box('moov', mvhd, ...traks);
    };
    const moovLen = build(0).length;
    const moov = build(ftyp.length + moovLen + mdatHdr.length);

    // Point at the original recorded bytes; nothing is copied until the file is written.
    const parts = [ftyp, moov, mdatHdr];
    let ci = 0;
    for (const s of order) {
      let start = s.start;
      const end = s.start + s.size;
      while (this.chunks[ci].end <= start) ci++;
      let j = ci;
      while (start < end) {
        const c = this.chunks[j];
        const stop = Math.min(end, c.end);
        parts.push(c.blob.slice(start - c.start, stop - c.start));
        start = stop;
        j++;
      }
    }
    return new Blob(parts, { type: 'video/mp4' });
  }
}

function videoEntry(v, firstByte) {
  const w = v.width || 0;
  const h = v.height || 0;
  const visual = (type, config) =>
    box(type, zeros(6), u16(1), zeros(16), u16(w), u16(h), u32(0x480000), u32(0x480000), u32(0), u16(1), zeros(32), u16(0x18), u16(0xffff), config);
  if (v.codec === 'V_VP9' || v.codec === 'V_VP8') {
    const profile = v.codec === 'V_VP9' && firstByte !== undefined ? ((firstByte >> 5) & 1) | (((firstByte >> 4) & 1) << 1) : 0;
    const level = w * h <= 1280 * 720 ? 31 : w * h <= 2048 * 1088 ? 41 : 51;
    const vpcC = full('vpcC', 1, 0, u8(profile), u8(level), u8((8 << 4) | (1 << 1)), u8(1), u8(1), u8(1), u16(0));
    return visual(v.codec === 'V_VP9' ? 'vp09' : 'vp08', vpcC);
  }
  if (v.codec === 'V_MPEG4/ISO/AVC' && v.priv?.[0] === 1) return visual('avc1', box('avcC', v.priv));
  throw new Error(`Video format ${v.codec} can't be put in MP4`);
}

function audioEntry(a, rate) {
  if (a.codec !== 'A_OPUS') throw new Error(`Audio format ${a.codec} can't be put in MP4`);
  const p = a.priv;
  const head = p && p.length >= 19 && new TextDecoder().decode(p.subarray(0, 8)) === 'OpusHead' ? p : null;
  const dv = head ? new DataView(head.buffer, head.byteOffset, head.byteLength) : null;
  const channels = head ? head[9] : a.channels || 2;
  const dOps = box(
    'dOps',
    u8(0),
    u8(channels),
    u16(head ? dv.getUint16(10, true) : 312),
    u32(head ? dv.getUint32(12, true) : rate),
    u16(head ? dv.getInt16(16, true) & 0xffff : 0),
    u8(head ? head[18] : 0),
    head && head[18] ? head.subarray(19) : zeros(0)
  );
  return box('Opus', zeros(6), u16(1), zeros(8), u16(channels), u16(16), u16(0), u16(0), u32(rate * 65536), dOps);
}

function trak(tr, trackId, offsets, movieDur) {
  const isVideo = tr.kind === 'video';
  const n = tr.samples.length;
  const tkhd = full(
    'tkhd', 0, 3, u32(0), u32(0), u32(trackId), u32(0), u32(tr.movieDur), zeros(8), u16(0), u16(0),
    u16(isVideo ? 0 : 0x100), u16(0), MATRIX, u32((isVideo ? tr.info.width || 0 : 0) * 65536), u32((isVideo ? tr.info.height || 0 : 0) * 65536)
  );
  // Edit list keeps audio and video in sync when one starts a little later.
  const edits = tr.offsetMs > 0
    ? [u32(tr.offsetMs), u32(0xffffffff), u32(0x10000), u32(tr.movieDur - tr.offsetMs), u32(0), u32(0x10000)]
    : [u32(tr.movieDur), u32(0), u32(0x10000)];
  const edts = box('edts', full('elst', 0, 0, u32(tr.offsetMs > 0 ? 2 : 1), ...edits));
  const mdhd = full('mdhd', 0, 0, u32(0), u32(0), u32(tr.timescale), u32(tr.mediaDur), u16(0x55c4), u16(0));
  const hdlr = full('hdlr', 0, 0, u32(0), enc.encode(isVideo ? 'vide' : 'soun'), zeros(12), enc.encode(isVideo ? 'VideoHandler\0' : 'SoundHandler\0'));
  const xmhd = isVideo ? full('vmhd', 0, 1, zeros(8)) : full('smhd', 0, 0, zeros(4));
  const dinf = box('dinf', full('dref', 0, 0, u32(1), full('url ', 0, 1)));
  const keys = [];
  tr.samples.forEach((s, i) => { if (s.key) keys.push(i + 1); });
  const stbl = box(
    'stbl',
    full('stsd', 0, 0, u32(1), tr.entry),
    stts(tr.durs),
    ...(isVideo ? [full('stss', 0, 0, u32(keys.length), table(keys, 4))] : []),
    full('stsc', 0, 0, u32(1), u32(1), u32(1), u32(1)),
    full('stsz', 0, 0, u32(0), u32(n), table(tr.samples.map((s) => s.size), 4)),
    full('co64', 0, 0, u32(n), table(tr.samples.map((s) => offsets.get(s)), 8))
  );
  return box('trak', tkhd, edts, box('mdia', mdhd, hdlr, box('minf', xmhd, dinf, stbl)));
}

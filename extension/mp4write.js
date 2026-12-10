// Writes a normal (non-fragmented) MP4 with a full seek index: ftyp, moov, then mdat.
// The sample data itself is passed in as Blob parts, so big files never have to sit in memory twice.

const enc = new TextEncoder();

export function cat(arrs) {
  let n = 0;
  for (const a of arrs) n += a.length;
  const out = new Uint8Array(n);
  let p = 0;
  for (const a of arrs) { out.set(a, p); p += a.length; }
  return out;
}
export const u8 = (n) => new Uint8Array([n & 255]);
export const u16 = (n) => new Uint8Array([(n >> 8) & 255, n & 255]);
export const u32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n >>> 0); return b; };
const u64 = (n) => { const b = new Uint8Array(8); const d = new DataView(b.buffer); d.setUint32(0, Math.floor(n / 2 ** 32)); d.setUint32(4, n >>> 0); return b; };
export const zeros = (n) => new Uint8Array(n);
export const box = (type, ...kids) => { const body = cat(kids); return cat([u32(body.length + 8), enc.encode(type), body]); };
export const full = (type, version, flags, ...kids) =>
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

function runs(values) {
  const out = [];
  for (const v of values) {
    const last = out[out.length - 1];
    if (last && last[1] === v) last[0]++;
    else out.push([1, v]);
  }
  return out;
}

/** Sample entry for a video track: 'avc1' + avcC, etc. */
export const visualEntry = (type, width, height, ...config) =>
  box(type, zeros(6), u16(1), zeros(16), u16(width), u16(height), u32(0x480000), u32(0x480000), u32(0), u16(1), zeros(32), u16(0x18), u16(0xffff), ...config);

export const audioEntry = (type, channels, rate, ...config) =>
  box(type, zeros(6), u16(1), zeros(8), u16(channels), u16(16), u16(0), u16(0), u32(rate * 65536), ...config);

/**
 * tracks: [{ kind: 'video'|'audio', timescale, entry, width?, height?,
 *            samples: [{ offset, size, dur, cts?, key? }],  // offset counts from the start of the sample data
 *            startMs,    // where the track's first frame shows on the shared timeline
 *            mediaTime   // media ticks to skip at the start (first frame's composition offset) }]
 * data: Blob parts holding all the samples back to back; dataSize: their total length.
 */
export function buildMp4({ tracks, data, dataSize, brands = ['isom', 'iso2', 'avc1', 'mp41'] }) {
  for (const tr of tracks) {
    tr.mediaDur = tr.samples.reduce((s, x) => s + x.dur, 0);
    // Frames are shown for as long as they're decoded (the composition offset only shifts the start).
    tr.editDur = Math.max(1, Math.round((tr.mediaDur / tr.timescale) * 1000));
    tr.movieDur = Math.round(tr.startMs || 0) + tr.editDur;
  }
  const movieDur = Math.max(...tracks.map((t) => t.movieDur));
  const big = dataSize + 16 > 0xffffffff;
  const mdatHdr = big ? cat([u32(1), enc.encode('mdat'), u64(dataSize + 16)]) : cat([u32(dataSize + 8), enc.encode('mdat')]);
  const ftyp = box('ftyp', enc.encode(brands[0]), u32(0x200), ...brands.map((b) => enc.encode(b)));

  const build = (base) => {
    const traks = tracks.map((tr, i) => trak(tr, i + 1, base));
    const mvhd = full('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(movieDur), u32(0x10000), u16(0x100), zeros(10), MATRIX, zeros(24), u32(tracks.length + 1));
    return box('moov', mvhd, ...traks);
  };
  const moovLen = build(0).length;
  const moov = build(ftyp.length + moovLen + mdatHdr.length);
  return new Blob([ftyp, moov, mdatHdr, ...data], { type: 'video/mp4' });
}

function trak(tr, trackId, base) {
  const isVideo = tr.kind === 'video';
  const n = tr.samples.length;
  const startMs = Math.round(tr.startMs || 0);
  const tkhd = full(
    'tkhd', 0, 3, u32(0), u32(0), u32(trackId), u32(0), u32(tr.movieDur), zeros(8), u16(0), u16(0),
    u16(isVideo ? 0 : 0x100), u16(0), MATRIX, u32((isVideo ? tr.width || 0 : 0) * 65536), u32((isVideo ? tr.height || 0 : 0) * 65536)
  );
  const edits = startMs > 0
    ? [u32(startMs), u32(0xffffffff), u32(0x10000), u32(tr.editDur), u32(tr.mediaTime || 0), u32(0x10000)]
    : [u32(tr.editDur), u32(tr.mediaTime || 0), u32(0x10000)];
  const edts = box('edts', full('elst', 0, 0, u32(startMs > 0 ? 2 : 1), ...edits));
  const mdhd = full('mdhd', 0, 0, u32(0), u32(0), u32(tr.timescale), u32(tr.mediaDur), u16(0x55c4), u16(0));
  const hdlr = full('hdlr', 0, 0, u32(0), enc.encode(isVideo ? 'vide' : 'soun'), zeros(12), enc.encode(isVideo ? 'VideoHandler\0' : 'SoundHandler\0'));
  const xmhd = isVideo ? full('vmhd', 0, 1, zeros(8)) : full('smhd', 0, 0, zeros(4));
  const dinf = box('dinf', full('dref', 0, 0, u32(1), full('url ', 0, 1)));

  const extra = [];
  if (isVideo) {
    const keys = [];
    tr.samples.forEach((s, i) => { if (s.key) keys.push(i + 1); });
    if (keys.length < n) extra.push(full('stss', 0, 0, u32(keys.length), table(keys, 4)));
  }
  const ctts = tr.samples.map((s) => s.cts || 0);
  if (ctts.some((c) => c !== 0)) {
    const r = runs(ctts);
    extra.push(full('ctts', ctts.some((c) => c < 0) ? 1 : 0, 0, u32(r.length), table(r.flat(), 4)));
  }
  const dr = runs(tr.samples.map((s) => s.dur));
  const stbl = box(
    'stbl',
    full('stsd', 0, 0, u32(1), tr.entry),
    full('stts', 0, 0, u32(dr.length), table(dr.flat(), 4)),
    ...extra,
    full('stsc', 0, 0, u32(1), u32(1), u32(1), u32(1)),
    full('stsz', 0, 0, u32(0), u32(n), table(tr.samples.map((s) => s.size), 4)),
    full('co64', 0, 0, u32(n), table(tr.samples.map((s) => base + s.offset), 8))
  );
  return box('trak', tkhd, edts, box('mdia', mdhd, hdlr, box('minf', xmhd, dinf, stbl)));
}

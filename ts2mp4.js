// Turns an HLS stream's MPEG-TS pieces (.ts) into one normal MP4 with a seek index.
// Only repackages: the H.264 video and AAC audio are copied as they are, so there's no quality loss.
// Joining .ts pieces as-is gives a file with no index, so players stutter and guess when you skip;
// timestamps that jump between pieces (ads, splices) also get smoothed out here.
//
// Usage: const m = new TsToMp4(); m.feed(uint8Array) for the stream's bytes in order (any chunk size);
//        then const mp4Blob = m.finish();

import { box, full, cat, u8, u16, u32, zeros, visualEntry, audioEntry, buildMp4 } from './mp4write.js';

const PACKET = 188;
const WRAP = 2 ** 33; // TS clocks are 33 bits and roll over (about every 26.5 hours)
const HZ = 90000;
const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

export class UnsupportedStream extends Error {}

export class TsToMp4 {
  constructor() {
    this.left = new Uint8Array(0);
    this.pmtPid = -1;
    this.videoPid = -1;
    this.audioPid = -1;
    this.videoType = 0;
    this.audioType = 0;
    this.pes = new Map(); // pid -> { chunks: [] }

    this.sps = null;
    this.pps = null;
    this.video = []; // { offset, size, dts, pts, key }
    this.audio = []; // { offset, size, pts }
    this.aac = null; // { profile, rateIndex, channels }
    this.aacLeft = new Uint8Array(0);
    this.aacPts = null;

    this.clock = { video: { last: null, add: 0 }, audio: { last: null, add: 0 } };
    this.pending = [];
    this.parts = [];
    this.size = 0;
  }

  feed(bytes) {
    let b = this.left.length ? cat([this.left, bytes]) : bytes;
    let p = 0;
    // Find the first sync byte (some segments start with an ID3 tag or junk).
    while (p + PACKET <= b.length && !(b[p] === 0x47 && (p + PACKET >= b.length || b[p + PACKET] === 0x47))) p++;
    for (; p + PACKET <= b.length; p += PACKET) {
      if (b[p] !== 0x47) {
        // Lost sync: look for the next packet start.
        let q = p + 1;
        while (q + PACKET <= b.length && !(b[q] === 0x47 && (q + PACKET >= b.length || b[q + PACKET] === 0x47))) q++;
        p = q - PACKET;
        continue;
      }
      this.packet(b.subarray(p, p + PACKET));
    }
    this.left = b.slice(p);
    this.flushPending();
  }

  packet(pk) {
    const pusi = (pk[1] & 0x40) !== 0;
    const pid = ((pk[1] & 0x1f) << 8) | pk[2];
    const afc = (pk[3] >> 4) & 3;
    if (!(afc & 1)) return; // no payload
    let off = 4;
    if (afc & 2) off += 1 + pk[4];
    if (off >= PACKET) return;
    const payload = pk.subarray(off);

    if (pid === 0) { if (pusi) this.pat(payload); return; }
    if (pid === this.pmtPid) { if (pusi) this.pmt(payload); return; }
    if (pid !== this.videoPid && pid !== this.audioPid) return;

    let st = this.pes.get(pid);
    if (pusi) {
      if (st) this.endPes(pid, st);
      st = { chunks: [] };
      this.pes.set(pid, st);
    }
    if (st) st.chunks.push(payload.slice());
  }

  pat(p) {
    const s = 1 + p[0]; // pointer field
    const len = ((p[s + 1] & 0x0f) << 8) | p[s + 2];
    const end = Math.min(p.length, s + 3 + len - 4);
    for (let i = s + 8; i + 4 <= end; i += 4) {
      const program = (p[i] << 8) | p[i + 1];
      if (program !== 0) { this.pmtPid = ((p[i + 2] & 0x1f) << 8) | p[i + 3]; return; }
    }
  }

  pmt(p) {
    const s = 1 + p[0];
    const len = ((p[s + 1] & 0x0f) << 8) | p[s + 2];
    const end = Math.min(p.length, s + 3 + len - 4);
    const infoLen = ((p[s + 10] & 0x0f) << 8) | p[s + 11];
    for (let i = s + 12 + infoLen; i + 5 <= end;) {
      const type = p[i];
      const pid = ((p[i + 1] & 0x1f) << 8) | p[i + 2];
      const esLen = ((p[i + 3] & 0x0f) << 8) | p[i + 4];
      if (this.videoPid < 0 && [0x1b, 0x24, 0x02, 0x10].includes(type)) { this.videoPid = pid; this.videoType = type; }
      else if (this.audioPid < 0 && [0x0f, 0x03, 0x04, 0x81, 0x87, 0x11].includes(type)) { this.audioPid = pid; this.audioType = type; }
      i += 5 + esLen;
    }
    if (this.videoPid >= 0 && this.videoType !== 0x1b) {
      throw new UnsupportedStream(this.videoType === 0x24 ? 'HEVC (H.265) video' : 'this video format');
    }
    if (this.audioPid >= 0 && this.audioType !== 0x0f) {
      throw new UnsupportedStream({ 0x03: 'MP3', 0x04: 'MP3', 0x81: 'AC-3', 0x87: 'E-AC-3', 0x11: 'LATM AAC' }[this.audioType] + ' audio');
    }
  }

  endPes(pid, st) {
    const d = cat(st.chunks);
    if (d.length < 9 || d[0] !== 0 || d[1] !== 0 || d[2] !== 1) return;
    const flags = d[7] >> 6;
    const hdrLen = d[8];
    const body = d.subarray(9 + hdrLen);
    let pts = null;
    let dts = null;
    if (flags & 2) pts = readTs(d, 9);
    if (flags === 3) dts = readTs(d, 14);
    if (pid === this.videoPid) this.onVideo(body, pts, dts ?? pts);
    else this.onAudio(body, pts);
  }

  /** Unwraps the 33-bit clock and smooths over jumps (new piece restarts at 0, ad breaks, etc). */
  time(kind, raw, expected) {
    const c = this.clock[kind];
    let t = raw + c.add;
    if (c.last !== null) {
      while (t < c.last - WRAP / 2) { c.add += WRAP; t += WRAP; }
      // Backwards or more than 10 s ahead: carry on from where the stream should be.
      if (expected !== null && (t < c.last - HZ || t > c.last + 10 * HZ)) {
        c.add += expected - t;
        t = expected;
      }
    }
    c.last = t;
    return t;
  }

  onVideo(data, pts, dts) {
    const nals = splitNals(data);
    const keep = [];
    let key = false;
    for (const n of nals) {
      const type = n[0] & 0x1f;
      if (type === 7) { if (!this.sps) this.sps = n.slice(); continue; }
      if (type === 8) { if (!this.pps) this.pps = n.slice(); continue; }
      if (type === 9) continue; // access unit delimiter
      if (type === 5) key = true;
      if (type === 6 && n[1] === 6) key = true; // SEI recovery point: a keyframe without an IDR
      keep.push(n);
    }
    if (!keep.length) return;
    const out = new Uint8Array(keep.reduce((s, n) => s + 4 + n.length, 0));
    let p = 0;
    for (const n of keep) {
      out[p] = n.length >>> 24; out[p + 1] = (n.length >> 16) & 255; out[p + 2] = (n.length >> 8) & 255; out[p + 3] = n.length & 255;
      out.set(n, p + 4);
      p += 4 + n.length;
    }

    const last = this.video[this.video.length - 1];
    if (dts === null || !last && !key) {
      // No timestamp: this continues the previous frame. Before the first keyframe: nothing to show yet.
      if (dts === null && last) this.append(out, last);
      return;
    }
    const prevDur = last ? Math.max(1, last.dts - (this.video[this.video.length - 2]?.dts ?? last.dts - 3000)) : 3000;
    const t = this.time('video', dts, last ? last.dts + prevDur : null);
    const ct = pts === null ? t : t + (pts - dts);
    this.video.push({ offset: this.size, size: out.length, dts: t, pts: ct, key });
    this.write(out);
  }

  onAudio(data, pts) {
    let b = this.aacLeft.length ? cat([this.aacLeft, data]) : data;
    if (pts !== null) {
      const expected = this.audio.length && this.aac ? this.aacPts : null;
      const t = this.time('audio', pts, expected);
      // Within 0.1 s of where the audio already is (including a frame left over from the last packet):
      // keep counting frames so it stays seamless. Further off means a real gap.
      this.aacPts = expected !== null && Math.abs(t - expected) < HZ / 10 ? expected : t;
    }
    let p = 0;
    while (p + 7 <= b.length) {
      if (b[p] !== 0xff || (b[p + 1] & 0xf0) !== 0xf0) { p++; continue; }
      const len = ((b[p + 3] & 3) << 11) | (b[p + 4] << 3) | (b[p + 5] >> 5);
      const hdr = b[p + 1] & 1 ? 7 : 9;
      if (len < hdr) { p++; continue; }
      if (p + len > b.length) break; // finishes in the next packet
      if (!this.aac) {
        this.aac = { profile: (b[p + 2] >> 6) & 3, rateIndex: (b[p + 2] >> 2) & 0xf, channels: ((b[p + 2] & 1) << 2) | (b[p + 3] >> 6) };
        if (!AAC_RATES[this.aac.rateIndex]) throw new UnsupportedStream('this audio format');
      }
      if (this.aacPts === null) { p += len; continue; } // no clock yet
      const frame = b.slice(p + hdr, p + len);
      this.audio.push({ offset: this.size, size: frame.length, pts: this.aacPts });
      this.write(frame);
      this.aacPts += (1024 * HZ) / AAC_RATES[this.aac.rateIndex];
      p += len;
    }
    this.aacLeft = b.slice(p);
  }

  write(bytes) {
    this.pending.push(bytes);
    this.size += bytes.length;
  }

  /** A frame that was split over two packets: add the rest onto it (it must be the last thing written). */
  append(bytes, sample) {
    if (sample.offset + sample.size !== this.size) return;
    sample.size += bytes.length;
    this.write(bytes);
  }

  flushPending() {
    if (!this.pending.length) return;
    this.parts.push(new Blob(this.pending));
    this.pending = [];
  }

  finish() {
    for (const [pid, st] of this.pes) this.endPes(pid, st);
    this.pes.clear();
    this.flushPending();

    if (this.videoPid < 0 && !this.audio.length) throw new UnsupportedStream('this stream (no video found)');
    if (this.videoPid >= 0 && (!this.video.length || !this.sps || !this.pps)) throw new Error('No playable video in the stream');

    const tracks = [];
    const starts = [];
    if (this.video.length) {
      const vs = this.video;
      const durs = vs.map((s, i) => (i + 1 < vs.length ? vs[i + 1].dts - s.dts : 0));
      const typical = median(durs.slice(0, -1).filter((d) => d > 0)) || 3000;
      durs[durs.length - 1] = typical;
      for (let i = 0; i < durs.length; i++) if (durs[i] <= 0) durs[i] = 1; // never zero or backwards
      const firstPts = Math.min(...vs.slice(0, 64).map((s) => s.pts));
      starts.push(firstPts);
      const { width, height } = spsSize(this.sps);
      tracks.push({
        kind: 'video', timescale: HZ, width, height,
        entry: visualEntry('avc1', width, height, box('avcC', avcC(this.sps, this.pps))),
        samples: vs.map((s, i) => ({ offset: s.offset, size: s.size, dur: durs[i], cts: Math.round(s.pts - s.dts), key: s.key })),
        firstPts,
        mediaTime: Math.max(0, Math.round(firstPts - vs[0].dts)),
      });
    }
    if (this.audio.length && this.aac) {
      const rate = AAC_RATES[this.aac.rateIndex];
      const as = this.audio;
      starts.push(as[0].pts);
      tracks.push({
        kind: 'audio', timescale: rate,
        entry: audioEntry('mp4a', this.aac.channels || 2, rate, esds(this.aac)),
        samples: as.map((s, i) => {
          // Normally 1024 per frame; a real gap in the stream stretches the frame before it.
          const gap = i + 1 < as.length ? Math.round(((as[i + 1].pts - s.pts) / HZ) * rate) : 1024;
          return { offset: s.offset, size: s.size, dur: gap > 1024 + 512 ? gap : 1024 };
        }),
        firstPts: as[0].pts,
        mediaTime: 0,
      });
    }
    const t0 = Math.min(...starts);
    for (const tr of tracks) tr.startMs = ((tr.firstPts - t0) / HZ) * 1000;
    return buildMp4({ tracks, data: this.parts, dataSize: this.size });
  }
}

function readTs(d, i) {
  return (
    ((d[i] >> 1) & 7) * 2 ** 30 +
    ((d[i + 1] << 22) | ((d[i + 2] >> 1) << 15) | (d[i + 3] << 7) | (d[i + 4] >> 1))
  );
}

/** Splits H.264 Annex B data (00 00 01 start codes) into NAL units. */
function splitNals(d) {
  const out = [];
  let start = -1;
  let i = 0;
  const n = d.length;
  while (i + 2 < n) {
    if (d[i] === 0 && d[i + 1] === 0 && d[i + 2] === 1) {
      if (start >= 0) {
        let end = i;
        if (end > start && d[end - 1] === 0) end--; // 4-byte start code
        if (end > start) out.push(d.subarray(start, end));
      }
      i += 3;
      start = i;
    } else i++;
  }
  if (start >= 0 && start < n) {
    let end = n;
    while (end > start && d[end - 1] === 0) end--; // trailing zero padding
    if (end > start) out.push(d.subarray(start, end));
  }
  return out;
}

function median(a) {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[s.length >> 1];
}

function avcC(sps, pps) {
  return cat([u8(1), u8(sps[1]), u8(sps[2]), u8(sps[3]), u8(0xff), u8(0xe1), u16(sps.length), sps, u8(1), u16(pps.length), pps]);
}

function esds({ profile, rateIndex, channels }) {
  const objectType = profile + 1;
  const asc = [(objectType << 3) | (rateIndex >> 1), ((rateIndex & 1) << 7) | ((channels || 2) << 3)];
  const dsi = [0x05, asc.length, ...asc];
  const dcd = [0x04, 13 + dsi.length, 0x40, 0x15, 0, 0, 0, ...u32(0), ...u32(0), ...dsi];
  const sl = [0x06, 1, 0x02];
  const es = [0x03, 3 + dcd.length + sl.length, 0, 1, 0, ...dcd, ...sl];
  return full('esds', 0, 0, new Uint8Array(es));
}

/** Reads the picture size out of an H.264 SPS. */
export function spsSize(nal) {
  const rbsp = [];
  for (let i = 1; i < nal.length; i++) {
    if (i >= 3 && nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0) continue; // emulation prevention byte
    rbsp.push(nal[i]);
  }
  let bit = 0;
  const u = (n) => {
    let v = 0;
    for (let k = 0; k < n; k++) {
      v = v * 2 + ((rbsp[bit >> 3] >> (7 - (bit & 7))) & 1);
      bit++;
    }
    return v;
  };
  const ue = () => {
    let zerosN = 0;
    while (u(1) === 0 && zerosN < 32) zerosN++;
    return 2 ** zerosN - 1 + u(zerosN);
  };
  const se = () => { const k = ue(); return k & 1 ? (k + 1) / 2 : -k / 2; };

  const profile = u(8);
  u(16); // constraint flags + level
  ue(); // sps id
  let chroma = 1;
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
    chroma = ue();
    if (chroma === 3) u(1);
    ue(); ue(); u(1);
    if (u(1)) {
      for (let i = 0; i < (chroma !== 3 ? 8 : 12); i++) {
        if (!u(1)) continue;
        let last = 8;
        let next = 8;
        for (let j = 0; j < (i < 6 ? 16 : 64); j++) {
          if (next !== 0) next = (last + se() + 256) % 256;
          last = next === 0 ? last : next;
        }
      }
    }
  }
  ue(); // log2_max_frame_num
  const pocType = ue();
  if (pocType === 0) ue();
  else if (pocType === 1) {
    u(1); se(); se();
    const n = ue();
    for (let i = 0; i < n; i++) se();
  }
  ue(); u(1);
  const wMbs = ue() + 1;
  const hMap = ue() + 1;
  const frameMbsOnly = u(1);
  if (!frameMbsOnly) u(1);
  u(1);
  let cl = 0; let cr = 0; let ct = 0; let cb = 0;
  if (u(1)) { cl = ue(); cr = ue(); ct = ue(); cb = ue(); }
  const cropX = chroma === 0 || chroma === 3 ? 1 : 2;
  const cropY = (chroma === 1 ? 2 : 1) * (2 - frameMbsOnly);
  return {
    width: wMbs * 16 - (cl + cr) * cropX,
    height: (2 - frameMbsOnly) * hMap * 16 - (ct + cb) * cropY,
  };
}

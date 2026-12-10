// HLS stream downloader core: fetches a playlist's parts and joins them into one Blob.
// No extension APIs in here, so it can be tested on its own.

import { parseM3U8 } from './hls.js';

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
  });

function httpError(res) {
  const e = new Error(`HTTP ${res.status}`);
  e.status = res.status;
  return e;
}

const retryable = (e) => !e.status || e.status >= 500 || e.status === 429 || e.status === 408;

/** Run fn with retries and backoff (network errors and 5xx/429 only). */
async function withRetry(fn, signal, tries = 4) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (signal?.aborted || attempt >= tries - 1 || !retryable(e)) throw e;
      await sleep(700 * 2 ** attempt, signal);
    }
  }
}

/** Load a playlist URL and return a media playlist (picks the best quality if given a master). */
export async function loadPlaylist(url, signal, depth = 0) {
  const { text, finalUrl } = await withRetry(async () => {
    const res = await fetch(url, { signal, credentials: 'include' });
    if (!res.ok) throw httpError(res);
    return { text: await res.text(), finalUrl: res.url || url };
  }, signal);
  const pl = parseM3U8(text, finalUrl);
  if (pl.type === 'master') {
    if (pl.encrypted) throw new Error('This stream is encrypted (DRM), so it can\'t be saved.');
    if (!pl.variants.length || depth > 2) throw new Error('The playlist has no playable streams.');
    return loadPlaylist(pl.variants[0].url, signal, depth + 1);
  }
  if (pl.encrypted) throw new Error(`This stream is encrypted (${pl.keyMethod}), so it can't be saved.`);
  if (!pl.segments.length) throw new Error('The playlist has no video segments.');
  return pl;
}

async function fetchPart(part, signal) {
  return withRetry(async () => {
    const headers = {};
    const br = part.byteRange;
    if (br) headers.Range = `bytes=${br.offset}-${br.offset + br.length - 1}`;
    const res = await fetch(part.url, { headers, signal, credentials: 'include' });
    if (!res.ok) throw httpError(res);
    let buf = await res.arrayBuffer();
    // Server ignored the Range header and sent the whole file: cut our piece out.
    if (br && res.status === 200 && buf.byteLength > br.length) buf = buf.slice(br.offset, br.offset + br.length);
    return buf;
  }, signal);
}

/** Work out the container from the first bytes. */
export function sniff(bytes) {
  const b = bytes;
  if (b[0] === 0x47 && (b.length <= 188 || b[188] === 0x47)) return 'ts';
  const box = String.fromCharCode(b[4], b[5], b[6], b[7]);
  if (['ftyp', 'styp', 'moof', 'sidx', 'moov'].includes(box)) return 'mp4';
  if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return 'aac'; // ID3-tagged packed audio
  if (b[0] === 0xff && (b[1] & 0xf0) === 0xf0) return 'aac'; // ADTS
  return 'ts';
}

const MIME = { ts: 'video/mp2t', mp4: 'video/mp4', aac: 'audio/aac' };

/**
 * Download every part of a media playlist in order.
 * onProgress({ done, total, bytes }) is called after each part.
 * Resolves to { blob, ext, bytes }.
 */
export async function downloadMedia(pl, { signal, concurrency = 6, onProgress } = {}) {
  const parts = [];
  if (pl.init) parts.push(pl.init);
  parts.push(...pl.segments);

  const inner = new AbortController();
  const onAbort = () => inner.abort(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });

  const blobs = new Array(parts.length);
  let next = 0;
  let done = 0;
  let bytes = 0;
  let head = null;

  const worker = async () => {
    while (next < parts.length && !inner.signal.aborted) {
      const i = next++;
      const buf = await fetchPart(parts[i], inner.signal);
      if (i === 0) head = new Uint8Array(buf.slice(0, 256));
      blobs[i] = new Blob([buf]);
      done++;
      bytes += buf.byteLength;
      onProgress?.({ done, total: parts.length, bytes });
    }
  };

  try {
    await Promise.all(
      Array.from({ length: Math.min(concurrency, parts.length) }, () =>
        worker().catch((e) => { inner.abort(e); throw e; })
      )
    );
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  if (signal?.aborted) throw signal.reason;

  const ext = sniff(head || new Uint8Array(0));
  return { blob: new Blob(blobs, { type: MIME[ext] }), ext, bytes };
}

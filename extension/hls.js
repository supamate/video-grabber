// Shared helpers: HLS playlist parsing, media classification, naming.

export const VIDEO_EXTS = ['mp4', 'webm', 'mov', 'mkv', 'm4v', 'flv', 'avi', 'ogv', '3gp', 'wmv'];
const SEGMENT_EXTS = ['ts', 'm4s', 'aac', 'm4a', 'mp3', 'vtt', 'webvtt', 'key'];

const CT_EXT = {
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
  'video/x-matroska': 'mkv', 'video/x-m4v': 'm4v', 'video/x-flv': 'flv',
  'video/x-msvideo': 'avi', 'video/ogg': 'ogv', 'video/3gpp': '3gp',
  'video/x-ms-wmv': 'wmv',
};

const HLS_TYPES = ['application/vnd.apple.mpegurl', 'application/x-mpegurl', 'audio/mpegurl', 'audio/x-mpegurl'];

export const extForType = (ct) => CT_EXT[ct] || '';

/** Pull the human-readable reason out of a server's error body (XML or JSON). */
export function errorDetail(text) {
  const m = text.match(/<Message>([\s\S]*?)<\/Message>/i) || text.match(/"message"\s*:\s*"([^"]{1,300})"/i);
  return m ? m[1].trim().slice(0, 200) : '';
}

const isPageType = (ct) => /^(text\/|application\/(xml|json|xhtml\+xml|problem\+json))/.test(ct);

/**
 * Check a direct video link without downloading it (asks for just the first byte).
 * Resolves to { size, contentType } when it really serves a video, or { error, status } when not.
 */
export async function probeLink(url) {
  let res;
  try {
    res = await fetch(url, { headers: { Range: 'bytes=0-0' }, credentials: 'include' });
  } catch {
    return { error: 'Couldn\'t reach the server.' };
  }
  const ct = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!res.ok) {
    let text = '';
    try { text = (await res.text()).slice(0, 8000); } catch { /* ignore */ }
    const detail = errorDetail(text);
    return { status: res.status, error: `The server refused it (HTTP ${res.status})${detail ? `: ${detail}` : '.'}` };
  }
  res.body?.cancel().catch(() => {});
  if (isPageType(ct)) {
    return {
      status: res.status,
      error: 'The link gives back a web page, not a video. It may have expired or need you to be logged in.',
    };
  }
  const m = (res.headers.get('content-range') || '').match(/\/(\d+)\s*$/);
  const size = m ? parseInt(m[1], 10) : res.status === 200 ? parseInt(res.headers.get('content-length') || '0', 10) || 0 : 0;
  return { size, contentType: ct, finalUrl: res.url || url };
}

export function urlExt(url) {
  try {
    const path = new URL(url).pathname;
    const m = path.match(/\.([a-z0-9]{2,6})$/i);
    return m ? m[1].toLowerCase() : '';
  } catch {
    return '';
  }
}

export function urlFileName(url) {
  try {
    const path = new URL(url).pathname;
    const last = decodeURIComponent(path.split('/').filter(Boolean).pop() || '');
    return last || new URL(url).hostname;
  } catch {
    return url.slice(0, 60);
  }
}

/**
 * Decide what a URL (plus optional content-type) is.
 * Returns { kind: 'file'|'hls'|'dash', ext } or null when it's not something we list.
 */
export function classify(url, contentType = '') {
  if (!/^https?:/i.test(url)) return null;
  const ct = contentType.split(';')[0].trim().toLowerCase();
  const ext = urlExt(url);

  // Byte-range chunk URLs (split streams) – downloading one gives a useless fragment.
  if (/[?&](range|bytestart|byterange)=/i.test(url) || /\/videoplayback\b/.test(url)) return null;

  if (HLS_TYPES.includes(ct) || ext === 'm3u8') return { kind: 'hls', ext: 'm3u8' };
  if (ct === 'application/dash+xml' || ext === 'mpd') return { kind: 'dash', ext: 'mpd' };
  if (ct === 'video/mp2t' || ct === 'video/iso.segment' || SEGMENT_EXTS.includes(ext)) return null;
  if (ct.startsWith('video/')) return { kind: 'file', ext: CT_EXT[ct] || (VIDEO_EXTS.includes(ext) ? ext : 'mp4') };
  if (VIDEO_EXTS.includes(ext)) return { kind: 'file', ext };
  return null;
}

// ---------- HLS ----------

export function parseAttrs(str) {
  const out = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(str))) {
    let v = m[2];
    if (v.startsWith('"')) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

function parseByteRange(str, prevEnd) {
  const [len, off] = str.split('@');
  const length = parseInt(len, 10);
  const offset = off !== undefined ? parseInt(off, 10) : prevEnd;
  return { length, offset };
}

function abs(uri, base) {
  try {
    return new URL(uri, base).href;
  } catch {
    return uri;
  }
}

/** Parse an M3U8 playlist. Returns a master or media description. */
export function parseM3U8(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length || !lines[0].startsWith('#EXTM3U')) throw new Error('Not an HLS playlist');
  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) return parseMaster(lines, baseUrl);
  return parseMedia(lines, baseUrl);
}

function parseMaster(lines, baseUrl) {
  const variants = [];
  const audio = [];
  let encrypted = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const a = parseAttrs(line.slice(18));
      let uri = null;
      for (let j = i + 1; j < lines.length; j++) {
        if (!lines[j].startsWith('#')) { uri = lines[j]; i = j; break; }
      }
      if (!uri) continue;
      const [w, h] = (a.RESOLUTION || '').split('x').map((n) => parseInt(n, 10));
      variants.push({
        url: abs(uri, baseUrl),
        bandwidth: parseInt(a['AVERAGE-BANDWIDTH'] || a.BANDWIDTH || '0', 10),
        width: w || 0,
        height: h || 0,
        codecs: a.CODECS || '',
        audioGroup: a.AUDIO || null,
      });
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const a = parseAttrs(line.slice(13));
      if (a.TYPE === 'AUDIO' && a.URI) {
        audio.push({
          url: abs(a.URI, baseUrl),
          group: a['GROUP-ID'] || '',
          name: a.NAME || a.LANGUAGE || 'audio',
          isDefault: a.DEFAULT === 'YES',
        });
      }
    } else if (line.startsWith('#EXT-X-SESSION-KEY:')) {
      const a = parseAttrs(line.slice(19));
      if (a.METHOD && a.METHOD !== 'NONE') encrypted = true;
    }
  }
  // Dedupe by URL, best first.
  const seen = new Set();
  const unique = variants.filter((v) => (seen.has(v.url) ? false : seen.add(v.url)));
  unique.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
  return { type: 'master', variants: unique, audio, encrypted };
}

function parseMedia(lines, baseUrl) {
  const segments = [];
  let init = null;
  let encrypted = false;
  let keyMethod = null;
  let ended = false;
  let pendingDuration = 0;
  let pendingRange = null;
  let lastRangeEnd = 0;
  for (const line of lines) {
    if (line.startsWith('#EXTINF:')) {
      pendingDuration = parseFloat(line.slice(8)) || 0;
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingRange = parseByteRange(line.slice(17), lastRangeEnd);
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const a = parseAttrs(line.slice(11));
      if (a.URI && !init) {
        init = { url: abs(a.URI, baseUrl), byteRange: a.BYTERANGE ? parseByteRange(a.BYTERANGE, 0) : null };
      }
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const a = parseAttrs(line.slice(11));
      if (a.METHOD && a.METHOD !== 'NONE') { encrypted = true; keyMethod = a.METHOD; }
    } else if (line.startsWith('#EXT-X-ENDLIST')) {
      ended = true;
    } else if (!line.startsWith('#')) {
      const seg = { url: abs(line, baseUrl), duration: pendingDuration, byteRange: pendingRange };
      if (pendingRange) lastRangeEnd = pendingRange.offset + pendingRange.length;
      segments.push(seg);
      pendingDuration = 0;
      pendingRange = null;
    }
  }
  const duration = segments.reduce((s, x) => s + x.duration, 0);
  return { type: 'media', segments, init, encrypted, keyMethod, live: !ended, duration };
}

/** Hide playlists that are just pieces of a master we already list. */
export function visibleItems(items) {
  const referenced = new Set();
  for (const it of items) {
    if (it.kind === 'hls' && it.hls?.type === 'master') {
      it.hls.variants.forEach((v) => referenced.add(v.url));
      it.hls.audio.forEach((a) => referenced.add(a.url));
    }
  }
  return items.filter((it) => !(it.kind === 'hls' && referenced.has(it.url)));
}

// ---------- formatting ----------

export function formatBytes(n) {
  if (!n || n < 0) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i >= 2 ? 1 : 0)} ${u[i]}`;
}

export function formatDuration(sec) {
  if (!sec || !isFinite(sec)) return '';
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

export function safeName(name, fallback = 'video') {
  let s = String(name || '')
    .replace(/[\u0000-\u001f<>:"/\\|?*\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '');
  if (s.length > 120) s = s.slice(0, 120).trim();
  if (!s || RESERVED.test(s)) s = fallback;
  return s;
}

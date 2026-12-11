// Video Grabber – background service worker.
// Watches network traffic per tab and remembers anything that looks like a video.

import { classify, parseM3U8, visibleItems, probeLink, extForType } from './hls.js';
import { TsToMp4, spsSize } from './ts2mp4.js';

const seen = new Set(); // `${tabId}|${url}` – cheap dedupe before touching storage
let chain = Promise.resolve();
const locked = (fn) => (chain = chain.then(fn).catch((e) => console.warn('[grabber]', e)));
const key = (tabId) => `tab_${tabId}`;

async function getItems(tabId) {
  const k = key(tabId);
  return (await chrome.storage.session.get(k))[k] || [];
}

async function setItems(tabId, items) {
  await chrome.storage.session.set({ [key(tabId)]: items });
  const n = visibleItems(items).length;
  chrome.action.setBadgeText({ tabId, text: n ? (n > 9 ? '9+' : String(n)) : '' }).catch(() => {});
}

function header(headers, name) {
  const h = headers?.find((x) => x.name.toLowerCase() === name);
  return h ? h.value : '';
}

function totalSize(details) {
  const cr = header(details.responseHeaders, 'content-range');
  const m = cr.match(/\/(\d+)\s*$/);
  if (m) return parseInt(m[1], 10);
  if (details.statusCode === 200) {
    const cl = parseInt(header(details.responseHeaders, 'content-length'), 10);
    if (cl > 0) return cl;
  }
  return 0;
}

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0 || details.statusCode >= 400) return;
    const ct = header(details.responseHeaders, 'content-type');
    const c = classify(details.url, ct);
    if (!c) return;
    const id = `${details.tabId}|${details.url}`;
    if (seen.has(id)) return;
    seen.add(id);

    const size = totalSize(details);
    if (c.kind === 'file' && size && size < 30 * 1024) return; // tiny: not a real video

    const item = {
      url: details.url,
      kind: c.kind,
      ext: c.ext,
      size,
      contentType: ct.split(';')[0].trim(),
      source: 'network',
      time: Date.now(),
    };
    const tabId = details.tabId;
    locked(async () => {
      const items = await getItems(tabId);
      if (items.some((x) => x.url === item.url)) return;
      items.push(item);
      await setItems(tabId, items);
    });
    if (c.kind === 'hls') inspectHls(tabId, details.url);
  },
  { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other', 'object'] },
  ['responseHeaders']
);

// Read HLS playlists so the popup can show qualities and hide sub-playlists.
async function inspectHls(tabId, url) {
  const page = (await chrome.tabs.get(tabId).catch(() => null))?.url;
  const patch = await readHlsInfo(url, page);
  locked(async () => {
    const items = await getItems(tabId);
    const it = items.find((x) => x.url === url);
    if (!it) return;
    Object.assign(it, patch);
    await setItems(tabId, items);
  });
}

function clearTab(tabId) {
  for (const id of seen) if (id.startsWith(`${tabId}|`)) seen.delete(id);
  locked(() => chrome.storage.session.remove(key(tabId)));
  chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
}

chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId === 0) clearTab(d.tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => clearTab(tabId));

chrome.action.setBadgeBackgroundColor({ color: '#fa1e4e' });
chrome.action.setBadgeTextColor?.({ color: '#ffffff' });

// ---------- direct downloads ----------
// Some hosts refuse downloads without the page as Referer, so we add it for a moment
// using a short-lived session rule. Rule ids in this range belong to the worker.
const RULE_MIN = 1_500_000_000;
const RULE_MAX = 1_600_000_000;

async function cleanupRules(keep = []) {
  const rules = await chrome.declarativeNetRequest.getSessionRules();
  const ids = rules.map((r) => r.id).filter((id) => id >= RULE_MIN && id < RULE_MAX && !keep.includes(id));
  if (ids.length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ids });
}
cleanupRules().catch(() => {});

async function addRefererRule(url, referer) {
  const id = RULE_MIN + Math.floor(Math.random() * (RULE_MAX - RULE_MIN));
  await chrome.declarativeNetRequest.updateSessionRules({
    addRules: [
      {
        id,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          requestHeaders: [{ header: 'referer', operation: 'set', value: referer }],
        },
        condition: {
          requestDomains: [new URL(url).hostname],
          tabIds: [chrome.tabs.TAB_ID_NONE],
          resourceTypes: ['other', 'media', 'xmlhttprequest'],
        },
      },
    ],
  });
  return id;
}

async function withReferer(url, referer) {
  let ruleId = null;
  if (referer && /^https?:/i.test(referer)) {
    try {
      ruleId = await addRefererRule(url, referer);
    } catch (e) {
      console.warn('[grabber] referer rule failed', e);
    }
  }
  return () =>
    ruleId && chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {});
}

async function probe({ url, referer }) {
  const dropRule = await withReferer(url, referer);
  try {
    return await probeLink(url);
  } finally {
    dropRule();
  }
}

async function downloadFile({ url, filename, referer, saveAs }) {
  const dropRule = await withReferer(url, referer);
  try {
    // Check first, so an error page never gets saved as the "video".
    const check = await probeLink(url);
    if (check.error) {
      dropRule();
      return { error: check.error };
    }
    // Trust the server's type over the URL's (e.g. a .mp4 link that is really WebM).
    const ext = extForType(check.contentType);
    if (ext && !filename.toLowerCase().endsWith(`.${ext}`)) filename = `${filename.replace(/\.[a-z0-9]{2,4}$/i, '')}.${ext}`;
    const id = await chrome.downloads.download({ url, filename, saveAs: !!saveAs, conflictAction: 'uniquify' });
    setTimeout(dropRule, 15_000);
    return { ok: true, id, size: check.size };
  } catch (e) {
    dropRule();
    return { error: String(e.message || e) };
  }
}

// ---------- stream details (qualities, resolution) ----------

/** Runs fn while requests to these URLs' hosts carry the page as Referer/Origin, like the page's own player sends. */
async function asPage(urls, page, fn) {
  let id = null;
  if (page && /^https?:/i.test(page)) {
    const domains = [...new Set(urls.map((u) => { try { return new URL(u).hostname; } catch { return ''; } }).filter(Boolean))];
    const condition = { requestDomains: domains, tabIds: [chrome.tabs.TAB_ID_NONE], resourceTypes: ['xmlhttprequest', 'other', 'media'] };
    const referer = { header: 'referer', operation: 'set', value: page };
    const origin = { header: 'origin', operation: 'set', value: new URL(page).origin };
    id = RULE_MIN + Math.floor(Math.random() * (RULE_MAX - RULE_MIN));
    const add = (headers) => chrome.declarativeNetRequest.updateSessionRules({
      addRules: [{ id, priority: 1, condition, action: { type: 'modifyHeaders', requestHeaders: headers } }],
    });
    try { await add([referer, origin]); } catch { try { await add([referer]); } catch { id = null; } }
  }
  try {
    return await fn();
  } finally {
    if (id) chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id] }).catch(() => {});
  }
}

/** Fetches a URL; if the host refuses a plain request, tries again as the page. */
async function fetchLikePage(url, page, init = {}) {
  const res = await fetch(url, { credentials: 'include', ...init }).catch(() => null);
  if (res?.ok || !page) return { res, viaPage: false };
  return { res: await asPage([url], page, () => fetch(url, { credentials: 'include', ...init })), viaPage: true };
}

/** Up to `max` bytes from the start of a response (servers that ignore Range still get cut off). */
async function firstBytes(res, max) {
  const reader = res.body.getReader();
  const chunks = [];
  let n = 0;
  while (n < max) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
    n += value.length;
  }
  reader.cancel().catch(() => {});
  const out = new Uint8Array(Math.min(n, max));
  let p = 0;
  for (const c of chunks) { const part = c.subarray(0, out.length - p); out.set(part, p); p += part.length; if (p >= out.length) break; }
  return out;
}

/** The picture size of a single-quality stream, read from the start of its first piece. */
async function streamSize(hls, page) {
  if (hls.encrypted) return null;
  const read = async (url, range, max) => {
    const from = range?.offset || 0;
    const len = range ? Math.min(range.length, max) : max;
    const headers = { Range: `bytes=${from}-${from + len - 1}` };
    const get = () => fetch(url, { credentials: 'include', headers });
    const res = page ? await asPage([url], page, get) : await get();
    if (!res.ok) return null;
    return firstBytes(res, len);
  };
  try {
    if (hls.init) {
      // fMP4: the size is in the init segment's sample entry (avc1/hvc1/av01…).
      const b = await read(hls.init.url, hls.init.byteRange, 64 * 1024);
      if (!b) return null;
      for (let i = 4; i + 32 < b.length; i++) {
        const t = String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
        // A real sample entry: 6 zero bytes, then data-reference index 1 (rules out the same letters in a brand list).
        const entry = b[i + 4] === 0 && b[i + 5] === 0 && b[i + 6] === 0 && b[i + 7] === 0 && b[i + 8] === 0 && b[i + 9] === 0 && b[i + 10] === 0 && b[i + 11] === 1;
        if (entry && /^(avc1|avc3|hvc1|hev1|av01|vp09)$/.test(t)) {
          const width = (b[i + 28] << 8) | b[i + 29];
          const height = (b[i + 30] << 8) | b[i + 31];
          if (width && height) return { width, height };
        }
      }
      return null;
    }
    const seg = hls.segments[0];
    if (!seg) return null;
    const b = await read(seg.url, seg.byteRange, 512 * 1024);
    if (!b) return null;
    const ts = new TsToMp4();
    ts.feed(b);
    return ts.sps ? spsSize(ts.sps) : null;
  } catch {
    return null; // HEVC etc.: just no size shown
  }
}

const withTimeout = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r(null), ms))]);

/** What the popup shows for an HLS link: qualities for a master playlist; length and size for a single one. */
async function readHlsInfo(url, page) {
  try {
    const { res, viaPage } = await fetchLikePage(url, page);
    if (!res) throw new Error('network error');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const hls = parseM3U8(await res.text(), res.url);
    if (hls.type === 'master') {
      return { hls: { type: 'master', variants: hls.variants, audio: hls.audio, encrypted: hls.encrypted } };
    }
    const size = await withTimeout(streamSize(hls, viaPage ? page : null), 10_000);
    return {
      hls: {
        type: 'media', encrypted: hls.encrypted, live: hls.live, duration: hls.duration,
        segments: hls.segments.length, width: size?.width || 0, height: size?.height || 0,
      },
    };
  } catch (e) {
    return { hlsError: String(e.message || e) };
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'hlsInfo') {
    readHlsInfo(msg.url, msg.page).then(sendResponse);
    return true;
  }
  if (msg?.type === 'download') {
    downloadFile(msg).then(sendResponse);
    return true;
  }
  if (msg?.type === 'probe') {
    probe(msg).then(sendResponse);
    return true;
  }
  if (msg?.type === 'clear') {
    clearTab(msg.tabId);
    sendResponse({ ok: true });
  }
  return false;
});

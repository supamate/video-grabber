// Video Grabber – background service worker.
// Watches network traffic per tab and remembers anything that looks like a video.

import { classify, parseM3U8, visibleItems, probeLink, extForType } from './hls.js';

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
  let patch;
  try {
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const hls = parseM3U8(await res.text(), res.url);
    patch =
      hls.type === 'master'
        ? { hls: { type: 'master', variants: hls.variants, audio: hls.audio, encrypted: hls.encrypted } }
        : {
            hls: {
              type: 'media',
              encrypted: hls.encrypted,
              live: hls.live,
              duration: hls.duration,
              segments: hls.segments.length,
            },
          };
  } catch (e) {
    patch = { hlsError: String(e.message || e) };
  }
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

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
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

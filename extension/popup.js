import {
  classify, parseM3U8, visibleItems, urlFileName, formatBytes, formatDuration, safeName, extForType,
} from './hls.js';
import { askHelper, cookieText, qualityText } from './ytdlp.js';

const $ = (id) => document.getElementById(id);
const listEl = $('list');
const cards = new Map(); // url -> card refs
const extra = new Map(); // url -> data the popup looked up itself (size, hls info)
const pending = new Set();

let tab = null;
let networkItems = [];
let domItems = [];
let blobCount = 0;
let scanError = '';
let saveAs = false;
let yt = null; // yt-dlp's answer for this page: { state: 'checking' } or { state: 'ready', info, cookies }

// Runs inside every frame of the page. Must be self-contained.
function scanPage() {
  const out = [];
  const add = (url, meta) => {
    if (!url) return;
    try { out.push({ url: new URL(url, location.href).href, ...meta }); } catch { /* bad url */ }
  };
  const videos = [];
  const walk = (root) => {
    root.querySelectorAll('video').forEach((v) => videos.push(v));
    root.querySelectorAll('*').forEach((el) => { if (el.shadowRoot) walk(el.shadowRoot); });
  };
  walk(document);
  for (const v of videos) {
    const poster = v.poster || '';
    // Length/resolution belong only to the source that is actually playing.
    if (v.currentSrc) {
      add(v.currentSrc, {
        fromVideo: true,
        playing: true,
        poster,
        width: v.videoWidth || 0,
        height: v.videoHeight || 0,
        duration: Number.isFinite(v.duration) ? v.duration : 0,
      });
    }
    const others = new Set([v.getAttribute('src') && v.src, ...[...v.querySelectorAll('source')].map((s) => s.src)]);
    others.forEach((s) => s && s !== v.currentSrc && add(s, { fromVideo: true, poster }));
  }
  const vidLink = /\.(mp4|webm|mov|mkv|m4v|m3u8|mpd|flv|avi|ogv|3gp|wmv)(\?|#|$)/i;
  document.querySelectorAll('a[href]').forEach((a) => { if (vidLink.test(a.href)) add(a.href, {}); });

  // The page's own description of its video (what sites give Discord/Twitter for embeds).
  // Often the original full-quality file, even when the player streams a smaller version.
  const metaVal = (sel) => document.querySelector(sel)?.content || '';
  const isoSecs = (s) => {
    const m = /^P(?:T)?(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?$/i.exec(String(s || ''));
    return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : 0;
  };
  const pagePoster = metaVal('meta[property="og:image"]');
  const ogType = metaVal('meta[property="og:video:type"]').toLowerCase();
  const streamType = metaVal('meta[name="twitter:player:stream:content_type"]').toLowerCase();
  const ld = [];
  const walkLd = (o) => {
    if (Array.isArray(o)) { o.forEach(walkLd); return; }
    if (!o || typeof o !== 'object') return;
    if (typeof o.contentUrl === 'string' && /video/i.test(String(o['@type'] || 'video'))) ld.push(o);
    Object.values(o).forEach((v) => { if (v && typeof v === 'object') walkLd(v); });
  };
  document.querySelectorAll('script[type="application/ld+json"]').forEach((s) => {
    try { walkLd(JSON.parse(s.textContent)); } catch { /* bad JSON */ }
  });
  const pageDur = ld.map((o) => isoSecs(o.duration)).find((d) => d > 0) || 0;
  const addMeta = (url, type, extraMeta = {}) => {
    if (!url || !/^https?:/i.test(url)) return;
    const known = vidLink.test(url);
    if (!known && type && !type.startsWith('video/')) return; // e.g. an embeddable player page
    // Only shown once a check confirms it really serves a video (some point at login pages).
    add(url, { fromMeta: true, metaType: type, verify: true, poster: pagePoster, duration: pageDur, ...extraMeta });
  };
  document
    .querySelectorAll('meta[property="og:video"], meta[property="og:video:url"], meta[property="og:video:secure_url"]')
    .forEach((m) => addMeta(m.content, ogType));
  document
    .querySelectorAll('meta[name="twitter:player:stream"], meta[property="twitter:player:stream"]')
    .forEach((m) => addMeta(m.content, streamType));
  for (const o of ld) {
    const thumb = [].concat(o.thumbnailUrl || [])[0];
    addMeta(o.contentUrl, String(o.encodingFormat || '').toLowerCase(), typeof thumb === 'string' && thumb ? { poster: thumb } : {});
  }
  return { items: out, videos: videos.length };
}

/** What the list shows: the page's own files first (usually the best quality), then everything else. */
function merged() {
  const shown = allItems().filter((it) => !it.verify || extra.get(it.url)?.ok);
  const rank = (it) => (it.fromMeta && it.kind === 'file' && !it.linkError ? 0 : 1);
  // Among the site's own files, the biggest is the highest quality version.
  const bySize = (a, b) => (rank(a) === 0 && rank(b) === 0 ? (b.size || 0) - (a.size || 0) : 0);
  return shown
    .map((it, i) => [it, i])
    .sort((a, b) => rank(a[0]) - rank(b[0]) || bySize(a[0], b[0]) || a[1] - b[1])
    .map(([it]) => it);
}

function allItems() {
  const map = new Map();
  for (const it of networkItems) map.set(it.url, { ...it });
  for (const it of domItems) {
    const prev = map.get(it.url);
    map.set(it.url, prev ? { ...it, ...prev, poster: it.poster, width: it.width, height: it.height, duration: it.duration } : { ...it });
  }
  for (const [url, data] of extra) {
    const it = map.get(url);
    if (!it) continue;
    if (data.size && !it.size) it.size = data.size;
    if (data.finalUrl) it.finalUrl = data.finalUrl;
    if (data.linkError) it.linkError = data.linkError;
    if (data.hls && !it.hls) it.hls = data.hls;
    if (data.hlsError && !it.hls && !it.hlsError) it.hlsError = data.hlsError;
  }
  return visibleItems([...map.values()]);
}

// ---------- rendering ----------

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function createCard(url) {
  const card = el('div', 'card');
  const thumb = el('div', 'thumb');
  const img = el('img');
  img.referrerPolicy = 'no-referrer';
  img.alt = '';
  img.hidden = true;
  img.addEventListener('error', () => { img.hidden = true; });
  img.addEventListener('load', () => { img.hidden = false; });
  const chip = el('span', 'chip');
  thumb.append(img, chip);

  const body = el('div', 'body');
  const name = el('div', 'name');
  const meta = el('div', 'meta');
  const note = el('div', 'note');
  note.hidden = true;
  const row = el('div', 'row');
  const select = el('select');
  select.hidden = true;
  select.title = 'Quality';
  const dl = el('button', 'dl', 'Download');
  const copy = el('button', 'copy', 'Copy link');
  copy.title = 'Copy the video link';
  row.append(select, dl, copy);
  body.append(name, meta, note, row);
  card.append(thumb, body);

  const c = { url, el: card, img, chip, name, meta, note, select, dl, copy, item: null };
  dl.addEventListener('click', () => onDownload(c));
  copy.addEventListener('click', async () => {
    await navigator.clipboard.writeText(c.item.url);
    flash(copy, 'Copied');
  });
  return c;
}

function flash(btn, text, ms = 1600) {
  const old = btn.dataset.label || btn.textContent;
  btn.dataset.label = old;
  btn.textContent = text;
  clearTimeout(btn._t);
  btn._t = setTimeout(() => { btn.textContent = old; btn.classList.remove('ok'); }, ms);
}

function setNote(c, text) {
  c.note.hidden = !text;
  c.note.textContent = text || '';
  c.note.classList.remove('good');
}

function qualityLabel(v, variants) {
  const mbps = v.bandwidth ? `${(v.bandwidth / 1e6).toFixed(1)} Mbps` : '';
  if (!v.height) return mbps || 'Default';
  // Only add the bitrate when two qualities share a resolution.
  const twin = variants.some((o) => o !== v && o.height === v.height);
  return twin && mbps ? `${v.height}p ${mbps}` : `${v.height}p`;
}

function updateCard(c, it) {
  c.item = it;
  const kind = it.kind;
  c.chip.className = `chip ${kind}`;
  c.chip.textContent = kind === 'file' ? (it.ext || 'mp4').toUpperCase() : kind.toUpperCase();
  if (it.poster && c.img.getAttribute('src') !== it.poster) c.img.src = it.poster;

  c.name.textContent = urlFileName(it.finalUrl || it.url);
  c.name.title = it.url;

  let host = '';
  try { host = new URL(it.url).hostname.replace(/^www\./, ''); } catch { /* ignore */ }
  const parts = [host];
  let note = '';
  let canDownload = true;

  if (kind === 'file') {
    parts.push(it.size ? formatBytes(it.size) : pending.has(it.url) && !extra.has(it.url) ? 'checking…' : '');
    if (it.width && it.height) parts.push(`${it.width}×${it.height}`);
    parts.push(formatDuration(it.duration));
    if (it.linkError) note = `Won't download: ${it.linkError}`;
    else if (it.best) note = 'Best quality: the site\'s own full file.';
  } else if (kind === 'hls') {
    const h = it.hls;
    if (h?.type === 'master') {
      const best = h.variants[0];
      if (best?.height) parts.push(`up to ${best.height}p`);
      parts.push(`${h.variants.length} ${h.variants.length === 1 ? 'quality' : 'qualities'}`);
      fillSelect(c.select, h.variants);
      if (h.encrypted) { note = 'Protected stream (DRM): can\'t be saved.'; canDownload = false; }
    } else if (h?.type === 'media') {
      parts.push('stream', formatDuration(h.duration));
      if (it.width && it.height) parts.push(`${it.width}×${it.height}`);
      if (h.encrypted) { note = 'Encrypted stream: can\'t be saved.'; canDownload = false; }
      else if (h.live) note = 'Live stream: only what\'s currently available gets saved.';
    } else if (it.hlsError) {
      parts.push('stream');
      note = 'Couldn\'t preview this stream. Download may still work.';
    } else {
      parts.push('stream · checking…');
    }
  } else if (kind === 'dash') {
    parts.push('DASH stream');
    note = 'DASH (split audio/video) isn\'t supported. Copy the link for a tool like yt-dlp.';
    canDownload = false;
  }

  c.meta.textContent = parts.filter(Boolean).join(' · ');
  if (!c.error) {
    setNote(c, note);
    c.note.classList.toggle('good', !!it.best && !it.linkError);
  }
  c.dl.disabled = !canDownload || c.busy;
  c.select.hidden = !(kind === 'hls' && it.hls?.type === 'master' && it.hls.variants.length > 1);
}

function fillSelect(select, variants) {
  const sig = variants.map((v) => v.url).join('|');
  if (select.dataset.sig === sig) return;
  const prev = select.value;
  select.replaceChildren(...variants.map((v, i) => {
    const o = el('option', '', qualityLabel(v, variants));
    o.value = String(i);
    return o;
  }));
  if (prev && variants[+prev]) select.value = prev;
  select.dataset.sig = sig;
}

function render() {
  const items = merged();
  const top = items[0];
  const ytReady = !!yt?.info;
  items.forEach((it) => { it.best = !ytReady && it === top && it.fromMeta && it.kind === 'file' && !it.linkError && it.size > 0; });
  const urls = new Set(items.map((i) => i.url));
  for (const [url, c] of cards) {
    if (!urls.has(url)) { c.el.remove(); cards.delete(url); }
  }
  // The yt-dlp card always stays first; the page's own finds follow it.
  items.forEach((it, idx) => {
    let c = cards.get(it.url);
    if (!c) { c = createCard(it.url); cards.set(it.url, c); }
    const at = listEl.children[idx + 1];
    if (at !== c.el) listEl.insertBefore(c.el, at || null);
    updateCard(c, it);
  });

  const total = items.length + (ytReady ? 1 : 0);
  $('empty').hidden = total > 0 || !!scanError || yt?.state === 'checking';
  $('count').textContent = total ? `${total} found` : '';

  const hint = $('hint');
  const hasStream = items.some((i) => i.kind !== 'file');
  if (scanError) {
    hint.textContent = 'This page can\'t be scanned (browser or store page).';
    hint.hidden = false;
  } else if (blobCount && !hasStream) {
    hint.textContent =
      'The player here hides its source. Play the video for a few seconds and reopen this. ' +
      'If nothing appears, the site probably uses DRM or a format this can\'t grab.';
    hint.hidden = false;
  } else {
    hint.hidden = true;
  }
}

// ---------- yt-dlp: the best version of the page's video ----------

const YT_CACHE_MS = 15 * 60 * 1000;

async function checkYtdlp() {
  if (!/^https?:/i.test(tab.url || '')) return;
  const key = `yt_${tab.url}`;
  const cached = (await chrome.storage.session.get(key))[key];
  if (cached && Date.now() - cached.at < YT_CACHE_MS) {
    yt = { state: 'ready', info: cached.info, cookies: cached.cookies };
    renderYt();
    return;
  }
  const { helper } = await chrome.storage.local.get('helper');
  if (helper !== 'missing') { yt = { state: 'checking' }; renderYt(); }

  let r = await askHelper({ cmd: 'info', url: tab.url });
  if (r.missing) {
    chrome.storage.local.set({ helper: 'missing' });
    yt = null;
    $('helperHint').hidden = false;
    renderYt();
    return;
  }
  chrome.storage.local.set({ helper: 'ok' });
  let cookies = false;
  if (!r.ok && r.login) {
    // The site wants you logged in: try again with this browser's cookies for the site.
    const text = await cookieText(tab.url);
    if (text) {
      const again = await askHelper({ cmd: 'info', url: tab.url, cookies: text });
      if (again.ok) { r = again; cookies = true; }
    }
  }
  const info = r.ok && !r.isLive ? r : null;
  chrome.storage.session.set({ [key]: { at: Date.now(), info, cookies } });
  yt = { state: 'ready', info, cookies };
  renderYt();
}

function renderYt() {
  const box = $('yt');
  if (!yt || (yt.state === 'ready' && !yt.info)) {
    box.hidden = true;
    box.replaceChildren();
    render();
    return;
  }
  box.hidden = false;
  if (yt.state === 'checking') {
    box.className = 'yt checking';
    box.replaceChildren(el('span', 'spinner'), el('span', '', 'Looking for the best version…'));
    render();
    return;
  }

  const info = yt.info;
  box.className = 'card yt';
  const thumb = el('div', 'thumb');
  if (info.thumbnail) {
    const img = el('img');
    img.referrerPolicy = 'no-referrer';
    img.alt = '';
    img.hidden = true;
    img.addEventListener('load', () => { img.hidden = false; });
    img.src = info.thumbnail;
    thumb.append(img);
  }
  thumb.append(el('span', 'chip best', 'BEST'));

  const body = el('div', 'body');
  const name = el('div', 'name', info.title || tab.title || 'Video');
  name.title = info.title || '';
  const parts = [info.site, qualityText(info), formatBytes(info.size), formatDuration(info.duration)];
  const meta = el('div', 'meta', parts.filter(Boolean).join(' · '));
  const note = el('div', 'note good', 'Best version of this video, video and sound in one MP4.');
  const row = el('div', 'row');
  const select = el('select');
  select.title = 'Quality';
  const heights = info.heights || [];
  select.append(new Option(`Best${qualityText(info) ? ` (${qualityText(info)})` : ''}`, ''));
  heights.slice(1).forEach((h) => select.append(new Option(`${h}p`, String(h))));
  select.hidden = heights.length < 2;
  const dl = el('button', 'dl', 'Download');
  dl.addEventListener('click', () => {
    const q = new URLSearchParams({
      mode: 'ytdlp', url: tab.url, title: info.title || tab.title || 'video',
      height: select.value, label: select.value ? `${select.value}p` : qualityText(info), site: info.site || '',
    });
    if (yt.cookies) q.set('cookies', '1');
    chrome.tabs.create({ url: `${chrome.runtime.getURL('downloader.html')}?${q}`, index: tab.index + 1 });
    window.close();
  });
  row.append(select, dl);
  body.append(name, meta, note, row);
  box.replaceChildren(thumb, body);
  render();
}

// ---------- lookups the popup does itself ----------

async function enrich() {
  for (const it of allItems()) {
    if (pending.has(it.url) || extra.has(it.url)) continue;
    if (it.kind === 'file' && (!it.size || it.verify)) {
      pending.add(it.url);
      chrome.runtime
        .sendMessage({ type: 'probe', url: it.url, referer: tab.url })
        .catch(() => ({}))
        .then((r) => {
          extra.set(it.url, r?.error || !r ? { linkError: r?.error || 'no answer' } : { ok: true, size: r.size || 0, finalUrl: r.finalUrl });
          render();
        });
    } else if (it.kind === 'hls' && !it.hls && !it.hlsError && it.source === 'dom') {
      pending.add(it.url);
      readHls(it.url).then((data) => { extra.set(it.url, data); render(); });
    }
  }
}

async function readHls(url) {
  try {
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const h = parseM3U8(await res.text(), res.url);
    return h.type === 'master'
      ? { hls: { type: 'master', variants: h.variants, audio: h.audio, encrypted: h.encrypted } }
      : { hls: { type: 'media', encrypted: h.encrypted, live: h.live, duration: h.duration, segments: h.segments.length } };
  } catch (e) {
    return { hlsError: String(e.message || e) };
  }
}

// ---------- actions ----------

async function onDownload(c) {
  const it = c.item;
  const base = safeName(tab.title, 'video');
  c.error = false;

  if (it.kind === 'file') {
    c.busy = true;
    c.dl.disabled = true;
    const res = it.height ? ` [${it.height}p]` : '';
    const resp = await chrome.runtime.sendMessage({
      type: 'download',
      url: it.url,
      filename: `${base}${res}.${it.ext || 'mp4'}`,
      referer: tab.url,
      saveAs,
    });
    c.busy = false;
    c.dl.disabled = false;
    if (resp?.ok) {
      c.dl.classList.add('ok');
      flash(c.dl, 'Started ✓');
    } else {
      c.error = true;
      setNote(c, `Download failed: ${resp?.error || 'unknown error'}`);
    }
    return;
  }

  if (it.kind === 'hls') {
    let video = it.url;
    let audio = '';
    let label = '';
    if (it.hls?.type === 'master' && it.hls.variants.length) {
      const v = it.hls.variants[+c.select.value || 0] || it.hls.variants[0];
      video = v.url;
      label = v.height ? `${v.height}p` : '';
      if (v.audioGroup) {
        const group = it.hls.audio.filter((a) => a.group === v.audioGroup);
        const a = group.find((x) => x.isDefault) || group[0];
        if (a) audio = a.url;
      }
    }
    const q = new URLSearchParams({ video, title: base, page: tab.url || '', label });
    if (audio) q.set('audio', audio);
    chrome.tabs.create({ url: `${chrome.runtime.getURL('downloader.html')}?${q}`, index: tab.index + 1 });
  }
}

async function scan() {
  const btn = $('rescan');
  btn.disabled = true;
  scanError = '';
  let results = [];
  try {
    results = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: scanPage });
  } catch (e) {
    scanError = String(e.message || e);
  }
  const found = new Map();
  blobCount = 0;
  for (const r of results) {
    for (const it of r?.result?.items || []) {
      if (/^(blob|mediasource):/i.test(it.url)) { blobCount++; continue; }
      const http = /^https?:/i.test(it.url);
      const c = classify(it.url)
        || (it.fromVideo && http ? { kind: 'file', ext: 'mp4' } : null)
        || (it.fromMeta && http ? { kind: 'file', ext: extForType(it.metaType) || 'mp4' } : null);
      if (!c) continue;
      found.set(it.url, { ...found.get(it.url), ...it, kind: c.kind, ext: c.ext, source: 'dom' });
    }
  }
  domItems = [...found.values()];
  $('recordBar').hidden = !results.some((r) => r?.result?.videos > 0);
  btn.disabled = false;
  render();
  enrich();
}

async function init() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  try { $('host').textContent = new URL(tab.url).hostname.replace(/^www\./, ''); } catch { /* ignore */ }

  saveAs = !!(await chrome.storage.local.get('saveAs')).saveAs;
  $('saveAs').checked = saveAs;
  $('saveAs').addEventListener('change', (e) => {
    saveAs = e.target.checked;
    chrome.storage.local.set({ saveAs });
  });

  const k = `tab_${tab.id}`;
  networkItems = (await chrome.storage.session.get(k))[k] || [];
  render();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && changes[k]) {
      networkItems = changes[k].newValue || [];
      render();
      enrich();
    }
  });

  $('rescan').addEventListener('click', scan);
  checkYtdlp();
  $('record').addEventListener('click', async () => {
    const q = new URLSearchParams({ tab: String(tab.id), title: tab.title || '' });
    await chrome.windows.create({
      url: `${chrome.runtime.getURL('recorder.html')}?${q}`,
      type: 'popup',
      width: 480,
      height: 660,
      focused: true,
    });
    window.close();
  });
  await scan();
}

init();

import { loadPlaylist, downloadMedia } from './hlsdl.js';
import { formatBytes, formatDuration, safeName } from './hls.js';
import { TsToMp4, UnsupportedStream } from './ts2mp4.js';
import { HOST, cookieText } from './ytdlp.js';

const params = new URLSearchParams(location.search);
const job = {
  video: params.get('video') || '',
  audio: params.get('audio') || '',
  title: safeName(params.get('title'), 'video'),
  page: params.get('page') || '',
  label: params.get('label') || '',
};

const $ = (id) => document.getElementById(id);
const ui = {
  title: $('title'), sub: $('sub'), fill: $('fill'), status: $('status'), numbers: $('numbers'),
  message: $('message'), cmd: $('cmd'), cancel: $('cancel'), save: $('save'), show: $('show'), close: $('close'),
};

const ctrl = new AbortController();
let running = false;
let tabId = null;
let ruleId = null;
let results = [];
let savedIds = [];
const objectUrls = [];

document.title = `Downloading · ${job.title}`;
ui.title.textContent = job.title;

function setStatus(text) { ui.status.textContent = text; }

function showMessage(text, isError = false) {
  ui.message.hidden = !text;
  ui.message.textContent = text || '';
  ui.message.classList.toggle('error', isError);
}

function showCmd(text) {
  ui.cmd.hidden = !text;
  ui.cmd.textContent = text || '';
}

let frame = 0;
function progress(done, total, bytes, t0) {
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(() => {
    ui.fill.style.width = `${((done / total) * 100).toFixed(1)}%`;
    const secs = (performance.now() - t0) / 1000;
    const speed = secs > 0.5 ? bytes / secs : 0;
    const eta = done ? ((total - done) * secs) / done : 0;
    ui.numbers.textContent = [
      `${done}/${total}`,
      formatBytes(bytes),
      speed ? `${formatBytes(speed)}/s` : '',
      eta > 1 && done < total ? `${formatDuration(eta)} left` : '',
    ].filter(Boolean).join(' · ');
  });
}

// Make the requests look like they come from the video's page (some hosts check this).
async function addRefererRule() {
  if (!tabId || !/^https?:/i.test(job.page)) return;
  ruleId = tabId;
  const base = {
    id: ruleId,
    priority: 1,
    condition: { tabIds: [tabId], resourceTypes: ['xmlhttprequest'] },
  };
  const referer = { header: 'referer', operation: 'set', value: job.page };
  const origin = { header: 'origin', operation: 'set', value: new URL(job.page).origin };
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId],
      addRules: [{ ...base, action: { type: 'modifyHeaders', requestHeaders: [referer, origin] } }],
    });
  } catch {
    await chrome.declarativeNetRequest
      .updateSessionRules({
        removeRuleIds: [ruleId],
        addRules: [{ ...base, action: { type: 'modifyHeaders', requestHeaders: [referer] } }],
      })
      .catch(() => { ruleId = null; });
  }
}

function removeRule() {
  if (ruleId) chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {});
  ruleId = null;
}

function friendlyError(e) {
  if (e?.name === 'AbortError' || ctrl.signal.aborted) return 'Cancelled.';
  if (e?.status === 403 || e?.status === 401) {
    return `The site refused the download (HTTP ${e.status}). The link may have expired: reload the video page, play the video, and try again.`;
  }
  if (e?.status === 404 || e?.status === 410) return `Part of the stream is gone (HTTP ${e.status}). Reload the video page and try again.`;
  if (e instanceof TypeError) return 'Network error while downloading. Check your connection and try again.';
  return e?.message || String(e);
}

function waitForDownload(id) {
  return new Promise((resolve) => {
    const check = (items) => {
      const s = items?.[0]?.state;
      if (s === 'complete' || s === 'interrupted') {
        chrome.downloads.onChanged.removeListener(onChanged);
        resolve(items[0]);
      }
    };
    const onChanged = (delta) => {
      if (delta.id === id && delta.state) chrome.downloads.search({ id }).then(check);
    };
    chrome.downloads.onChanged.addListener(onChanged);
    chrome.downloads.search({ id }).then(check);
  });
}

const baseName = (path) => path.split(/[\\/]/).pop();

/** Repackages the joined .ts pieces into one MP4 with a seek index (no re-encoding). */
async function toMp4(blob, onProgress) {
  const m = new TsToMp4();
  const step = 8 * 1024 * 1024;
  for (let i = 0; i < blob.size; i += step) {
    if (ctrl.signal.aborted) throw ctrl.signal.reason;
    m.feed(new Uint8Array(await blob.slice(i, i + step).arrayBuffer()));
    onProgress(Math.min(1, (i + step) / blob.size));
    await new Promise((r) => setTimeout(r)); // keep the page responsive
  }
  return m.finish();
}

async function convertResults() {
  for (const r of results) {
    if (r.ext !== 'ts') continue;
    setStatus(r.track === 'audio' ? 'Making the audio an M4A…' : 'Making it an MP4…');
    ui.fill.style.width = '0%';
    try {
      r.blob = await toMp4(r.blob, (f) => {
        ui.fill.style.width = `${(f * 100).toFixed(1)}%`;
        ui.numbers.textContent = `${Math.round(f * 100)}%`;
      });
      r.ext = 'mp4';
    } catch (e) {
      if (ctrl.signal.aborted) throw e;
      // Keep the .ts: it still plays, and the message below says how to convert it.
      r.convertNote = e instanceof UnsupportedStream
        ? `It uses ${e.message}, which this can't put into an MP4 itself.`
        : `Turning it into an MP4 didn't work (${e.message || e}).`;
    }
  }
}

async function saveAll() {
  ui.save.hidden = true;
  ui.show.hidden = true;
  setStatus('Saving…');
  showMessage('');
  showCmd('');
  const { saveAs } = await chrome.storage.local.get('saveAs');
  const saved = [];
  for (const r of results) {
    const isAudio = r.track === 'audio';
    const ext = isAudio && r.ext === 'mp4' ? 'm4a' : r.ext;
    const tags = [!isAudio && job.label, isAudio && 'audio'].filter(Boolean);
    const filename = `${job.title}${tags.length ? ` [${tags.join(', ')}]` : ''}.${ext}`;
    const url = URL.createObjectURL(r.blob);
    objectUrls.push(url);
    try {
      const id = await chrome.downloads.download({ url, filename, saveAs: !!saveAs, conflictAction: 'uniquify' });
      const item = await waitForDownload(id);
      if (item.state !== 'complete') throw new Error(item.error === 'USER_CANCELED' ? 'Save cancelled.' : `Save failed (${item.error}).`);
      saved.push({ id, path: item.filename, ext, isAudio });
    } catch (e) {
      setStatus('Not saved');
      showMessage(`${e.message || e} The video is still here: press "Save file" to try again.`, true);
      ui.save.hidden = false;
      return;
    }
  }

  savedIds = saved.map((s) => s.id);
  ui.fill.classList.add('done');
  ui.fill.style.width = '100%';
  setStatus('Done ✓');
  document.title = `✓ ${job.title}`;
  ui.show.hidden = false;
  ui.close.hidden = false;

  const video = saved.find((s) => !s.isAudio);
  const audio = saved.find((s) => s.isAudio);
  const mp4Name = `${job.title}.mp4`;
  if (video && audio) {
    showMessage('This site keeps video and audio separate, so they were saved as two files. To join them into one MP4 with ffmpeg, run this in the folder they saved to:');
    showCmd(`ffmpeg -i "${baseName(video.path)}" -i "${baseName(audio.path)}" -c copy "${mp4Name}"`);
  } else if (video?.ext === 'ts') {
    const why = results.find((r) => r.convertNote)?.convertNote || '';
    showMessage(`Saved as a .ts file. ${why} VLC plays it, but skipping around may be rough. To turn it into an .mp4 with ffmpeg, run this in the folder it saved to:`);
    showCmd(`ffmpeg -i "${baseName(video.path)}" -c copy "${mp4Name}"`);
  } else {
    showMessage(`Saved: ${saved.map((s) => baseName(s.path)).join(', ')}`);
  }
}

async function main() {
  if (!job.video) {
    setStatus('Nothing to download');
    return;
  }
  const tab = await chrome.tabs.getCurrent();
  tabId = tab?.id ?? null;
  if (tabId) chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
  await addRefererRule();

  running = true;
  try {
    const tracks = [{ track: 'video', url: job.video }];
    if (job.audio) tracks.push({ track: 'audio', url: job.audio });

    setStatus('Reading playlist…');
    for (const t of tracks) t.pl = await loadPlaylist(t.url, ctrl.signal);

    const total = tracks.reduce((s, t) => s + t.pl.segments.length + (t.pl.init ? 1 : 0), 0);
    let host = '';
    try { host = new URL(job.page || job.video).hostname.replace(/^www\./, ''); } catch { /* ignore */ }
    ui.sub.textContent = [job.label, formatDuration(tracks[0].pl.duration), host].filter(Boolean).join(' · ');
    if (tracks[0].pl.live) showMessage('This is a live stream, so only what\'s available right now gets saved.');

    const t0 = performance.now();
    let doneBefore = 0;
    let bytesBefore = 0;
    results = [];
    for (const t of tracks) {
      setStatus(tracks.length > 1 ? `Downloading ${t.track}…` : 'Downloading…');
      const r = await downloadMedia(t.pl, {
        signal: ctrl.signal,
        onProgress: ({ done, bytes }) => progress(doneBefore + done, total, bytesBefore + bytes, t0),
      });
      doneBefore += t.pl.segments.length + (t.pl.init ? 1 : 0);
      bytesBefore += r.bytes;
      results.push({ ...r, track: t.track });
    }
    ui.numbers.textContent = '';
    await convertResults();
    running = false;
    ui.cancel.hidden = true;
    removeRule();
    await saveAll();
  } catch (e) {
    running = false;
    removeRule();
    ui.fill.classList.add('failed');
    ui.cancel.hidden = true;
    ui.close.hidden = false;
    setStatus(ctrl.signal.aborted ? 'Cancelled' : 'Failed');
    showMessage(friendlyError(e), !ctrl.signal.aborted);
    document.title = `✗ ${job.title}`;
  }
}

// ---------- yt-dlp mode: the helper downloads straight into the Downloads folder ----------

let port = null;
let showPath = null;

function finishFailed(text, cancelled = false) {
  running = false;
  ui.fill.classList.add('failed');
  ui.cancel.hidden = true;
  ui.close.hidden = false;
  ui.numbers.textContent = '';
  setStatus(cancelled ? 'Cancelled' : 'Failed');
  showMessage(text, !cancelled);
  document.title = `✗ ${job.title}`;
}

async function runYtdlp() {
  const url = params.get('url') || '';
  const height = parseInt(params.get('height') || '', 10) || null;
  ui.sub.textContent = [job.label, params.get('site')].filter(Boolean).join(' · ');
  setStatus('Starting…');
  running = true;
  let finished = false;
  let usedCookies = false;

  const start = async (withCookies) => {
    usedCookies = withCookies;
    const cookies = withCookies ? await cookieText(url) : '';
    port.postMessage({ cmd: 'download', id: 'dl', url, height, cookies: cookies || undefined });
  };

  try {
    port = chrome.runtime.connectNative(HOST);
  } catch (e) {
    finishFailed(`Couldn't start the yt-dlp helper (${e.message || e}).`);
    return;
  }
  port.onMessage.addListener(async (m) => {
    if (m.id !== 'dl') return;
    if (m.type === 'progress' && m.phase === 'downloading') {
      const pct = m.total ? Math.min(1, m.done / m.total) : 0;
      ui.fill.style.width = `${(pct * 100).toFixed(1)}%`;
      setStatus(m.part === 'audio' ? 'Downloading sound…' : m.part === 'video' ? 'Downloading video…' : 'Downloading…');
      ui.numbers.textContent = [
        pct ? `${Math.floor(pct * 100)}%` : '',
        m.total ? `${formatBytes(m.done)} of ${formatBytes(m.total)}` : formatBytes(m.done),
        m.speed ? `${formatBytes(m.speed)}/s` : '',
        m.eta > 1 ? `${formatDuration(m.eta)} left` : '',
      ].filter(Boolean).join(' · ');
    } else if (m.type === 'progress') {
      ui.fill.style.width = '100%';
      ui.numbers.textContent = '';
      setStatus(m.phase === 'merging' ? 'Putting video and sound together…' : 'Finishing…');
    } else if (m.type === 'done') {
      finished = true;
      running = false;
      showPath = m.path;
      ui.fill.classList.add('done');
      ui.fill.style.width = '100%';
      ui.numbers.textContent = '';
      setStatus('Done ✓');
      document.title = `✓ ${job.title}`;
      ui.cancel.hidden = true;
      ui.show.hidden = false;
      ui.close.hidden = false;
      showMessage(`Saved to your Downloads folder: ${baseName(m.path)}${m.size ? ` (${formatBytes(m.size)})` : ''}`);
    } else if (m.type === 'error') {
      if (m.login && !usedCookies) {
        setStatus('This site wants you logged in: trying with your login…');
        await start(true);
        return;
      }
      finished = true;
      finishFailed(m.error || 'yt-dlp couldn\'t download this.');
    } else if (m.type === 'cancelled') {
      finished = true;
      finishFailed('Cancelled.', true);
    }
  });
  port.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError?.message || '';
    port = null;
    if (finished) return;
    finished = true;
    finishFailed(/not found|forbidden/i.test(err)
      ? 'The yt-dlp helper isn\'t set up. Double-click Install.cmd in the helper folder once, then reload the extension.'
      : `The yt-dlp helper stopped unexpectedly${err ? ` (${err})` : ''}.`);
  });
  await start(params.get('cookies') === '1');
}

ui.cancel.addEventListener('click', () => {
  if (port) port.postMessage({ cmd: 'cancel', id: 'dl' });
  else ctrl.abort(new DOMException('Cancelled', 'AbortError'));
});
ui.save.addEventListener('click', saveAll);
ui.show.addEventListener('click', () => {
  if (showPath) {
    if (port) port.postMessage({ cmd: 'show', path: showPath });
    else chrome.runtime.sendNativeMessage(HOST, { cmd: 'show', path: showPath }, () => void chrome.runtime.lastError);
  } else if (savedIds[0]) chrome.downloads.show(savedIds[0]);
});
ui.close.addEventListener('click', () => window.close());

window.addEventListener('beforeunload', (e) => {
  if (running || (results.length && !savedIds.length)) {
    e.preventDefault();
    e.returnValue = '';
  }
});
window.addEventListener('pagehide', () => {
  removeRule();
  objectUrls.forEach((u) => URL.revokeObjectURL(u));
});

if (params.get('mode') === 'ytdlp') runYtdlp();
else main();

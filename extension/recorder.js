// Records a tab's video + sound with Chrome's tab capture, start to finish.
import { pageFx } from './pagefx.js';
import { formatBytes, formatDuration, safeName } from './hls.js';
import { WebmToMp4 } from './webm2mp4.js';

const params = new URLSearchParams(location.search);
const tabId = Number(params.get('tab'));
const title = safeName(params.get('title'), 'video');

const $ = (id) => document.getElementById(id);
const show = (id, on = true) => { $(id).hidden = !on; };

let target = null; // { frameId, index, width, height, duration }
let state = 'idle'; // idle | starting | recording | saving | done
let stream = null;
let audioCtx = null;
let rec = null;
let chunks = [];
let muxer = null;
let muxError = null;
let muxChain = Promise.resolve();
let bytes = 0;
let touchedFrames = [];
let windowInfo = null; // { id, prevState }
let video = { t: 0, d: 0 };
let opts = {};
let downloadId = null;

// ---------- helpers ----------

function message(text, isError = false) {
  $('message').hidden = !text;
  $('message').textContent = text || '';
  $('message').classList.toggle('error', isError);
}

async function inFrame(frameId, cmd, arg) {
  const [r] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    func: pageFx,
    args: [cmd, arg ?? {}],
  });
  return r?.result;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const even = (n) => Math.max(2, Math.round(n / 2) * 2);

// Smallest screen-shaped frame in which the video shows at its own resolution (never above the screen's).
function captureSize(vw, vh) {
  const sw = Math.round(screen.width * devicePixelRatio);
  const sh = Math.round(screen.height * devicePixelRatio);
  if (!vw || !vh) return { w: even(sw), h: even(sh) };
  const k = Math.min(1, Math.max(vw / sw, vh / sh));
  return { w: even(sw * k), h: even(sh * k) };
}

// [full type, video-only type used for the self-test].
// WebM recordings get repackaged into a proper seekable MP4 when saving (webm2mp4.js),
// so H.264 first (plays everywhere, lightest on the CPU), then VP9, then VP8.
const FORMATS = [
  ['video/webm;codecs=h264,opus', 'video/webm;codecs=h264'],
  ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp9'],
  ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp8'],
  ['video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4;codecs=avc1'],
];

// Some browsers *say* they can record a format but write no picture. Record one second of a
// test pattern with each format and keep the first one that really produces video.
// Test at the real recording size: some encoders only fail on big frames.
async function canRecord(mime, { w, h }) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d');
  let n = 0;
  const timer = setInterval(() => {
    g.fillStyle = `hsl(${(n++ * 29) % 360} 70% 50%)`;
    g.fillRect(0, 0, w, h);
  }, 33);
  try {
    const r = new MediaRecorder(c.captureStream(30), { mimeType: mime, videoBitsPerSecond: bitrate({ w, h }) });
    const parts = [];
    r.ondataavailable = (e) => e.data.size && parts.push(e.data);
    r.start(250);
    await sleep(900);
    await new Promise((res) => { r.onstop = res; r.stop(); });
    let blob = new Blob(parts, { type: mime.split(';')[0] });
    if (blob.size < 500) return false;
    if (mime.startsWith('video/webm')) {
      // Run the test clip through the same MP4 repackaging the real recording will get.
      const m = new WebmToMp4();
      for (const p of parts) m.feed(new Uint8Array(await p.arrayBuffer()), p);
      blob = m.finish();
    }
    const v = document.createElement('video');
    v.muted = true;
    v.src = URL.createObjectURL(blob);
    const ok = await Promise.race([
      new Promise((res) => {
        v.onloadeddata = () => res(v.videoWidth > 0);
        v.onerror = () => res(false);
      }),
      sleep(3000).then(() => false),
    ]);
    URL.revokeObjectURL(v.src);
    return ok;
  } catch {
    return false;
  } finally {
    clearInterval(timer);
  }
}

const formatCache = new Map();
function pickFormat(size) {
  const key = `${size.w}x${size.h}`;
  if (!formatCache.has(key)) {
    formatCache.set(key, (async () => {
      for (const [full, videoOnly] of FORMATS) {
        if (MediaRecorder.isTypeSupported(full) && (await canRecord(videoOnly, size))) {
          return { mime: full, ext: full.startsWith('video/mp4') ? 'mp4' : 'webm', remux: full.startsWith('video/webm') };
        }
      }
      return { mime: '', ext: 'webm' };
    })());
  }
  return formatCache.get(key);
}

function bitrate({ w, h }) {
  // ~0.2 bits per pixel per frame at 30 fps: well above what streaming sites send.
  return Math.round(Math.min(40e6, Math.max(5e6, w * h * 30 * 0.2)));
}

// ---------- finding the video ----------

async function findVideo() {
  state = 'idle';
  show('setup', false);
  message('');
  $('title').textContent = 'Looking for the video…';
  let results = [];
  try {
    const tab = await chrome.tabs.get(tabId);
    $('sub').textContent = tab.title || '';
    results = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: pageFx, args: ['find', {}] });
  } catch (e) {
    $('title').textContent = 'Can\'t reach that tab';
    message(`${e.message || e}. Is the tab still open?`, true);
    return;
  }
  const all = results.flatMap((r) => (Array.isArray(r.result) ? r.result.map((v) => ({ ...v, frameId: r.frameId })) : []));
  // The real video: has a length, and is the biggest one (by its own resolution, else by size on the page).
  all.sort((a, b) =>
    (b.duration > 0) - (a.duration > 0) ||
    b.width * b.height - a.width * a.height ||
    b.shown - a.shown ||
    b.duration - a.duration
  );
  target = all[0] && all[0].duration > 0 ? all[0] : null;

  $('title').textContent = title;
  show('setup', true);
  if (!target) {
    $('start').disabled = true;
    $('estimate').textContent = '';
    message('No video found on that tab yet. Press play on it, then press "Find video again".', true);
    return;
  }
  $('start').disabled = false;
  const cap = captureSize(target.width, target.height);
  $('start').disabled = true;
  $('estimate').textContent = 'Checking the best recording format…';
  await pickFormat(cap);
  $('start').disabled = false;
  const mins = target.duration / 60;
  const estBytes = ((bitrate(cap) + 256e3) / 8) * target.duration;
  $('sub').textContent = [
    target.width && target.height ? `${target.width}×${target.height}` : '',
    formatDuration(target.duration),
  ].filter(Boolean).join(' · ');
  $('estimate').textContent =
    `Records at ${cap.w}×${cap.h} and saves an MP4 you can skip through. Takes as long as the video ` +
    `(${formatDuration(target.duration)}), about ${formatBytes(estBytes)}.` +
    (mins > 90 ? ' Long video: make sure you have the disk space.' : '');
}

// ---------- recording ----------

async function liftVideo() {
  const res = await inFrame(target.frameId, 'prepare', { index: target.index, rewind: opts.rewind });
  if (!res?.ok) throw new Error(res?.error || 'Couldn\'t take control of the video.');
  touchedFrames = [target.frameId];
  // Lift every iframe between the video and the top of the page as well.
  const frames = await chrome.webNavigation.getAllFrames({ tabId });
  let child = frames.find((f) => f.frameId === target.frameId);
  while (child && child.parentFrameId >= 0) {
    const parentId = child.parentFrameId;
    await inFrame(parentId, 'frame', { childUrl: child.url }).catch(() => {});
    touchedFrames.push(parentId);
    child = frames.find((f) => f.frameId === parentId);
  }
}

async function goFullscreen() {
  const tab = await chrome.tabs.get(tabId);
  const win = await chrome.windows.get(tab.windowId);
  windowInfo = { id: win.id, prevState: win.state };
  await chrome.tabs.update(tabId, { active: true });
  if (win.state !== 'fullscreen') await chrome.windows.update(win.id, { state: 'fullscreen', focused: true });
  else await chrome.windows.update(win.id, { focused: true });
}

async function restoreWindow() {
  if (!windowInfo) return;
  try {
    const win = await chrome.windows.get(windowInfo.id);
    const back = windowInfo.prevState === 'fullscreen' ? 'fullscreen' : windowInfo.prevState === 'minimized' ? 'normal' : windowInfo.prevState;
    if (win.state === 'minimized') {
      // Leave it minimized, just not stuck in full screen.
      await chrome.windows.update(win.id, { state: back });
      await chrome.windows.update(win.id, { state: 'minimized' });
    } else if (win.state !== back) {
      await chrome.windows.update(win.id, { state: back });
    }
  } catch { /* window closed */ }
  windowInfo = null;
}

async function restorePage(pause) {
  for (const id of touchedFrames) await inFrame(id, 'restore', { pause }).catch(() => {});
  touchedFrames = [];
}

function setLive(status, mode) {
  $('status').textContent = status;
  $('dot').className = `dot ${mode || ''}`;
}

function updateNumbers() {
  const d = video.d || target?.duration || 0;
  if (d) $('fill').style.width = `${Math.min(100, (video.t / d) * 100).toFixed(1)}%`;
  $('clock').textContent = d ? `${formatDuration(video.t) || '0:00'} / ${formatDuration(d)}` : '';
  const left = d ? d - video.t : 0;
  $('numbers').textContent = [formatBytes(bytes), left > 1 ? `${formatDuration(left)} left` : ''].filter(Boolean).join(' · ');
}

async function start() {
  if (!target || state !== 'idle') return;
  state = 'starting';
  opts = { rewind: $('optRewind').checked, autoStop: $('optAutoStop').checked, sound: $('optSound').checked };
  show('setup', false);
  show('live', true);
  $('stop').disabled = false;
  $('cancel').disabled = false;
  message('');
  setLive('Getting ready…');
  $('fill').style.width = '0%';

  try {
    // 1. Get the tab's picture and sound.
    let streamId;
    try {
      streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    } catch (e) {
      throw new Error(
        `The browser didn't allow recording that tab (${e.message || e}). ` +
        'Go to the video tab, click the Video Grabber icon there, and press Record again.'
      );
    }
    const cap = captureSize(target.width, target.height);
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
      video: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId,
          minWidth: cap.w, maxWidth: cap.w,
          minHeight: cap.h, maxHeight: cap.h,
          maxFrameRate: 60,
        },
      },
    });
    // Capturing a tab silences it; play its sound back so you can still hear it.
    if (opts.sound && stream.getAudioTracks().length) {
      audioCtx = new AudioContext();
      audioCtx.createMediaStreamSource(new MediaStream(stream.getAudioTracks())).connect(audioCtx.destination);
    }
    stream.getVideoTracks()[0].addEventListener('ended', () => {
      if (state !== 'recording') return;
      const atEnd = video.d && video.t >= video.d - 1.5;
      finish(atEnd ? undefined : 'The video tab closed or changed, so the recording stopped early.');
    });

    // 2. Make the video fill the tab and go full screen.
    await liftVideo();
    await goFullscreen();
    await sleep(1200); // let the page settle at its new size
    for (let i = 0; i < 30; i++) {
      const s = await inFrame(target.frameId, 'status');
      if (s?.ready >= 3 && !s.seeking) break;
      await sleep(200);
    }

    // 3. Record. The recorder stays paused until the video is actually playing.
    const fmt = await pickFormat(cap);
    rec = new MediaRecorder(stream, {
      mimeType: fmt.mime || undefined,
      videoBitsPerSecond: bitrate(cap),
      audioBitsPerSecond: 256_000,
    });
    rec.format = fmt;
    chunks = [];
    bytes = 0;
    // Index the recording as it comes in, so turning it into an MP4 at the end is instant.
    muxer = fmt.remux ? new WebmToMp4() : null;
    muxError = null;
    muxChain = Promise.resolve();
    rec.ondataavailable = (e) => {
      if (!e.data.size) return;
      const piece = e.data;
      chunks.push(piece);
      bytes += piece.size;
      updateNumbers();
      if (muxer) {
        muxChain = muxChain.then(async () => {
          if (muxError) return;
          try {
            muxer.feed(new Uint8Array(await piece.arrayBuffer()), piece);
          } catch (err) {
            muxError = err;
          }
        });
      }
    };
    rec.start(1000);
    rec.pause();
    state = 'recording';
    setLive('Starting playback…', 'paused');

    const played = await inFrame(target.frameId, 'play');
    if (played?.error) {
      setLive('Press play on the video to start recording', 'paused');
      message('The site blocked automatic playback. Click play on the video once; recording starts the moment it plays.');
    }
  } catch (e) {
    await abort(e.message || String(e));
  }
}

function onVideoEvent(msg) {
  video = { t: msg.t || video.t, d: Number.isFinite(msg.d) ? msg.d : video.d };
  if (state !== 'recording' || !rec) return;
  switch (msg.ev) {
    case 'playing':
      if (rec.state === 'paused') rec.resume();
      setLive('Recording', 'on');
      message('');
      break;
    case 'waiting':
      if (rec.state === 'recording') rec.pause();
      setLive('Paused while the video loads (this gap won\'t be in the file)', 'paused');
      break;
    case 'pause':
      if (rec.state === 'recording') rec.pause();
      setLive('Paused: the video was paused. Press play on it to continue.', 'paused');
      break;
    case 'ended':
      if (opts.autoStop) finish();
      else {
        if (rec.state === 'recording') rec.pause();
        setLive('The video ended. Press Stop & save.', 'paused');
      }
      break;
    default:
      break;
  }
  updateNumbers();
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type === 'vg-rec' && sender.tab?.id === tabId) onVideoEvent(msg);
});
chrome.tabs.onRemoved.addListener((id) => {
  if (id === tabId && state === 'recording') finish('The video tab was closed, so the recording stopped early.');
});

function stopCapture() {
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  audioCtx?.close().catch(() => {});
  audioCtx = null;
}

async function stopRecorder() {
  if (!rec || rec.state === 'inactive') return;
  const stopped = new Promise((r) => rec.addEventListener('stop', r, { once: true }));
  rec.stop();
  await stopped;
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
    const onChanged = (d) => { if (d.id === id && d.state) chrome.downloads.search({ id }).then(check); };
    chrome.downloads.onChanged.addListener(onChanged);
    chrome.downloads.search({ id }).then(check);
  });
}

async function finish(note) {
  if (state !== 'recording') return;
  state = 'saving';
  setLive('Saving…');
  $('stop').disabled = true;
  $('cancel').disabled = true;
  const endedNaturally = !note && video.d && video.t >= video.d - 1;
  await stopRecorder();
  stopCapture();
  await restorePage(!endedNaturally);
  await restoreWindow();

  if (!chunks.length) {
    await abort('Nothing was recorded (the video never started playing).');
    return;
  }
  let { mime, ext } = rec.format;
  let blob = null;
  let warn = '';
  if (muxer) {
    setLive('Saving as MP4…');
    await muxChain;
    try {
      if (muxError) throw muxError;
      blob = muxer.finish();
      ext = 'mp4';
    } catch (e) {
      console.warn('[grabber] MP4 repackaging failed', e);
      warn =
        ' It couldn\'t be turned into an MP4, so it was saved as WebM, which may not let you skip around. ' +
        'To fix that, run: ffmpeg -i "file.webm" -c copy "file.mp4"';
    }
    muxer = null;
  }
  blob ||= new Blob(chunks, { type: (mime || `video/${ext}`).split(';')[0] });
  chunks = [];
  const url = URL.createObjectURL(blob);
  const { saveAs } = await chrome.storage.local.get('saveAs');
  try {
    downloadId = await chrome.downloads.download({
      url,
      filename: `${title} [recorded].${ext}`,
      saveAs: !!saveAs,
      conflictAction: 'uniquify',
    });
    const item = await waitForDownload(downloadId);
    if (item.state !== 'complete') throw new Error(item.error === 'USER_CANCELED' ? 'Save cancelled.' : `Save failed (${item.error}).`);
    state = 'done';
    show('live', false);
    show('done', true);
    $('fill').classList.add('done');
    document.title = `✓ ${title}`;
    message(
      `Saved ${item.filename.split(/[\\/]/).pop()} (${formatBytes(blob.size)}).` +
      (note ? ` ${note}` : '') +
      warn
    );
  } catch (e) {
    state = 'done';
    show('live', false);
    show('done', true);
    message(`${e.message || e}`, true);
  }
}

async function abort(reason) {
  state = 'saving';
  try { await stopRecorder(); } catch { /* ignore */ }
  stopCapture();
  chunks = [];
  await restorePage(true);
  await restoreWindow();
  state = 'idle';
  show('live', false);
  await findVideo();
  if (reason) message(reason, true);
}

// ---------- wiring ----------

$('start').addEventListener('click', start);
$('refind').addEventListener('click', findVideo);
$('stop').addEventListener('click', () => finish());
$('cancel').addEventListener('click', () => abort('Recording cancelled. Nothing was saved.'));
$('show').addEventListener('click', () => downloadId && chrome.downloads.show(downloadId));
$('close').addEventListener('click', () => window.close());

window.addEventListener('beforeunload', (e) => {
  if (state === 'recording' || state === 'starting' || state === 'saving') {
    e.preventDefault();
    e.returnValue = '';
  }
});

if (!tabId) {
  $('title').textContent = 'No tab to record';
  message('Open Video Grabber on the video\'s tab and press Record.', true);
} else {
  findVideo();
}

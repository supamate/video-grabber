// Talking to the Video Grabber Helper (a small local program that runs yt-dlp).
// Set up once with video-grabber-helper\install.ps1. Without it, everything else in the extension still works.

export const HOST = 'com.videograbber.helper';

/** One question, one answer. Resolves to the helper's reply, or { ok: false, missing } when it isn't set up. */
export function askHelper(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendNativeMessage(HOST, msg, (reply) => {
        const err = chrome.runtime.lastError;
        if (err) resolve({ ok: false, missing: /not found|forbidden|not exist|exited/i.test(err.message || ''), error: err.message });
        else resolve(reply || { ok: false, error: 'No answer from the helper.' });
      });
    } catch (e) {
      resolve({ ok: false, missing: true, error: String(e?.message || e) });
    }
  });
}

/**
 * The browser's cookies for a page's site, in the text format yt-dlp reads.
 * Only used when a site says you need to be logged in; it goes straight to the local helper.
 */
export async function cookieText(url) {
  let host;
  try { host = new URL(url).hostname; } catch { return ''; }
  const domain = host.replace(/^www\./, '');
  const list = await chrome.cookies.getAll({ domain }).catch(() => []);
  if (!list.length) return '';
  const lines = ['# Netscape HTTP Cookie File'];
  for (const c of list) {
    const d = c.hostOnly ? c.domain.replace(/^\./, '') : c.domain.startsWith('.') ? c.domain : `.${c.domain}`;
    lines.push([d, c.hostOnly ? 'FALSE' : 'TRUE', c.path || '/', c.secure ? 'TRUE' : 'FALSE',
      c.expirationDate ? Math.floor(c.expirationDate) : 0, c.name, c.value].join('\t'));
  }
  return `${lines.join('\n')}\n`;
}

/** "1080p60", "720p" or "" */
export function qualityText(info) {
  const h = info?.height || info?.heights?.[0];
  if (!h) return '';
  return `${h}p${info.fps && info.fps > 30 && info.height ? Math.round(info.fps) : ''}`;
}

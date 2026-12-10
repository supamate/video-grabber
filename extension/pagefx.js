// Runs INSIDE the video's page (injected with chrome.scripting.executeScript).
// It must stay self-contained: no imports, no outside variables.
//
// Commands:
//   find               -> list the videos in this frame
//   prepare {index, rewind} -> make that video fill the whole tab and report its playback
//   frame {childUrl}   -> (in a parent frame) make the iframe holding the video fill the tab
//   play / pause / status
//   restore {pause}    -> undo everything
export function pageFx(cmd, arg = {}) {
  const collect = () => {
    const vids = [];
    const walk = (root) => {
      root.querySelectorAll('video').forEach((v) => vids.push(v));
      root.querySelectorAll('*').forEach((el) => { if (el.shadowRoot) walk(el.shadowRoot); });
    };
    walk(document);
    return vids;
  };

  const CSS = `
[data-vg-rec=target]{position:fixed!important;inset:0!important;left:0!important;top:0!important;right:auto!important;bottom:auto!important;
  width:100vw!important;height:100vh!important;max-width:none!important;max-height:none!important;min-width:0!important;min-height:0!important;
  margin:0!important;padding:0!important;border:0!important;border-radius:0!important;z-index:2147483647!important;background:#000!important;
  object-fit:contain!important;transform:none!important;translate:none!important;scale:none!important;rotate:none!important;filter:none!important;
  opacity:1!important;visibility:visible!important;display:block!important;clip-path:none!important;content-visibility:visible!important}
[data-vg-rec=anc]{transform:none!important;translate:none!important;scale:none!important;rotate:none!important;filter:none!important;
  backdrop-filter:none!important;perspective:none!important;contain:none!important;will-change:auto!important;container-type:normal!important;
  z-index:2147483647!important;opacity:1!important;visibility:visible!important;clip-path:none!important;mask:none!important;
  content-visibility:visible!important}
html[data-vg-rec],body[data-vg-rec]{overflow:hidden!important}
[data-vg-rec]{cursor:none!important}`;

  // Mark an element (and everything above it, across shadow roots) so the CSS can lift it out.
  const lift = (target) => {
    const state = (window.__vgRec ||= { marked: [], styles: [], roots: new Set() });
    const mark = (el, kind) => {
      if (!el.hasAttribute('data-vg-rec')) state.marked.push(el);
      el.setAttribute('data-vg-rec', kind);
      const root = el.getRootNode();
      if (!state.roots.has(root)) {
        state.roots.add(root);
        const s = document.createElement('style');
        s.textContent = CSS;
        (root === document ? document.head || document.documentElement : root).appendChild(s);
        state.styles.push(s);
      }
    };
    mark(target, 'target');
    let node = target;
    for (;;) {
      const root = node.getRootNode();
      const parent = node.parentElement || (root instanceof ShadowRoot ? root.host : null);
      if (!parent) break;
      mark(parent, 'anc');
      node = parent;
    }
    return state;
  };

  const rec = window.__vgRec;

  switch (cmd) {
    case 'find':
      return collect().map((v, index) => {
        const r = v.getBoundingClientRect();
        return {
          index,
          width: v.videoWidth,
          height: v.videoHeight,
          duration: Number.isFinite(v.duration) ? v.duration : 0,
          time: v.currentTime,
          shown: Math.round(r.width * r.height),
        };
      });

    case 'prepare': {
      const v = collect()[arg.index];
      if (!v) return { error: 'The video is no longer on the page.' };
      const state = lift(v);
      state.video = v;
      state.saved = { controls: v.controls, loop: v.loop };
      v.controls = false;
      v.loop = false;
      v.pause();
      if (arg.rewind) v.currentTime = 0;

      const send = (ev) => {
        try {
          chrome.runtime.sendMessage({ type: 'vg-rec', ev, t: v.currentTime, d: v.duration }).catch(() => {});
        } catch { /* extension reloaded */ }
      };
      let last = 0;
      state.handlers = {
        playing: () => send('playing'),
        waiting: () => send('waiting'),
        seeking: () => send('waiting'),
        seeked: () => { if (!v.paused) send('playing'); },
        pause: () => { if (!v.ended) send('pause'); },
        ended: () => send('ended'),
        timeupdate: () => {
          const now = Date.now();
          if (now - last > 900) { last = now; send('time'); }
        },
      };
      for (const [k, f] of Object.entries(state.handlers)) v.addEventListener(k, f);
      return { ok: true, width: v.videoWidth, height: v.videoHeight, duration: v.duration };
    }

    case 'frame': {
      const norm = (u) => {
        try { const x = new URL(u, location.href); return x.origin + x.pathname; } catch { return ''; }
      };
      const origin = (u) => {
        try { return new URL(u, location.href).origin; } catch { return ''; }
      };
      const frames = [];
      const walk = (root) => {
        root.querySelectorAll('iframe, frame').forEach((f) => frames.push(f));
        root.querySelectorAll('*').forEach((el) => { if (el.shadowRoot) walk(el.shadowRoot); });
      };
      walk(document);
      const area = (f) => { const r = f.getBoundingClientRect(); return r.width * r.height; };
      const want = norm(arg.childUrl);
      const el =
        frames.find((f) => norm(f.src) === want) ||
        frames.filter((f) => origin(f.src) === origin(arg.childUrl)).sort((a, b) => area(b) - area(a))[0] ||
        frames.sort((a, b) => area(b) - area(a))[0];
      if (!el) return { error: 'Couldn\'t find the video\'s frame.' };
      lift(el);
      return { ok: true };
    }

    case 'play':
      if (!rec?.video) return { error: 'not prepared' };
      return rec.video.play().then(() => ({ ok: true }), (e) => ({ error: e.name }));

    case 'pause':
      rec?.video?.pause();
      return { ok: true };

    case 'status': {
      const v = rec?.video;
      if (!v) return { error: 'not prepared' };
      return { t: v.currentTime, d: v.duration, paused: v.paused, ended: v.ended, ready: v.readyState, seeking: v.seeking };
    }

    case 'restore': {
      if (!rec) return { ok: true };
      const v = rec.video;
      if (v) {
        for (const [k, f] of Object.entries(rec.handlers || {})) v.removeEventListener(k, f);
        if (arg.pause) v.pause();
        v.controls = rec.saved.controls;
        v.loop = rec.saved.loop;
      }
      rec.marked.forEach((el) => el.removeAttribute('data-vg-rec'));
      rec.styles.forEach((s) => s.remove());
      delete window.__vgRec;
      return { ok: true };
    }

    default:
      return { error: `unknown command ${cmd}` };
  }
}

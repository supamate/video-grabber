# Video Grabber

A small personal browser extension for saving videos from web pages, for offline viewing and personal use. Shared as is, with no support.

```
extension/   the browser extension
helper/      optional Windows helper that lets the extension use yt-dlp
```

## Install

1. Download or clone this repository and keep the folder somewhere permanent.
2. Open your browser's extensions page (`chrome://extensions`, `opera://extensions`, `edge://extensions`).
3. Turn on **Developer mode**, click **Load unpacked** and pick the `extension` folder.

### Optional helper (Windows)

Double-click `helper\Install.cmd`, then reload the extension. It installs [yt-dlp](https://github.com/yt-dlp/yt-dlp), FFmpeg and Deno with winget if they're missing, and registers a small local helper that only this extension can start.

To remove it, run `"%LOCALAPPDATA%\Programs\Video Grabber Helper\VideoGrabberHelper.exe" --uninstall`, then delete that folder.

## Use

Open a page with a video, press play, then click the extension icon and pick what to save. If a video can't be saved directly, **Record** plays it and records it instead.

## Notes

- Doesn't work with DRM-protected or encrypted content, and isn't meant to.
- Only save videos you have the right to save, and follow each site's terms.

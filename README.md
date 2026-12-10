# Video Grabber

A browser extension for Chrome, Opera / Opera GX, Edge and Brave that finds the videos on the page you're on and downloads them. It saves normal, seekable MP4s.

- **Finds videos by itself:** direct files (MP4, WebM, MOV…), HLS streams, and the "share" file many sites keep at higher quality than the stream they play.
- **Downloads streams as real MP4s:** HLS pieces are repackaged into one MP4 in the browser, with no re-encoding and no quality loss.
- **Best quality on 1,800+ sites through yt-dlp (optional):** YouTube, Medal, Twitter/X, Reddit, TikTok, Twitch clips and more get a **BEST** card with video and sound merged into one MP4.
- **Records what it can't download:** the recorder plays the video full screen and saves it as an MP4 at the video's own resolution.

```
extension/   the browser extension (load this folder unpacked)
helper/      optional Windows helper that lets the extension run yt-dlp
```

## Install the extension

1. Download this repository (**Code → Download ZIP**, then unzip, or `git clone`). Keep the folder somewhere permanent: the browser runs the extension from it.
2. Open `chrome://extensions` (Opera: `opera://extensions`, Edge: `edge://extensions`).
3. Turn on **Developer mode**.
4. Click **Load unpacked** and pick the `extension` folder.
5. Pin **Video Grabber** from the puzzle-piece menu.

## Optional: best quality with yt-dlp (Windows)

1. Double-click **`helper\Install.cmd`**. It installs [yt-dlp](https://github.com/yt-dlp/yt-dlp), FFmpeg, Deno and the .NET SDK with winget if they're missing. Then it builds a small helper program and registers it so that only this extension can start it.
2. Reload the extension on the extensions page. If the popup still says the helper isn't set up, restart the browser once.

After that, open the popup on a video page. If yt-dlp supports the site, a green **BEST** card appears at the top after a second or two. Pick a quality, then hit **Download**: the file goes into your Downloads folder.

- **Logged-in videos:** for private, members-only or age-restricted videos, it retries using your existing login in this browser. The cookies go only to the helper on your own PC.
- **Updates:** yt-dlp updates itself once a day in the background.
- **Unsupported sites:** on sites yt-dlp doesn't know, the card doesn't appear and the rest of the extension works as usual.
- **Moved the folder:** run `Install.cmd` again after moving the `extension` folder.
- **Remove:** run `"%LOCALAPPDATA%\Programs\Video Grabber Helper\VideoGrabberHelper.exe" --uninstall`, then delete that folder.
- **Troubleshooting:** set the environment variable `VG_DEBUG=1` and the helper writes a log to `%LOCALAPPDATA%\Video Grabber Helper\debug.log`.

## Use

1. Open a page with a video and **press play** (many sites only load the video once it plays).
2. The icon shows a red number when it has found something. Click it.
3. Hit **Download** on the one you want. If there's a green **BEST** card, take that one.
   - **MP4 / WebM / MOV…:** goes straight into your downloads.
   - **HLS** (most streaming sites): pick a quality and a download tab opens with a progress bar. Keep it open until it says **Done**.
   - **Best quality: the site's own full file:** the original file the site offers for sharing and embeds. It's often much better than the stream, so it's listed first.
   - **DASH:** can't be downloaded by the extension alone. Use the yt-dlp helper, or **Copy link**.

Tick **Ask where to save** at the bottom of the popup to choose a folder each time.

## Record (when a video can't be downloaded)

Press **● Record** at the bottom of the popup and a small recorder window opens:

1. It finds the main video and shows its resolution and length.
2. Press **Start recording**. The video goes full screen with no page, ads or player buttons, rewinds and plays.
3. Leave it alone. You can minimize it or use other apps.
4. If the video buffers or pauses, the recording pauses too, so there are no frozen gaps.
5. When the video ends, it saves `Title [recorded].mp4` to your Downloads.

To stop early, press **F11** to leave full screen, then **Stop & save** in the recorder window.

It records at the video's resolution (up to your screen's), using H.264 if your graphics card supports it, otherwise VP9. Recording takes as long as the video does.

## Limits

- **DRM:** copy-protected services (Netflix, Disney+, Spotify…) and encrypted streams aren't supported. The popup labels them, and the browser records them as a black screen.
- **Unusual stream formats:** a stream in a format an MP4 can't hold here (HEVC video, or MP3/AC-3 audio) is saved as `.ts`. The download page shows the ffmpeg command to convert it.
- **Already-open pages:** if you installed the extension while a page was already open, reload the page first.

Only download videos you have the right to save. Respect each site's terms and the creators' copyright.

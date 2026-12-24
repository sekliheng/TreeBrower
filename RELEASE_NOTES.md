TreeBrower: a small, fast and secure Chromium browser for macOS and Windows.

**New in 1.4.0**

- **Typing in a new tab keeps every letter.** Opening a new tab and typing straight away could lose the focus from the address bar, so the rest of the text went nowhere. Pages and popups no longer take the keyboard when they load; only you, or TreeBrower on purpose, move it.
- **Download manager.** Large downloads from servers that support it download in several parts, and only when that is really faster. Queue (3 at a time), pause, resume, retry and cancel for one or all, resume after a crash or restart, speed limits for all or one download, categories, search and sort, add a link, a start/stop schedule, a details view with each part's progress, and an optional SHA-256 check.
- **Download button on videos.** Hover a video, or use the toolbar icon or the video's right-click menu, to download it: choose the quality, or audio only where the site offers it. Works for direct MP4 and WebM files, and for HLS and DASH videos that are not protected; video and audio are joined without re-encoding. There is no button for protected (DRM) videos, live streams, or services whose terms forbid downloading, such as YouTube, Netflix and Spotify.
- **Torrents.** Open magnet links and .torrent files in TreeBrower. You always see the files, the folder and the free space first, and choose which files to download; websites can't start a torrent on their own. Queue, pause, resume, remove (and delete files), speed limits, and seeding that stops at a ratio of 1.0 by default. The engine is rqbit, a separate program that runs only while a torrent is active. Settings has a button to make TreeBrower the app for magnet links; it never does this on its own.
- **Downloads page** with two tabs, **Download Manager** and **Torrents**. The toolbar button shows the progress of both.
- Every download, including videos and torrent files, keeps the system's "downloaded from the internet" mark, and nothing opens on its own.
- **Fullscreen on macOS:** leaving fullscreen with a video player's own button now really leaves it. Before, the page could stay in its fullscreen layout, or the window could stay in fullscreen when the page left straight after entering. (Also in 1.3.1.)

Torrents are not anonymous: other people in a torrent can see your IP address, and torrents also upload. Only download content you have the right to.

**In 1.3.1**

- YouTube works with the ad blocker on. Inspect and View Page Source for websites. Download speed and time left, retry and resume. Google is the default search engine. Memory use on each tab.

**In 1.2.0: Check for updates**

- Settings → About TreeBrower and the menu check this repository's GitHub releases. A quiet daily check shows a small red dot on the menu button when a new version exists. Downloads are verified against GitHub's SHA-256 checksum before they open.

**In 1.1.0: built-in ad and tracker blocker**

- On by default, with a shield button for each site and settings for the mode and allowed sites. The filter lists are EasyList, EasyPrivacy and uBlock Origin's lists, used with Ghostery's adblocker engine. Licenses are listed in the README and in `THIRD-PARTY-NOTICES.txt` inside the app.

**Downloads**

- `TreeBrower-*-mac-arm64.dmg`: macOS on Apple Silicon
- `TreeBrower-*-mac-x64.dmg`: macOS on Intel
- `TreeBrower-*-win-x64.exe`: Windows 10/11 installer

**These builds are not code signed** (no Apple Developer ID, no Windows code-signing certificate), so your system warns on first launch:

- **macOS:** after the first launch attempt, open *System Settings → Privacy & Security* and click **Open Anyway**.
- **Windows:** on the SmartScreen prompt, choose **More info → Run anyway**.

`bench-mac.json` and `bench-win.json` hold benchmark results measured on the GitHub Actions runners that built this release. See BENCHMARKS.md in the repository for details.

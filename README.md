<p align="center"><img src="build/logo-mark.svg" width="96" alt="TreeBrower logo"></p>

# TreeBrower

A small, fast desktop web browser for macOS and Windows. It runs on the Chromium engine (through Electron) and puts security, low memory use and speed first.

- One tab row, one toolbar row, red accents on calm neutral surfaces, light and dark themes
- Tabs that go to sleep in the background and wake with their scroll position and back history
- A built-in ad and tracker blocker that works offline from the first launch
- "Check for updates" against this repository's GitHub releases, with SHA-256 verification
- Inspect and View Page Source for websites, created only when you open them
- Memory use shown on each tab
- A download manager that splits large downloads into parts, with a queue, limits and a schedule
- A Download button on videos (direct files, HLS and DASH that are not protected)
- Torrents, with a separate helper program that runs only while it is needed
- No accounts, sync, extensions, telemetry or AI features

## Download

Installers are on the [Releases page](https://github.com/sekliheng/TreeBrower/releases):

| System | File |
|---|---|
| macOS, Apple Silicon | `TreeBrower-<version>-mac-arm64.dmg` |
| macOS, Intel | `TreeBrower-<version>-mac-x64.dmg` |
| Windows 10/11 (64-bit) | `TreeBrower-<version>-win-x64.exe` |

The release builds are **not signed with an Apple Developer ID or a Windows code-signing certificate**, so the first launch shows a warning:

- **macOS:** open the app once, then go to *System Settings → Privacy & Security* and click **Open Anyway**.
- **Windows:** on the SmartScreen prompt, click **More info → Run anyway**.

See [Code signing](#code-signing) to remove these warnings.

## Features

| Area | What it does |
|---|---|
| Tabs | New, close, switch, drag to reorder, reopen closed tab, pin, mute, loading spinner, favicon |
| Navigation | Back, forward, reload, stop, home |
| Address bar | Tells URLs from searches, suggests from history and bookmarks, shows whether the connection is secure |
| History | List by date, search, delete one entry, clear by time range |
| Bookmarks | Add, edit, remove, optional bookmarks bar |
| Download manager | Every website download, automatically: large files from servers that support it download in several parts; queue (3 at once), pause, resume, retry and cancel for one or all, resume after a crash or restart, global and per-download speed limits, categories, search and sort, add a link, a start/stop schedule, a details view with each part's progress, optional SHA-256 check |
| Video downloads | A Download button on videos (and a toolbar icon, and "Download Video…" in the video's menu) with the qualities, format, size and "Audio only" where the site has a separate audio track. Direct MP4/WebM, and HLS/DASH that are not encrypted. Never for DRM, live streams or services whose terms forbid downloading |
| Torrents | Magnet links and .torrent files, always with a preview first (files to choose, folder, free space); queue, pause, resume, remove, remove and delete files, speed limits, seeding rule (ratio 1.0 by default), UPnP switch, private torrents respected |
| Find and zoom | Find in page; zoom is remembered per site |
| Private windows | In-memory session; nothing is written to disk except files you download |
| Session restore | Tabs come back after quit or crash; only the active tab loads at startup |
| Settings | Search engine (Google by default), homepage, light/dark/system theme, download folder, tab sleep time, memory on tabs, clear browsing data |
| Site permissions | Camera, microphone, location and notifications are asked for per site, and the answer is remembered |
| Ad and tracker blocker | Blocks ad scripts, frames, images, tracking requests and ad popups; hides empty ad spaces; shield button with a per-page count and a per-site switch; "Ads only" or "Ads and trackers" mode; allowed-sites list; daily filter updates |
| Updates | Settings → About TreeBrower and the menu check GitHub Releases; a quiet daily check (can be turned off); verified download; a red dot with a label on the menu button when an update exists |
| Memory on tabs | Each tab shows the memory its processes use (for example `145 MB`); the tooltip always has it, and says when tabs share a process. Settings shows TreeBrower's total |
| Developer tools | **Inspect** (Chromium DevTools at the clicked element) and **View Page Source** (a new tab next to the page), for websites only |
| Basics | Fullscreen video, printing, right-click menu (back, reload, copy, paste, open link in new tab, save image, view page source, inspect) |

The Download button on a video, and its menu (light theme):

![The Download button on a video](docs/video-button.png)
![The video download menu](docs/video-menu.png)

Memory on tabs, in the packaged app (dark theme):

![Tabs showing their memory use](docs/tab-memory.png)

### Keyboard shortcuts

Cmd on macOS, Ctrl on Windows.

| Action | Shortcut |
|---|---|
| New tab / close tab / reopen closed tab | T / W / Shift+T |
| Address bar | L |
| Reload | R (Shift+R ignores the cache) |
| Find in page | F (G / Shift+G, or F3, for next/previous) |
| Bookmark this page | D |
| Zoom in / out / reset | + / − / 0 |
| Go to tab 1–8 / last tab | 1–8 / 9 |
| Next / previous tab | Ctrl+Tab / Ctrl+Shift+Tab |
| History | Cmd+Y (macOS), Ctrl+H (Windows) |
| Downloads | Cmd+Shift+J (macOS), Ctrl+J (Windows) |
| Bookmarks manager / bookmarks bar | Shift+O / Shift+B |
| New window / private window | N / Shift+N |
| Back / forward | Cmd+[ and Cmd+] (macOS), Alt+← and Alt+→ (Windows) |
| Inspect (DevTools) | Cmd+Option+I (macOS); F12 or Ctrl+Shift+I (Windows); F12 also works on macOS |
| View Page Source | Cmd+Option+U (macOS), Ctrl+U (Windows) |

## Security model

- **Websites** run in their own session (`persist:web`) with `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false` and `webSecurity: true`. Their only preload script is the ad blocker's, which runs in the isolated preload world and exposes nothing to the page; see [Ad and tracker blocker](#ad-and-tracker-blocker).
- **The browser UI and TreeBrower's own pages** (new tab, history, bookmarks, downloads, settings, error pages) use a separate in-memory session. They are served from the `treebrower://` scheme, which exists only in that session, so websites cannot load or navigate to them. Their network requests are cancelled, and every response carries a strict Content Security Policy (`default-src 'none'; script-src 'self'; …`).
- **Every IPC message is checked in the main process.** The sender must be a registered TreeBrower view, the message must come from its main frame and from the expected `treebrower://<page>` origin, and the page's role must be allowed to use that channel. Every input is then validated against a schema. See `src/main/ipc.ts` and `src/main/ipc-handlers.ts`.
- **Permissions are denied by default.** Camera, microphone, location and notifications prompt the user. USB, HID and serial devices are always denied.
- **Certificate errors** stop the page from loading and show an error page with a warning icon and text. There is no way to bypass them.
- **Other apps:** links such as `mailto:` ask before opening another app. Dangerous schemes (`ms-msdt:`, `search-ms:`, `file:` and others) are never handed to the operating system.
- **Developer tools:** DevTools exist for website tabs only (`devTools` is on for web views and off for the browser UI and TreeBrower's own pages in release builds). They open in their own window when you choose Inspect, and closing them destroys them. A tab with DevTools open never sleeps.
- **View Page Source:** a `view-source:` address opens only when you ask for it (the menus, the shortcut, or typing it), and only for `http` and `https` pages. Pages cannot navigate to it, open it in a popup or redirect to it. `chrome:`, `devtools:` and `javascript:` addresses stay blocked.
- **Hardened release build:** the release Electron binary has its fuses set: RunAsNode, `NODE_OPTIONS` and `--inspect` are disabled; the app loads only from its own `app.asar`; and that archive's integrity is checked.
- **Privacy:** no client certificates are sent automatically, no crash reports or metrics are uploaded, and Chromium component updates are off.
- **Updates:** checks and downloads use their own in-memory session with no cookies or website data, send no user data and contain no GitHub token. Only the Settings page can use the update IPC, and none of its messages carries a URL or a file path. See [Updates](#updates).
- **No forced shortcuts:** site isolation and the sandbox stay on, and TreeBrower does not use `--single-process`.

## Ad and tracker blocker

TreeBrower blocks ads and trackers with [Ghostery's adblocker engine](https://github.com/ghostery/adblocker) (`@ghostery/adblocker`) and the EasyList, EasyPrivacy and uBlock Origin filter lists. It is on by default.

**What it does**

- **Network blocking:** ad and tracker scripts, frames, images and requests are cancelled before they leave the browser. Some are answered with a harmless stand-in (for example an empty script), as uBlock Origin does.
- **Empty ad spaces** are hidden with the lists' cosmetic filters.
- **Popups:** a popup is blocked if the page opened it without a click or key press in the last 5 seconds (Chromium uses the same window), or if its address matches the filters. A blank popup is checked again when it first navigates. Login and payment popups that open after a click keep working. A Cmd/Ctrl-click or middle-click on a link always opens the tab.
- **Shield button** in the toolbar:

  | State | Look |
  |---|---|
  | On | red shield and the number of items blocked on this page |
  | Off for this site | gray shield with a slash |
  | Turned off everywhere | gray shield with a slash |
  | Lists could not load | warning icon |

  Each state also has its own label for screen readers. Its panel has a switch for the current site and a link to the settings.
- **Settings → Ad blocker:** global on/off; "Ads only" or "Ads and trackers" mode; the list of allowed sites, with add and remove; when the lists were compiled; and an **Update now** button.

**How decisions are made**

- **By the page you are on:** the browser decides by the site of the top-level page, not by the domain of the ad request. The page itself is never blocked.
- **One switch covers a whole site:** a site is its registrable domain from the public suffix list, so turning blocking off on `news.example.co.uk` covers every `*.example.co.uk` page. Changing the switch reloads the page.
- **Private windows** use the blocker and the saved allowed sites. Sites you allow inside a private window are kept in memory only, and forgotten when the last private window closes.
- **Sleeping tabs** are protected when they wake, because blocking belongs to the website session, not to the tab.
- **The count** is kept in memory per tab and starts again on every page load. Nothing about blocked requests is stored.

**How it is built** (`src/main/adblock/`)

- **One engine**, in the main process, is shared by every normal and private website session. It is never attached to the browser UI session.
- **One request handler per session.** Electron keeps only one `webRequest` listener per event, so all request handling goes through `src/main/web-request.ts`, which runs each feature's handler in order.
- **The preload** (`src/preload/adblock.ts`) is Ghostery's cosmetic-filter script plus a user-activation signal. Main answers it only for a web tab's own main frame. It ignores the URL the page sends and uses the frame's real URL, checks and caps every message, and limits each page to 20 calls a second.
- **Startup:** the first window does not wait for the engine. The prebuilt engine loads next to it in about 16 ms. Website requests made before it is ready wait for it, for at most 3 seconds. If it cannot load, browsing continues without blocking and the shield shows the warning.

**Filter lists and updates**

- **Works offline from the first launch:** prebuilt engines are bundled (`resources/filters/`, made with `npm run filters`).
- **Updates:** a background update runs about 5 minutes after startup, at most once a day.
  - Downloads use HTTPS only, through a separate in-memory session with no cookies, no cache and no referrer, and the user agent `TreeBrower`. No user data is sent.
  - The lists are compiled in a utility process, so the main process is never blocked.
  - The new engine is checked: format version, checksum, enough filters, known ad scripts blocked, and an ordinary script allowed.
  - It is then written to a temporary file, flushed and renamed into place, and only then used.
  - If any step fails, the working lists are kept.
- **Saved engine:** it lives in the user data folder (`adblock/engine-<mode>.bin`), so later launches load it without parsing lists. If it is damaged or from another library version, the bundled engine is used, and the bad file is deleted.

| List | Mode | License |
|---|---|---|
| EasyList | both | GPLv3 or CC BY-SA 3.0 (dual) |
| uBlock filters, badware, quick fixes, resource abuse, unbreak | both | GPLv3 |
| EasyPrivacy | Ads and trackers | GPLv3 or CC BY-SA 3.0 (dual) |
| uBlock filters – Privacy | Ads and trackers | GPLv3 |

The lists come from Ghostery's mirror (`raw.githubusercontent.com/ghostery/adblocker/…/assets`), the set the library is tested with. Peter Lowe's list, part of the library's default set, is not used.

## Updates

TreeBrower checks this repository's [GitHub releases](https://github.com/sekliheng/TreeBrower/releases) for a newer version. It never installs anything on its own.

- **Where:** *Settings → About TreeBrower* has a **Check for updates** button. **Check for Updates…** in the app menu (macOS) and in the toolbar menu opens that section and starts a check.
- **Quiet check:** once a day, a few minutes after startup, unless *Check automatically* is turned off. A quiet check never shows an error. When it finds an update, the menu button gets a small red dot with the label **Update**, and nothing pops up.
- **What a check does:** it asks `https://api.github.com/repos/sekliheng/TreeBrower/releases/latest` (15-second timeout) and compares the release tag with the running version as numbers (`1.10.0` is newer than `1.9.0`). Drafts, pre-releases, the same version and older versions are never offered.
- **Which file:**

  | Computer | Installer |
  |---|---|
  | Windows (x64, and x64 on Windows on Arm) | `TreeBrower-<version>-win-x64.exe` |
  | Mac with Apple Silicon (also the Intel build running under Rosetta) | `TreeBrower-<version>-mac-arm64.dmg` |
  | Intel Mac | `TreeBrower-<version>-mac-x64.dmg` |

- **Download:** only after you click **Download update**. The file streams to an `updates` folder in TreeBrower's profile. Only HTTPS addresses of this repository's release files are accepted, and redirects only to `github.com`, `release-assets.githubusercontent.com` or `objects.githubusercontent.com`.
- **Verification:** the file must have the exact size and SHA-256 that the GitHub API lists for it (the asset's `digest`). If the digest is missing, nothing is downloaded. If the size or digest is wrong, the file is deleted, never opened, and the page links to the releases page. The file is checked again right before it is opened.
- **Downloaded files are marked like browser downloads**, with the macOS quarantine flag or the Windows "Mark of the Web", so Gatekeeper and SmartScreen check them. TreeBrower never removes those marks.
- **Install on Windows:** **Restart and install** saves your tabs, starts the installer and quits. Your tabs come back when TreeBrower starts again.
- **Install on macOS:** builds are ad-hoc signed, so TreeBrower can't replace itself reliably. **Open installer** opens the disk image. Quit TreeBrower, drag the new TreeBrower into *Applications*, choose *Replace*, and open it again. Your tabs are restored.
- **Running downloads:** if normal downloads are still running, TreeBrower asks before it installs, because quitting stops them.
- **Cleanup:** update files are deleted the next time TreeBrower starts.
- **Errors** say what happened (offline, GitHub's rate limit, no installer for this computer, failed download, failed verification), with **Try again** and a link to the releases page.
- **Cost:** the network and verification code is a separate file (`dist/main/app-update.js`), loaded on the first check, not at startup.

## Downloads, videos and torrents

`treebrower://downloads/` has two tabs, **Download Manager** and **Torrents**, each with a count of active items. `#manager` and `#torrents` open a tab directly, and the page remembers the last one. The toolbar's downloads button shows the progress and speed of both together.

### Download manager

- **Multi-part downloads.** A download over 10 MB from a server that really supports ranges (a correct `206`, a matching `Content-Range`, a known size, and a strong ETag or a Last-Modified date) gets a short trial with 4 parts. TreeBrower takes it over from Chromium only if the parts are faster, and cancels Chromium's download only after the hand-off worked, so one-time links keep working. It adds parts while the speed improves, up to 6 per server, and splits the largest remaining part when one finishes.
- Every part request sends `If-Range`. If the file changed on the server, the download starts over and says so. A `429` or `503` lowers the number of parts and waits before retrying.
- Small files, `POST` downloads, `blob:` and `data:` links, and servers without real range support stay with Chromium's own downloader. Chromium's `ParallelDownloading` stays off: its partial files could not be resumed correctly after a restart (see BENCHMARKS.md).
- Parts are written in place into one temporary file, with a small fixed buffer, and the exact position of every part is saved, so a resume after a crash or a restart is exact. The file gets its name only when it is complete and the right size. No file data passes through IPC.
- Downloads use the page's own session, so logins, cookies and the referrer work; after a redirect to another site, no cookies or login headers are sent.

### Video downloads

- The button shows on hover, on keyboard focus, for 3 seconds when playback starts, and in fullscreen, at the top corner of the video. It is drawn by an isolated preload in a closed shadow root, counts only real clicks, and only opens TreeBrower's menu: a page can never start a download.
- Videos are found from response types and addresses in the one shared request handler, never by reading the video data, and matched to the `<video>` elements of the same frame. A `blob:` video uses the playlist of its own frame; when that is uncertain, the toolbar menu lists every option.
- HLS and DASH downloads fetch 4 segments at a time, retry failed ones, follow the same queue and speed limits, and resume from the segments on disk. Video and audio are joined into one MP4 or WebM **without re-encoding** by [Mediabunny](https://mediabunny.dev/) in a utility process that closes when done.
- **No button** for DRM or encrypted streams, live streams that are still running, tiny or silent looping videos, and services whose terms forbid downloading (YouTube, Netflix, Spotify and others, in one small list that includes their embedded players). TreeBrower never copies decrypted video, records the screen, or works around logins, paywalls or expiring links.
- Settings: **Show download button on videos** (on by default) and **Hide button on this site**.

### Torrents

- The engine is [rqbit](https://github.com/ikatson/rqbit) 9.1.0 (Apache-2.0), a separate program written in Rust. It is built from its pinned source release (`scripts/build-rqbit.mjs` checks the crate's SHA-256) and ships next to the app, outside the `asar`. TreeBrower never downloads programs while it runs.
- The helper starts only while a torrent downloads, seeds or is being looked up, and stops 10 seconds after the last one. After a crash it is started again (at most 3 times in 2 minutes). It never keeps running after TreeBrower quits; one left behind by a crash is stopped at the next launch.
- Its API listens on `127.0.0.1` only, on a new port each launch, and needs a password made for that launch and passed in its environment, never on the command line. The downloads page never sees it. Website requests to the helper's port are refused inside TreeBrower. Its web UI is not built in.
- **Nothing starts on its own.** A magnet link (from a website, the address bar or the system) or a `.torrent` file (from a download, **Open .torrent file…**, or dropped on the page) first shows its name, total size, files with checkboxes, the folder and the free space.
- File names are untrusted: absolute paths, `..`, separators, links, characters Windows does not allow, reserved Windows names and names that differ only in case are refused. A `.torrent` file may be 10 MB and 10,000 files at most.
- DHT, peer exchange, trackers, TCP and local peer discovery; UPnP port mapping with a switch. 60 peer connections per torrent: measured against 30 and 128 (BENCHMARKS.md). Pieces are verified, and a restart resumes without checking the whole download again.
- Upload is limited to 1 MB/s by default so it does not choke downloads or browsing. Seeding stops at a ratio of 1.0 by default; Settings can stop it when the download finishes, at another ratio, or keep seeding.
- Torrents marked **private** use only their trackers: no DHT, peer exchange or local discovery.
- The first time, TreeBrower explains that other peers see your IP address, that torrents also upload, and that you should only download content you have the right to. There is no torrent search and there are no links to torrent sites.
- **Settings → Torrents → Make TreeBrower the magnet link app.** TreeBrower never makes this change on its own.

### Files from the internet

Every finished download keeps the system's "from the internet" mark: the `com.apple.quarantine` attribute on macOS, and the Zone.Identifier stream (Mark of the Web) on Windows. This includes videos and torrent files. Downloaded files never open on their own, and TreeBrower asks before opening a program.

### Private windows

Downloads and torrents from a private window are not kept in any list after the last private window closes; the files stay on disk. Private-window torrents use a second helper that keeps nothing on disk, stop when the last private window closes, and come with a reminder that torrents are not anonymous.

## Memory and speed

- **Sleeping tabs.** After 10 minutes in the background (configurable), a tab saves its URL, title, favicon, scroll position and navigation history (including Chromium's page state), then its `webContents` is closed so the renderer's memory is freed. Clicking the tab restores it.
- **What never sleeps:** the active tab, pinned tabs, tabs playing audio or using the camera or microphone, tabs with a download running, tabs with DevTools open, and tabs holding unsent form input.
- **Low memory:** when free memory falls below 10% of the total (or below 400 MB, whichever is larger), the least recently used eligible tabs sleep first.
- **Lazy session restore:** only the active tab is created at startup; the others are created when you click them.
- **Pages on demand:** the history, bookmarks, downloads and settings pages exist only while their tab is open. Long lists are virtualized.
- **Database:** SQLite through Node's built-in `node:sqlite`. History writes are batched into one transaction about every 1.5 seconds, and tables are indexed.
- **Memory on tabs.** One timer for all windows reads `app.getAppMetrics()` every 5 seconds, only while the setting is on and a window is visible (not minimized or hidden). A tab's number is the sum of the distinct processes its main frame and subframes run in (`osProcessId`), since embedded sites can run in their own processes. When tabs share a process, each shows the whole process and the tooltip says "shared with N other tabs"; the total in Settings counts every process once and is never a sum of tab numbers. Only labels that would read differently are sent to the UI. Sleeping tabs show no number. The numbers are `privateBytes` on Windows and `workingSetSize` on macOS, so they can differ a little from Task Manager and Activity Monitor, which count shared memory in their own ways.
- **Downloads** go straight to disk, through Chromium or through TreeBrower's multi-part engine; no file data passes through IPC. The download, video and torrent code loads only when it is first needed. The downloads page updates at most twice a second, and only while it can be seen; database writes are batched.
- **Lean UI:** address-bar suggestions are debounced. The browser UI uses system fonts and plain HTML, CSS and TypeScript, with no UI framework. Only the English locales ship.

Real measurements are in [BENCHMARKS.md](BENCHMARKS.md).

## Project layout

```
src/
  main/         Electron main process
    main.ts             startup, sessions, single-instance lock, quit handling
    window.ts           one browser window: BaseWindow + UI view + active tab view + overlay
    tab.ts              one tab: WebContentsView lifecycle, navigation, sleep/wake, errors
    sleep-manager.ts    idle and low-memory tab sleeping
    session-store.ts    session.json (atomic writes, crash-safe)
    ipc.ts              sender-checked IPC; ipc-handlers.ts lists every channel
    security.ts         navigation guards, external protocols, certificate handling
    permissions.ts      per-site permission prompts and storage
    downloads.ts        download manager: Chromium downloads, the queue, limits, schedule, quit handling
    dl/                 multi-part engine (built as download-engine.js, loaded on use), video plans,
                        segment downloads, track joining (video-worker.js, a utility process)
    video/              video detection and the Download button's menu
    torrent/            service.ts (always loaded, small), manager.ts and helper.ts (built as
                        torrent-engine.js, loaded on use): the rqbit helper, queue and seeding
    protocol.ts         treebrower:// scheme with CSP headers
    overlay.ts          popup view for suggestions, permission prompts, bookmark editor, shield panel
    web-request.ts      the single webRequest pipeline per website session
    adblock/            ad blocker: engine and decisions (adblock.ts), lists and checks (lists.ts),
                        updates (updater.ts, update-worker.ts), preload message checks (messages.ts)
    update/             app updates: controller.ts (state, daily check, install; always loaded),
                        runtime.ts (GitHub check, download, SHA-256; built as app-update.js, loaded on use)
    menu.ts, shortcuts.ts, commands.ts, omnibox.ts, favicon.ts, settings.ts
    db/                 SQLite schema, batched writes, history/bookmarks/settings stores
    test-hooks.ts       benchmark mode and development-only test hooks
  shared/       pure code used by main, renderer and tests (URL parsing, sleep rules, session format,
                update rules: versions, installer choice, URL checks)
  preload/      ui.ts (browser UI and overlay), page.ts (internal pages); fixed channel lists;
                adblock.ts (cosmetic filtering for web pages; exposes nothing),
                video.ts (the Download button on videos; exposes nothing)
  renderer/     ui/ (tab strip + toolbar), overlay/, pages/ (internal pages), shared/ (theme.css, icons)
test/
  unit/         node:test – URL parsing, history, session restore, tab sleep rules, ad blocker, updates
  electron/     integration tests inside the real app, including the 50-tab leak test
resources/filters/  prebuilt ad blocker engines bundled with the app, and the list versions
resources/rqbit/    license notices for the torrent helper and the Rust crates in it
scripts/        build.mjs (esbuild), bench.mjs (benchmarks against the packaged app),
                build-filters.ts (rebuilds resources/filters),
                build-rqbit.mjs (builds the torrent helper from its pinned source),
                rqbit-notices.mjs (writes resources/rqbit/THIRD-PARTY-NOTICES.txt)
build/          app icons and logo (used as-is)
```

### Runtime dependencies

SQLite comes with Electron, through `node:sqlite`. The npm runtime dependencies are bundled into `dist/` by esbuild, so no `node_modules` folder ships:

| Package | Why |
|---|---|
| `@ghostery/adblocker` (MPL-2.0) | The filter engine: parses the lists, matches requests, gives cosmetic filters |
| `@ghostery/adblocker-electron-preload` (MPL-2.0) | Its cosmetic-filter script for web pages |
| `tldts-experimental` (MIT) | Public suffix list, for the per-site switch (the engine uses it too) |
| `mediabunny` (MPL-2.0) | Joins downloaded video and audio tracks into one MP4 or WebM without re-encoding; only in the video utility process |

One program ships next to the app:

| Program | Why |
|---|---|
| `rqbit` 9.1.0 (Apache-2.0) | The torrent engine. Built from its pinned crate by `scripts/build-rqbit.mjs` without its web UI, Postgres or Prometheus features. Its own license and those of the 343 Rust crates in it are in `rqbit/THIRD-PARTY-NOTICES.txt` next to the app |

`@ghostery/adblocker-electron` is not used. Its session helper replaces any other `webRequest` listener and registers IPC handlers that do not check the sender. It also finds its preload in `node_modules` at run time, which a bundled app does not have. TreeBrower uses the engine and preload packages it is built from, behind its own checked handlers.

Development dependencies are only `electron`, `electron-builder`, `esbuild`, `typescript` and `@types/node`.

## Setup and development

Requirements: Node.js 22 or newer, npm, macOS or Windows, and [Rust](https://rustup.rs/) (stable) to build the torrent helper.

```sh
git clone https://github.com/sekliheng/TreeBrower.git
cd TreeBrower
npm ci
node scripts/build-rqbit.mjs   # the torrent helper, into build-cache/ (once; about a minute)
npm run dev        # development build (source maps) and start
npm start          # release (minified) build and start
```

Websites get DevTools through **Inspect**. The browser UI and TreeBrower's own pages have them off in release builds; for debugging those in a development build only, run `npm run build:dev` and then start Electron with `TB_DEVTOOLS=1 npx electron .`.

### Tests

```sh
npm test               # typecheck, unit tests, release build, Electron integration tests
npm run test:unit      # fast: URL parsing, history, session restore, sleep rules, update rules
npm run test:electron  # inside Electron: security, tabs, history, downloads, restore after
                       # kill -9, sleeping tabs, the 50-tab leak test, permissions,
                       # private windows, certificate errors, the ad blocker, updates,
                       # typing focus, the download manager, video downloads, torrents
```

The integration tests start local HTTP and HTTPS servers and need no internet connection. `npm run test:electron` runs them through `test/electron/launch.cjs`, which fails the run unless every test reported a result and none failed (a test that ends the app early cannot make a run pass).

- **Ad blocker tests** map real ad network hostnames and test sites to a local server, so the real bundled filter lists apply. They cover:
  - blocking, cosmetic hiding, both modes and the global switch;
  - the per-site switch across subdomains under `co.uk`;
  - private windows and sleeping tabs;
  - popup rules and the shield panel;
  - the first page at startup;
  - offline first launch;
  - a damaged or wrong-version saved engine;
  - failed, invalid and good updates.
- **Update tests** use a local mock of the GitHub API and release downloads (`test/electron/updateserver.cjs`). Only development runs can be pointed at it; a packaged app ignores those settings. They cover:
  - newer, same, older, draft and pre-release versions (and `1.10.0` against `1.9.0` in the unit tests);
  - the installer for each system, including Rosetta, checked against the real v1.1.0 file names;
  - download, verification, the quarantine or Mark-of-the-Web flag, the running-downloads warning and install;
  - offline, rate limit, bad answers, no installer, redirects away from GitHub, a cancelled download, wrong size, and wrong or missing digest;
  - quiet daily checks, "Later", Settings states and plain-text notes;
  - deleting old update files at startup;
  - that websites and other TreeBrower pages cannot use the update IPC.
- **Download manager tests** use a local server with ranges, no ranges, wrong ranges, a changed file, expired links, redirects, login cookies, a slow server, `429`, a full disk, a crash and a restart, and check the SHA-256 of every finished file.
- **Video tests** use our own sample videos (MP4, WebM, HLS with sound in the video and with separate audio, DASH with several qualities), in iframes, several on a page, in fullscreen and on pages that change without reloading; failed segments, resume, restart, expired links; and check that finished files play to the end with sound in sync. Encrypted, live and blocked-service videos show no button, and fake clicks do nothing.
- **Torrent tests** use a local tracker and seeders (`test/electron/torrentserver.cjs`, our own sample files): .torrent files, magnet links, a downloaded .torrent file, file choice, pause, restart (with fast resume on macOS, a check of the pieces on disk on Windows), bad pieces, unsafe paths, a helper crash, the seeding rule, the private flag, the queue, private windows, quitting, and that websites reach neither the helper nor the torrent IPC. The helper runs there without DHT, local discovery or UPnP.
- **Typing focus tests** type a sentence key by key into the address bar, the new tab page and website fields while pages load; they take the keyboard, so they run on CI or with `TB_FOCUS_TESTS=1`.
- **Popup tests** can't move a real mouse in a hidden test window, so they send the click through the browser's input path and press the button from script.

### Ad blocker manual checklist

Run these on a packaged build. Check that the shield count changes and that nothing on the page breaks.

- [ ] **News site** (for example theguardian.com, cnn.com): ads gone, no large empty gaps, article and images load, the count goes up. Turn the site off in the shield: the page reloads with ads, and the shield is gray with a slash.
- [ ] **YouTube:** home page and video playback work; seeking and fullscreen work.
- [ ] **Google login** (accounts.google.com, or "Sign in with Google" on another site): the sign-in popup opens after the click and the login completes.
- [ ] **Shopping checkout** (for example a store with PayPal or Stripe): the cart works, the payment popup or frame opens after the click, and the payment page loads.
- [ ] **Online video** (for example vimeo.com, a news video): plays and goes fullscreen; pre-roll ads are skipped or blocked.
- [ ] **Private window:** blocking works. Allowing a site there is forgotten after closing all private windows.
- [ ] **Settings → Ad blocker:** switch modes, add and remove an allowed site, **Update now** (shows the time, or a failure with the reason).

### Updates manual checklist

- [ ] **Windows:** install an older version, choose **Restart and install**, finish the installer, and check that TreeBrower reopens with its tabs.
- [ ] **macOS:** choose **Open installer**, quit TreeBrower, drag it into Applications, choose *Replace*, and confirm the new version under *Settings → About TreeBrower*.
- [ ] Turn the network off and click **Check for updates**: the offline message and **Try again** appear.

### Downloads, videos and torrents manual checklist

- [ ] **YouTube** still plays normally, with no Download button (its terms forbid downloading).
- [ ] **A large file** (for example a Linux image from its official mirror): the details show several parts; pause, quit, start again and resume; the SHA-256 matches the published one.
- [ ] **A video** on a site that allows downloads: the button appears on hover and in fullscreen, the menu lists the qualities, and the file plays.
- [ ] **A torrent** (for example the official Debian netinst torrent): the preview lists the file; it downloads, its SHA-256 matches Debian's, and seeding stops at ratio 1.0.
- [ ] **Settings → Torrents → Make TreeBrower the magnet link app**, then open a magnet link from another app.

### Benchmarks

```sh
npm run dist:mac      # or dist:win
npm run bench         # runs the packaged app several times and prints real numbers
```

## Building installers

```sh
node scripts/build-rqbit.mjs --arch arm64 && node scripts/build-rqbit.mjs --arch x64   # macOS
node scripts/build-rqbit.mjs --arch x64                                                # Windows
npm run dist:mac   # release/TreeBrower-<version>-mac-arm64.dmg and -mac-x64.dmg
npm run dist:win   # release/TreeBrower-<version>-win-x64.exe (build on Windows)
```

The torrent helper for each architecture must be built first; electron-builder copies it from `build-cache/rqbit/<platform>-<arch>/` into the app, where it is signed with the app. To move to a newer rqbit, change `RQBIT_VERSION` and `RQBIT_CRATE_SHA256` in `scripts/build-rqbit.mjs` (the SHA-256 is the `cksum` in the crates.io index), rebuild, run `node scripts/rqbit-notices.mjs`, and run the torrent tests.

The GitHub Actions workflow (`.github/workflows/build.yml`) builds each installer on its own operating system: macOS on `macos-latest`, Windows on `windows-latest`. Each job typechecks, runs the unit and integration tests, packages the app, benchmarks the packaged app and uploads the installers.

Pushing a tag like `v1.0.1` publishes a GitHub release (its text comes from `RELEASE_NOTES.md`) with both installers and the benchmark results:

```sh
npm version patch
git push --follow-tags
```

## Code signing

Without certificates, the workflow builds ad-hoc signed macOS apps and unsigned Windows installers. To sign, add these repository secrets (*Settings → Secrets and variables → Actions*):

| Secret | Used for |
|---|---|
| `MAC_CSC_LINK` | Base64 of your *Developer ID Application* `.p12` certificate |
| `MAC_CSC_KEY_PASSWORD` | Password of that `.p12` |
| `MAC_SIGN_IDENTITY` | Certificate name, e.g. `Developer ID Application: Your Name (TEAMID)` |
| `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | Notarization with Apple |
| `WIN_CSC_LINK` | Base64 of your Windows code-signing `.pfx` |
| `WIN_CSC_KEY_PASSWORD` | Password of that `.pfx` |

When `MAC_CSC_LINK` is set, the macOS job signs with your Developer ID, turns on the hardened runtime (entitlements are in `build/entitlements.mac.plist`) and notarizes. When `WIN_CSC_LINK` is set, electron-builder signs the Windows installer.

To make the base64 value on macOS: `base64 -i certificate.p12 | pbcopy`.

## Updating Electron for security fixes

Chromium security fixes reach TreeBrower through Electron releases, so update often:

1. Check the latest stable release and its notes at <https://releases.electronjs.org> (or `npm view electron version`).
2. Update: `npm install --save-dev --save-exact electron@<version>`. For a new major version, read the [breaking changes](https://www.electronjs.org/docs/latest/breaking-changes) first.
3. Run `npm test`. It covers the security settings, IPC checks, navigation guards and certificate handling.
4. Run `npm run dist:mac` (or `dist:win`) and `npm run bench` to confirm that packaging, fuses and memory use are still fine.
5. Commit, then tag a release (`npm version patch && git push --follow-tags`).

Also keep electron-builder current (`npm install --save-dev --save-exact electron-builder@latest`), because it applies the fuses and signing.

## Known limitations

- **Permission status:** Electron's permission check is yes/no only, so a site that has not asked yet reads a permission as "denied" instead of "prompt" (for example `Notification.permission`). Requests made with `getUserMedia`, geolocation or `Notification.requestPermission()` still show the TreeBrower prompt.
- **Clearing site data:** cookies, site data and cache can only be cleared for all time, not by time range. History and the download list can be cleared by range.
- **Tabs in multiple windows:** tabs cannot be dragged from one window into another.
- **HTTP authentication:** sites that need HTTP Basic or Digest authentication are not supported; the login request is cancelled.
- **Ad blocker:**
  - **No popup filters:** Ghostery's engine has no `$popup` filter type. Popups are matched the way an ad frame at the same address would be, so a few list-specific popup rules are not applied. An ad you deliberately click opens if its address is not on the lists.
  - **No HTML filtering:** response bodies cannot be rewritten in Electron, so `##^` HTML filters are not used.
  - **Cosmetic filters apply to the top frame only**, as in Ghostery's Electron integration. Ad frames are blocked at the network level instead.
  - **Assistive technology in cross-site frames:** clicks and key presses always count as user activation, also through screen readers in the top frame. An action made only through assistive technology inside a cross-site frame might not, so a popup from it can be blocked. Turning the site off in the shield fixes it.
  - **Counter after a download link:** a download link resets the counter like a new page does.
  - **Proxy settings:** updates use the system proxy through Electron's network stack, but proxy authentication is not supported (as for websites).
- **Updates:**
  - **macOS updates are manual:** ad-hoc signed builds can't replace themselves reliably, so you replace the app in *Applications* yourself. Because the disk image is marked as downloaded, macOS may ask you to confirm opening the new version the first time.
  - **Windows installer runs with its own window:** **Restart and install** starts the normal installer (not a silent install), and SmartScreen can show its usual prompt for unsigned installers.
  - **Rate limit:** the GitHub API allows 60 anonymous requests an hour per IP address. People sharing one address (an office, a VPN) can reach it; the error says when to try again.
  - **Mark of the Web:** Windows only stores it on NTFS drives. If it can't be written, the update stops with a clear error instead of opening an unmarked installer.
- **Memory on tabs:** tabs of the same site that share a process each show that process's whole value (the tooltip says so), because one process's memory cannot be split between tabs. The figures are `privateBytes` (Windows) and `workingSetSize` (macOS) and differ a little from Task Manager and Activity Monitor.
- **Downloads:**
  - Electron does not report why Chromium stopped a download, so TreeBrower checks the folder and the free disk space when it happens; any other reason is shown as a network or server problem.
  - Resuming after a restart needs the server to support range requests with an ETag or Last-Modified date. Otherwise the download starts over, and the list says so.
  - A partial file is kept across a restart with a hard link. On drives without hard links (some network drives), the download starts over.
  - Chromium's ParallelDownloading is off; see BENCHMARKS.md for why.
  - Multi-part downloads are only tried for files over 10 MB, and only kept when the short trial is faster; on fast servers that already fill the connection, a download stays with Chromium.
  - Speed limits hold on average, not within every second: a paused connection still receives what fits in its network buffer (about 2 MB), which arrives at once when it resumes. A limited multi-part download therefore uses only as many connections as the limit needs.
  - On Windows, when a download moves to parts, the bytes Chromium already wrote are copied (Chromium keeps its file locked there); elsewhere a hard link keeps them without copying.
- **Video downloads:**
  - Only direct files and HLS/DASH without encryption. Most large video services use DRM or forbid downloading, so they show no button (by design).
  - A size marked "about" is an estimate from the playlist's bit rate until the download ends.
  - A video whose playlist addresses expire quickly can fail if it waits in the queue too long; start it again from its page.
- **Torrents:**
  - **uTP is off:** rqbit 9.1.0 marks its uTP support as experimental, so the helper uses TCP only. Peers that accept only uTP cannot connect.
  - **Fast resume** uses rqbit's `--fastresume`, which rqbit still labels experimental. If its saved state does not match the files, rqbit checks the pieces again. rqbit saves which pieces it has every 16 MiB and when it stops, so after the helper crashes, up to 16 MiB per torrent is downloaded again.
  - **On Windows there is no fast resume:** the helper cannot be stopped cleanly there, so its saved state could be behind. After a restart rqbit checks the pieces already on disk instead, which takes a while for large torrents; nothing is downloaded twice.
  - **Seeding stops when TreeBrower quits** and starts again at the next launch. TreeBrower does not run in the background.
  - **Private-window torrents** stop when the last private window closes, and a later resume of such a torrent is not possible (nothing about it is kept).
  - **Removed torrents' partial pieces:** with only some files chosen, rqbit may write parts of neighbouring files that share a piece; **Remove and delete files** deletes only the chosen files, so such a partial neighbour can stay in the folder.
  - **The magnet link app on macOS** comes from Launch Services; if no other app handles magnet links, macOS may offer TreeBrower for them even before you choose it in Settings.
- **View Page Source:** in a restored or woken tab, only the current page stays a source view; earlier back/forward entries return to the page itself.
- **Shared memory counting:** memory totals from `app.getAppMetrics()` add up each process's working set. On macOS that counts shared system frameworks once per process. See BENCHMARKS.md.

## License

No license has been chosen for TreeBrower yet; all rights are reserved by the author. Bundled third-party software keeps its own licenses:

- **Electron** (MIT; `LICENSE.electron.txt` in the app) and **Chromium** (`LICENSES.chromium.html` in the app).
- **Ad blocker libraries:**
  - `@ghostery/adblocker`, `@ghostery/adblocker-electron-preload`, `@ghostery/adblocker-extended-selectors`, `@ghostery/url-parser` and `@remusao/*` are under the **Mozilla Public License 2.0**.
  - `tldts-experimental` is under the **MIT** license.
  - MPL-2.0 is a file-level license: those files stay under the MPL, and their source code is available from npm and <https://github.com/ghostery/adblocker>.
- **Filter lists** compiled into `resources/filters/*.bin`:
  - EasyList and EasyPrivacy are dual licensed under **GPLv3** and **CC BY-SA 3.0** (<https://easylist.to/pages/licence.html>).
  - uBlock Origin's lists are **GPLv3** (<https://github.com/uBlockOrigin/uAssets>).
  - The lists' sources and versions are recorded in `resources/filters/filters.json`.

- **Mediabunny** (MPL-2.0) joins video tracks in the video utility process; source: <https://github.com/Vanilagy/mediabunny>.
- **rqbit** (Apache-2.0), the torrent helper, and the Rust crates compiled into it (mostly MIT and Apache-2.0; also ISC, BSD, Zlib, Unicode-3.0 and MPL-2.0 for `option-ext`): `rqbit/THIRD-PARTY-NOTICES.txt` next to the app lists each crate, its version, license and license text. Source: <https://github.com/ikatson/rqbit>.

`npm run build` writes `dist/THIRD-PARTY-NOTICES.txt`, which ships inside the app. It lists every bundled package, where to get its source, and its license text, plus the filter-list notices.

If you publish TreeBrower under a license of your own, check that it is compatible with shipping these GPL and CC BY-SA filter lists.

<p align="center"><img src="build/logo-mark.svg" width="96" alt="TreeBrower logo"></p>

# TreeBrower

A small, fast desktop web browser for macOS and Windows. It runs on the Chromium engine (through Electron) and puts security, low memory use and speed first.

- One tab row, one toolbar row, red accents on calm neutral surfaces, light and dark themes
- Tabs that go to sleep in the background and wake with their scroll position and back history
- No accounts, sync, extensions, telemetry, AI features or developer tools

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
| Downloads | Progress, pause, resume, cancel, open file, show in folder |
| Find and zoom | Find in page; zoom is remembered per site |
| Private windows | In-memory session; nothing is written to disk except files you download |
| Session restore | Tabs come back after quit or crash; only the active tab loads at startup |
| Settings | Search engine, homepage, light/dark/system theme, download folder, tab sleep time, clear browsing data |
| Site permissions | Camera, microphone, location and notifications are asked for per site, and the answer is remembered |
| Basics | Fullscreen video, printing, right-click menu (back, reload, copy, paste, open link in new tab, save image) |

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

## Security model

- **Websites** run in their own session (`persist:web`) with `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false` and `webSecurity: true`. They have no preload script, so there is no IPC bridge for them to reach.
- **The browser UI and TreeBrower's own pages** (new tab, history, bookmarks, downloads, settings, error pages) use a separate in-memory session. They are served from the `treebrower://` scheme, which exists only in that session, so websites cannot load or navigate to them. Their network requests are cancelled, and every response carries a strict Content Security Policy (`default-src 'none'; script-src 'self'; …`).
- **Every IPC message is checked in the main process.** The sender must be a registered TreeBrower view, the message must come from its main frame and from the expected `treebrower://<page>` origin, and the page's role must be allowed to use that channel. Every input is then validated against a schema. See `src/main/ipc.ts` and `src/main/ipc-handlers.ts`.
- **Permissions are denied by default.** Camera, microphone, location and notifications prompt the user. USB, HID and serial devices are always denied.
- **Certificate errors** stop the page from loading and show an error page with a warning icon and text. There is no way to bypass them.
- **Other apps:** links such as `mailto:` ask before opening another app. Dangerous schemes (`ms-msdt:`, `search-ms:`, `file:` and others) are never handed to the operating system.
- **Developer tools:** `view-source:`, `chrome:`, `devtools:` and `javascript:` addresses are blocked. DevTools are disabled (`devTools: false`), and their shortcuts do nothing.
- **Hardened release build:** the release Electron binary has its fuses set: RunAsNode, `NODE_OPTIONS` and `--inspect` are disabled; the app loads only from its own `app.asar`; and that archive's integrity is checked.
- **Privacy:** no client certificates are sent automatically, no crash reports or metrics are uploaded, and Chromium component updates are off.
- **No forced shortcuts:** site isolation and the sandbox stay on, and TreeBrower does not use `--single-process`.

## Memory and speed

- **Sleeping tabs.** After 10 minutes in the background (configurable), a tab saves its URL, title, favicon, scroll position and navigation history (including Chromium's page state), then its `webContents` is closed so the renderer's memory is freed. Clicking the tab restores it.
- **What never sleeps:** the active tab, pinned tabs, tabs playing audio or using the camera or microphone, tabs with a download running, and tabs holding unsent form input.
- **Low memory:** when free memory falls below 10% of the total (or below 400 MB, whichever is larger), the least recently used eligible tabs sleep first.
- **Lazy session restore:** only the active tab is created at startup; the others are created when you click them.
- **Pages on demand:** the history, bookmarks, downloads and settings pages exist only while their tab is open. Long lists are virtualized.
- **Database:** SQLite through Node's built-in `node:sqlite`. History writes are batched into one transaction about every 1.5 seconds, and tables are indexed.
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
    downloads.ts        download manager
    protocol.ts         treebrower:// scheme with CSP headers
    overlay.ts          popup view for suggestions, permission prompts, bookmark editor
    menu.ts, shortcuts.ts, commands.ts, omnibox.ts, favicon.ts, settings.ts
    db/                 SQLite schema, batched writes, history/bookmarks/settings stores
    test-hooks.ts       benchmark mode and development-only test hooks
  shared/       pure code used by main, renderer and tests (URL parsing, sleep rules, session format)
  preload/      ui.ts (browser UI and overlay), page.ts (internal pages); fixed channel lists
  renderer/     ui/ (tab strip + toolbar), overlay/, pages/ (internal pages), shared/ (theme.css, icons)
test/
  unit/         node:test – URL parsing, history, session restore, tab sleep rules
  electron/     integration tests inside the real app, including the 50-tab leak test
scripts/        build.mjs (esbuild), bench.mjs (benchmarks against the packaged app)
build/          app icons and logo (used as-is)
```

### Runtime dependencies

None. Everything comes with Electron (including SQLite, through `node:sqlite`). Development dependencies are only `electron`, `electron-builder`, `esbuild`, `typescript` and `@types/node`.

## Setup and development

Requirements: Node.js 22 or newer, npm, and macOS or Windows.

```sh
git clone https://github.com/sekliheng/TreeBrower.git
cd TreeBrower
npm ci
npm run dev        # development build (source maps) and start
npm start          # release (minified) build and start
```

DevTools are compiled out of release builds. For debugging the browser UI in a development build only, run `npm run build:dev` and then start Electron with `TB_DEVTOOLS=1 npx electron .`.

### Tests

```sh
npm test               # typecheck, unit tests, release build, Electron integration tests
npm run test:unit      # fast: URL parsing, history, session restore, sleep rules
npm run test:electron  # inside Electron: security, tabs, history, downloads, restore after
                       # kill -9, sleeping tabs, the 50-tab leak test, permissions,
                       # private windows, certificate errors
```

The integration tests start local HTTP and HTTPS servers and need no internet connection.

### Benchmarks

```sh
npm run dist:mac      # or dist:win
npm run bench         # runs the packaged app several times and prints real numbers
```

## Building installers

```sh
npm run dist:mac   # release/TreeBrower-<version>-mac-arm64.dmg and -mac-x64.dmg
npm run dist:win   # release/TreeBrower-<version>-win-x64.exe (build on Windows)
```

The GitHub Actions workflow (`.github/workflows/build.yml`) builds each installer on its own operating system: macOS on `macos-latest`, Windows on `windows-latest`. Each job typechecks, runs the unit and integration tests, packages the app, benchmarks the packaged app and uploads the installers.

Pushing a tag like `v1.0.1` publishes a GitHub release with both installers and the benchmark results:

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
- **Shared memory counting:** memory totals from `app.getAppMetrics()` add up each process's working set. On macOS that counts shared system frameworks once per process. See BENCHMARKS.md.

## License

No license has been chosen for TreeBrower yet; all rights are reserved by the author. Bundled third-party software keeps its own licenses: Electron (MIT; `LICENSE.electron.txt` in the app) and Chromium (`LICENSES.chromium.html` in the app).

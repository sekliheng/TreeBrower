# TreeBrower benchmarks

All numbers on this page were measured on a **packaged release build**. They come from `app.getAppMetrics()` inside the app, or from wall-clock timing of a real launch. Nothing here is estimated. To reproduce them:

```sh
npm run dist:mac        # or npm run dist:win on Windows
npm run bench           # node scripts/bench.mjs --runs 5
```

`scripts/bench.mjs` starts a local HTTP server and launches the packaged app several times, each with a fresh profile. In benchmark mode (`TB_BENCH_OUT`), the app records its own metrics into a JSON file and quits.

## Test machine

| | |
|---|---|
| Machine | Apple M2, 8 cores, 8 GB RAM |
| OS | macOS (Darwin 27.3.0), arm64 |
| Build | TreeBrower 1.0.0 and 1.1.0, `mac-arm64` (ad-hoc signed release build) |
| Engine | Electron 45.8.2, Chromium 156.0.8078.159 |
| Date | 2026-12-23 |

The machine was under heavy memory pressure during the runs: 4.6–4.8 GB of swap in use, with VS Code and other apps open. This affects the memory numbers (see "How to read the memory numbers").

## Results

| Measurement | Result | Target | Met? |
|---|---|---|---|
| Startup to usable window, warm launch, median of 5 | **425 ms** (runs: 895, 507, 405, 409, 425) | < 2 s | Yes |
| Startup to usable window, very first launch of the app | **4181 ms** | < 2 s | **No** (see below) |
| Total memory, one blank tab (new tab page) | **424.3 MB**, 5 processes | < 300 MB | **No** (see below) |
| Session restore: 1 tab | **462.5 MB**, 5 processes | | |
| Session restore: 20 tabs, 1 active | **421.7 MB**, 5 processes, 1 tab loaded | close to 1 tab | Yes |
| CPU when idle, sum of all processes, 10 s average | **0.19 %** (blank), 1.08 % (1 tab), 0.59 % (20 tabs) | near 0 % | Yes |

"Startup" is measured from the moment the benchmark script starts the process to the moment the browser UI has rendered and the window is shown. The main-process part of a warm start, from the start of the main script to a usable window, has a median of 284 ms.

### Per-process memory, one blank tab

| Process | Working set |
|---|---|
| Browser (main) | 149.5 MB (of which JavaScript heap: 6.1 MB) |
| GPU | 66.7 MB |
| Network service | 38.6 MB |
| Renderer: tab strip and toolbar | 84.4 MB |
| Renderer: new tab page | 85.2 MB |
| **Total** | **424.3 MB** |

### Sleeping tabs

10 background tabs, each loaded with a text page, were put to sleep with the same code path the 10-minute timer uses:

| | Processes | webContents | Total memory |
|---|---|---|---|
| Before sleep | 15 | 12 | 1188.2 MB |
| After sleep | 5 | 2 | 402.7 MB |

Each sleeping tab's renderer process exits, which freed about 785 MB here.

### Leak test: open and close 50 tabs

| | Processes | webContents | Main JS heap | Total memory |
|---|---|---|---|---|
| Before | 5 | 2 | 6.1 MB | 461.1 MB |
| After 50 tabs opened and closed | 5 | 2 | 6.8 MB | 467.2 MB |

Every webContents and renderer process is released. Memory comes back to within 6 MB of the start. The integration test (`npm run test:electron`) asserts the same thing on every run: total memory within 60 MB, main heap within 10 MB, and no leftover webContents or processes.

## Ad and tracker blocker (1.1.0)

Measured on the same machine with a packaged release build. Three builds of the same code were compared in alternating order, three runs each:

- **absent**: no engine is loaded at all (the 1.0.0 behaviour, `TB_BENCH_ADBLOCK=absent`).
- **on**: the default, "Ads and trackers" mode with the bundled engine.
- **off**: the engine is loaded but blocking is switched off in Settings.

The ad-heavy page is a local test article (`scripts/bench.mjs`, `pageload` step) that loads scripts, frames and images from real ad and tracker hosts, mapped to the local server so the runs need no internet. Each cell is the median of 3 runs; the individual runs are in parentheses.

| Measurement | absent | on | off | Target | Met? |
|---|---|---|---|---|---|
| Startup to usable window, warm | 595 ms (595, 942, 529) | 979 ms (506, 1279, 979) | 991 ms (1148, 991, 479) | < 200 ms added | **Not shown** (see below) |
| Main process, private memory, blank tab | 49.6 MB | 61.8 MB | 62.6 MB | < 60 MB added | Yes (+12.2 MB) |
| Main process, private memory, ad page | 68.9 MB | 71.8 MB | 78.3 MB | | |
| Ad page: total memory (working sets) | 1150.6 MB (1150.6, 1156.8, 677.4) | **747.2 MB** (773.7, 719.5, 747.2) | 1024.1 MB (1024.1, 671.0, 1187.4) | lower with blocking on | Yes |
| Ad page: processes | 14 | **9** | 14 | | |
| Ad page: load time, median of the run's loads | 228 ms | **161 ms** | 220 ms | | |
| Ad page: idle CPU, all processes, 10 s | 1.48 % | **0.2 %** | 1.91 % | | |

The engine itself, measured in the packaged app (`engineLoadMs`, 5 launches): reading, checking and decoding the bundled 6.4 MB engine takes **84–123 ms** on the main process, after the window has been created. A compiled engine is about 6.4 MB of external memory; the rest of the main-process increase is the library code and the cosmetic and request bookkeeping.

A filter update from the real list servers, in the packaged app, took 2083 ms end to end (download, compile in a utility process, check, atomic save). Later launches loaded the saved engine instead of the bundled one.

### Startup: not shown to be within 200 ms

The medians differ by about 380 ms, but the runs overlap completely: the fastest "on" run (506 ms) and the fastest "off" run (479 ms) are faster than two of the three "absent" runs. The machine had 6.5 of 7 GB swap in use during these runs, which is enough to explain one slow launch in three. The engine loads after the window is opened, so it can't delay window creation itself, but its 84–123 ms of decoding runs on the main process while the browser UI is rendering, so it can add to "usable window" when the main process is the bottleneck. Measuring this properly needs a quiet machine and more runs.

## Check for updates (1.2.0)

The update code is loaded only when a check runs, so startup and idle memory should not change. Measured with packaged arm64 builds of 1.1.0 and 1.2.0 on the same machine, 5 alternating launches each (a warm-up launch, then a measured one with a blank tab). Each cell is the median; the runs are in parentheses.

| Measurement | 1.1.0 | 1.2.0 |
|---|---|---|
| Launch to usable window | 440 ms (484, 472, 440, 436, 420) | 434 ms (438, 461, 433, 434, 428) |
| Main process: start to usable window | 294 ms | 286 ms |
| Main process: private memory | 63.0 MB (63.2, 63.1, 62.7, 63.0, 62.1) | 62.9 MB (62.8, 62.9, 61.8, 63.0, 63.0) |
| Main process: JavaScript heap | 7.4 MB | 7.5 MB |
| Total memory, all processes (working sets) | 490.8 MB | 491.3 MB |
| Processes | 5 | 5 |

The differences are smaller than the run-to-run spread. In the packaged 1.2.0 app, the update code (`app-update.js`) was not loaded before the first check, and was loaded after it. A check against the real GitHub API took 522 ms.

## Developer tools, downloads, Google, memory on tabs (1.3.1)

### Startup and idle memory

Packaged arm64 builds: the released 1.2.0 disk image and 1.3 (built as 1.3.0; 1.3.1 differs from it only in a unit test and the version number), 5 alternating launches each (a warm-up launch, then a measured one with a blank tab). Each cell is the median; the runs are in parentheses.

| Measurement | 1.2.0 | 1.3 |
|---|---|---|
| Launch to usable window | 493 ms (779, 497, 453, 464, 493) | 449 ms (437, 449, 524, 559, 433) |
| Main process: start to usable window | 342 ms | 295 ms |
| Main process: private memory | 63.2 MB (63.2, 61.9, 62.8, 66.1, 65.7) | 65.1 MB (62.2, 61.5, 66.3, 66.1, 65.1) |
| Main process: JavaScript heap | 7.5 MB | 7.5 MB |
| Total memory, all processes (working sets) | 462.2 MB (434.5–489.4) | 479.2 MB (431.0–489.4) |
| Idle CPU, all processes | 0.19 % (0.18–0.42) | 0.28 % (0.11–0.29) |
| Processes | 5 | 5 |

The two versions' runs overlap in every row, so there is no measurable change. The memory-on-tabs timer runs during these launches (the window is visible). One measurement takes 1.9 ms of main-process CPU (median of 40, with 11 tabs and 16 processes), which is about 0.04 % of one core at one measurement every 5 seconds.

### Download speed

Measured in a development build with the same download code, by downloading the same files in TreeBrower and in Google Chrome 159 (headless, driven through its DevTools protocol), on the same network. Each file was downloaded with a cache-busting query, and the time runs from the start of the download to its end.

| File | TreeBrower 1.2.0 | TreeBrower, ad blocker off | Chrome 159 |
|---|---|---|---|
| Local server, 1 GiB (loopback) | 1485, 1551, 1231 MB/s | 1488, 1553, 1547 MB/s | 1545, 1098, 652 MB/s |
| GitHub release asset, 121 MB (HTTP/2) | 26.0, 25.9, 26.3 MB/s | 22.6, 20.7, 26.2 MB/s | (cached; see below) |
| thinkbroadband.com, 100 MB (HTTP/1.1) | 14.2, 14.2, 15.4 MB/s | – | 10.0, 14.4, 15.0 MB/s |

- Every local download's SHA-256 matched the served file.
- The ad blocker makes no measurable difference: it looks at a download's request once, not at its data.
- Chrome's second and third GitHub downloads came from its HTTP cache, so they are not counted; its first was 4.6 MB/s. Later runs used a cache-busting query on every download.
- The download code itself did not change speed: Chromium writes the file straight to disk, and TreeBrower only lists it. 1.3.0 adds speed, time left, retry and resume after a restart, and writes progress to the database at most every 2 seconds instead of on every update.

**ParallelDownloading (tested, not enabled).** With Chromium's `ParallelDownloading` feature on, a download from an HTTP/1.1 server that supports ranges is split into a few requests. On thinkbroadband.com (3 alternating rounds) it was faster in both browsers: TreeBrower 14.2 → 19.9 MB/s (median), Chrome 14.4 → 21.1 MB/s. On GitHub (HTTP/2) it makes no difference: Chromium does not split HTTP/2 downloads, and the runs varied from 13 to 31 MB/s either way. It stays off because the partial file of a split download has gaps, and Electron's `createInterruptedDownload` (which resumes downloads after a restart) takes a single offset. With the feature on, the resume-after-restart test produced a file with the wrong SHA-256. Correct files matter more than a faster download on some servers.

## Targets that were not met

### Blank tab: 424 MB measured, target under 300 MB

`app.getAppMetrics()` reports each process's *working set*, which on macOS is resident memory. That count includes the shared pages of the Electron/Chromium framework and system libraries. Every one of the 5 processes maps the same framework, so adding the working sets counts that shared memory 5 times. On macOS, `getAppMetrics()` does not report private memory (`privateBytes` is Windows-only), so this report can't give a de-duplicated total from that API.

What TreeBrower already does to keep this down:

- No spare renderer is kept warm.
- The overlay view is created only when needed.
- Internal pages exist only while open.
- Background tabs are throttled and put to sleep.
- Only the active tab loads at startup.
- No runtime dependencies are loaded.

The remaining 5 processes are the minimum for this design:

- Browser
- GPU
- Network service
- One renderer for the browser UI
- One renderer for the page

Merging the UI and the page into one renderer process would mean giving up the session separation between the browser UI and the web, or the multi-process model, and the security rules require both.

The CI workflow also runs this benchmark on Windows, where `privateBytes` is available. Those results are attached to each GitHub release as `bench-win.json`.

### Very first launch: 4.2 s

The first launch of a newly built, unsigned app on macOS includes the system's one-time security scan of the app bundle (Gatekeeper and XProtect). The second launch took 895 ms, and the following ones 405–507 ms. A Developer ID-signed and notarized build is expected to shorten the first launch, but that has not been measured, because no signing certificate was available.

## How to read the memory numbers

The same blank-tab measurement gave 323 MB, 341 MB, 413 MB, 424 MB and 535 MB in five separate runs on this machine. That spread is noise from macOS memory compression. With 8 GB of RAM and several GB of swap in use, macOS compresses idle pages in the background. That lowers a process's working set without the process doing anything. It is also why one "after sleep" reading in an earlier run (240 MB) was lower than a fresh blank tab.

For comparisons, use the same machine, close other apps, and look at relative changes, such as 20 restored tabs against 1, or before and after sleep, rather than single absolute values.

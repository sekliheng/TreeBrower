// Hooks for automated tests (development builds only) and the benchmark mode
// (TB_BENCH_OUT, also in release builds, so the benchmarks measure what ships).
// The benchmark mode only reads process metrics and writes them to the given file.
import { app, webContents } from 'electron';
import { writeFileSync } from 'node:fs';
import { ctx } from './context.ts';
import { BrowserWindowCtl, allTabs, openWindow } from './window.ts';
import { tabsByWebContents, type Tab } from './tab.ts';
import { runCommand } from './commands.ts';
import { candidateOf } from './sleep-manager.ts';
import { sleepBlocker } from '../shared/sleep.ts';

export interface MetricsSnapshot {
  totalWorkingSetMB: number;
  totalPrivateMB: number | null;
  processes: { pid: number; type: string; name?: string; workingSetMB: number; privateMB: number | null; cpu: number; views: string[] }[];
  cpuPercentTotal: number;
  webContentsCount: number;
  mainHeapMB: number;
}

export function snapshot(): MetricsSnapshot {
  const m = app.getAppMetrics();
  const mb = (kb: number) => Math.round((kb / 1024) * 10) / 10;
  // Which views each renderer hosts: 'ui', 'internal' (TreeBrower pages) or 'web'.
  const views = new Map<number, string[]>();
  for (const wc of webContents.getAllWebContents()) {
    const kind = wc.getURL().startsWith('treebrower://ui') ? 'ui' : wc.session === ctx.uiSession ? 'internal' : 'web';
    const pid = wc.getOSProcessId();
    views.set(pid, [...(views.get(pid) ?? []), kind]);
  }
  const processes = m.map((p) => ({
    pid: p.pid,
    views: views.get(p.pid) ?? [],
    type: p.type,
    ...(p.name ? { name: p.name } : {}),
    workingSetMB: mb(p.memory.workingSetSize),
    privateMB: p.memory.privateBytes !== undefined ? mb(p.memory.privateBytes) : null,
    cpu: Math.round(p.cpu.percentCPUUsage * 100) / 100,
  }));
  const priv = m.every((p) => p.memory.privateBytes !== undefined) ? m.reduce((s, p) => s + (p.memory.privateBytes ?? 0), 0) : null;
  return {
    totalWorkingSetMB: mb(m.reduce((s, p) => s + p.memory.workingSetSize, 0)),
    totalPrivateMB: priv === null ? null : mb(priv),
    processes,
    cpuPercentTotal: Math.round(m.reduce((s, p) => s + p.cpu.percentCPUUsage, 0) * 100) / 100,
    webContentsCount: webContents.getAllWebContents().length,
    mainHeapMB: Math.round((process.memoryUsage().heapUsed / 1048576) * 10) / 10,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The main process's own memory: Electron's report (KB) and V8's breakdown, in MB. */
async function mainMemory(): Promise<Record<string, number>> {
  const info = await process.getProcessMemoryInfo();
  const u = process.memoryUsage();
  const mb = (b: number) => Math.round((b / 1048576) * 10) / 10;
  return {
    privateMB: Math.round((info.private / 1024) * 10) / 10,
    residentMB: Math.round((info.residentSet / 1024) * 10) / 10,
    heapUsedMB: mb(u.heapUsed),
    externalMB: mb(u.external),
    arrayBuffersMB: mb(u.arrayBuffers),
  };
}

/** Waits until `cond` (sync or async) returns something truthy, and returns it. */
export function waitFor<T>(cond: () => T | Promise<T>, timeoutMs = 20_000, stepMs = 50): Promise<T> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = async () => {
      let v: T;
      try {
        v = await cond();
      } catch (e) {
        reject(e);
        return;
      }
      if (v) return resolve(v);
      if (Date.now() - t0 > timeoutMs) return reject(new Error(`waitFor timed out: ${String(cond).slice(0, 160)}`));
      setTimeout(tick, stepMs);
    };
    void tick();
  });
}

function firstWindow(): BrowserWindowCtl | null {
  return [...BrowserWindowCtl.all.values()][0] ?? null;
}

async function waitStartup(): Promise<{ readyMs: number }> {
  await waitFor(() => (firstWindow()?.uiReadyAt ?? 0) > 0, 30_000);
  const w = firstWindow()!;
  await waitFor(() => !w.active?.loading, 30_000);
  return { readyMs: w.uiReadyAt };
}

async function openAndLoad(w: BrowserWindowCtl, url: string, activate: boolean): Promise<Tab> {
  const t = w.openInNewTab(url, activate);
  await waitFor(() => !!t.wc && !t.loading && t.wc.getURL() !== '', 30_000);
  return t;
}

/** Resident memory of another process (the torrent helper), in KB; 0 if unknown. */
function processRssKB(pid: number): Promise<number> {
  return new Promise((resolve) => {
    const { execFile } = require('node:child_process') as typeof import('node:child_process');
    if (process.platform === 'win32') {
      execFile('tasklist', ['/fi', `PID eq ${pid}`, '/fo', 'csv', '/nh'], (err, out) => {
        const m = !err && /"([\d.,\s]+) K"/.exec(out);
        resolve(m ? Number(m[1]!.replace(/[^\d]/g, '')) : 0);
      });
    } else {
      execFile('ps', ['-o', 'rss=', '-p', String(pid)], (err, out) => resolve(err ? 0 : Number(out.trim()) || 0));
    }
  });
}

/** CPU % averaged over an idle period. The first call resets Chromium's sampling window. */
async function idleCpu(ms: number): Promise<number> {
  app.getAppMetrics();
  await sleep(ms);
  return app.getAppMetrics().reduce((s, p) => s + p.cpu.percentCPUUsage, 0);
}

async function runBench(out: string, startedAt: number): Promise<void> {
  const spawnTs = Number(process.env.TB_SPAWN_TS || 0);
  const scenario = process.env.TB_BENCH_SCENARIO || 'blank';
  const settle = Number(process.env.TB_BENCH_SETTLE_MS || 8000);
  const url = process.env.TB_BENCH_URL || '';
  const result: Record<string, unknown> = { scenario, platform: process.platform, arch: process.arch, packaged: app.isPackaged, versions: { electron: process.versions.electron, chrome: process.versions.chrome } };
  // Blocking off for the "ad blocker off" comparison (this run only, not saved).
  if (process.env.TB_BENCH_ADBLOCK === 'off') ctx.adblock.setEnabled(false);
  result.adblockMode = process.env.TB_BENCH_ADBLOCK || 'on';
  try {
    const { readyMs } = await waitStartup();
    const readyWall = performance.timeOrigin + readyMs;
    result.mainStartToReadyMs = Math.round(readyWall - startedAt);
    if (spawnTs) result.spawnToReadyMs = Math.round(readyWall - spawnTs);
    const w = firstWindow()!;

    if (scenario === 'blank' || scenario === 'restore') {
      await sleep(settle);
      result.tabs = allTabs().length;
      result.awakeTabs = allTabs().filter((t) => t.view).length;
      result.metrics = snapshot();
      result.mainMemory = await mainMemory();
      result.engineLoadMs = ctx.adblock.loadMs;
      result.idleCpuPercent = Math.round((await idleCpu(10_000)) * 100) / 100;
    } else if (scenario === 'sleep') {
      const tabs: Tab[] = [];
      for (let i = 0; i < 10; i++) tabs.push(await openAndLoad(w, `${url}?tab=${i}`, false));
      await sleep(settle);
      result.before = snapshot();
      for (const t of tabs) t.lastActive = 0;
      const slept = await ctx.sleep.check(Date.now());
      await sleep(settle);
      result.sleptTabs = slept;
      result.after = snapshot();
    } else if (scenario === 'pageload') {
      // Load the page 5 times in fresh tabs (one tab open at a time) and time each load.
      const loads: number[] = [];
      let prev: Tab | null = null;
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        const t = await openAndLoad(w, `${url}?load=${i}`, true);
        loads.push(Math.round(performance.now() - t0));
        if (prev) w.closeTab(prev);
        prev = t;
      }
      await sleep(settle);
      result.loadMs = loads;
      result.metrics = snapshot();
      result.mainMemory = await mainMemory();
      result.idleCpuPercent = Math.round((await idleCpu(10_000)) * 100) / 100;
    } else if (scenario === 'adblock') {
      // State of the ad blocker after startup, for the fresh-profile tests.
      await waitFor(() => ctx.adblock.state !== 'loading', 10_000);
      let t = w.active;
      if (url) t = await openAndLoad(w, url, true);
      await sleep(settle);
      // Packaged-app check of the real update path (download, utility process, save).
      if (process.env.TB_BENCH_FORCE_UPDATE === '1') {
        const t0 = performance.now();
        result.updateOk = await ctx.filterUpdater.check(true);
        result.updateMs = Math.round(performance.now() - t0);
        result.afterUpdate = snapshot();
      }
      await waitFor(() => ctx.filterUpdater.status !== 'updating', 30_000).catch(() => {});
      result.adblock = {
        state: ctx.adblock.state,
        source: ctx.adblock.source,
        cacheProblem: ctx.adblock.cacheProblem,
        blocked: t?.adBlocked ?? -1,
        url: t?.url ?? '',
        update: ctx.filterUpdater.status,
        updateError: ctx.filterUpdater.lastError,
      };
    } else if (scenario === 'update') {
      // Packaged-app check of "Check for updates" against the real GitHub release:
      // check, download and verify. Nothing is opened or installed.
      const loaded = () => Object.keys(require.cache).some((k) => k.endsWith('app-update.js'));
      result.updateCodeLoadedBeforeCheck = loaded();
      result.currentVersion = app.getVersion();
      const t0 = performance.now();
      await ctx.updates.check(false);
      result.checkMs = Math.round(performance.now() - t0);
      result.updateCodeLoadedAfterCheck = loaded();
      result.afterCheck = ctx.updates.info.status;
      if (ctx.updates.info.status === 'available') {
        const t1 = performance.now();
        await ctx.updates.download();
        result.downloadMs = Math.round(performance.now() - t1);
      }
      const info = ctx.updates.info;
      result.update = { ...info, latest: info.latest && { ...info.latest, notes: `${info.latest.notes.length} characters` } };
      result.file = ctx.updates.downloadedFile;
    } else if (scenario === 'torrent') {
      // Packaged-app check of the torrent helper: three torrents from a local seeder
      // (scripts/bench.mjs), the helper's memory while all three download, and the main
      // process's memory before and during.
      const files = (process.env.TB_BENCH_TORRENTS || '').split(',').filter(Boolean);
      ctx.settings.set('downloadDir', process.env.TB_BENCH_DOWNLOAD_DIR || app.getPath('temp'));
      ctx.settings.set('torrentSeedMode', 'finished');
      ctx.settings.set('torrentNoticeSeen', true);
      await sleep(settle);
      const loadedBefore = Object.keys(require.cache).some((k) => k.endsWith('torrent-engine.js'));
      result.torrentCodeLoadedAtStart = loadedBefore;
      result.mainBefore = await mainMemory();
      const t0 = performance.now();
      for (const f of files) ctx.torrents.openFile(f, false);
      const m = ctx.torrents.manager();
      await waitFor(() => m.info(false).pending.length === files.length && m.info(false).pending.every((p) => p.state !== 'resolving'), 30_000);
      for (const p of m.info(false).pending) {
        if (!p.preview) throw new Error(p.error ?? 'no preview');
        m.confirm(p.token, p.preview.files.map((x) => x.index), false);
      }
      const rss: number[] = [];
      const mainDuring: number[] = [];
      let allActiveSamples = 0;
      const deadline = Date.now() + 150_000;
      while (Date.now() < deadline) {
        await sleep(500);
        const info = m.info(false);
        const pid = m.helperPids().normal;
        if (pid) {
          const kb = await processRssKB(pid);
          if (kb > 0) rss.push(kb);
        }
        if (info.rows.filter((r) => r.state === 'downloading').length === files.length) {
          allActiveSamples++;
          mainDuring.push((await process.getProcessMemoryInfo()).private);
        }
        if (info.rows.length === files.length && info.rows.every((r) => r.state === 'finished')) break;
      }
      result.downloadMs = Math.round(performance.now() - t0);
      result.rows = m.info(false).rows.map((r) => ({ name: r.name, state: r.state, size: r.size, done: r.done, folder: r.folder }));
      result.helperPeakRssMB = Math.round((Math.max(0, ...rss) / 1024) * 10) / 10;
      result.helperRssSamples = rss.length;
      result.samplesWithAllThreeActive = allActiveSamples;
      result.mainPeakPrivateDuringMB = mainDuring.length ? Math.round((Math.max(...mainDuring) / 1024) * 10) / 10 : null;
      // The helper stops on its own once nothing downloads or seeds.
      await waitFor(() => m.helperPids().normal === null, 20_000).catch(() => {});
      result.helperStoppedWhenIdle = m.helperPids().normal === null;
    } else if (scenario === 'leak') {
      await sleep(settle);
      result.before = snapshot();
      for (let round = 0; round < 50; round++) {
        const t = await openAndLoad(w, `${url}?leak=${round}`, true);
        w.closeTab(t);
      }
      await sleep(settle);
      result.after = snapshot();
      result.liveTabs = allTabs().length;
      result.trackedWebContents = tabsByWebContents.size;
    }
  } catch (e) {
    result.error = String(e);
  }
  writeFileSync(out, JSON.stringify(result, null, 2));
  app.quit();
}

export function installTestHooks(startedAt: number): void {
  // Development builds only: open tabs for crash-restore tests run in a child process.
  const urls = process.env.TB_TEST_OPEN_URLS;
  if (urls && !app.isPackaged) {
    void waitFor(() => !!firstWindow(), 20_000).then(() => {
      const w = firstWindow()!;
      for (const u of urls.split(',')) w.openInNewTab(u, true);
    });
  }
  if (process.env.TB_TEST_HOOKS === '1' && !app.isPackaged) {
    (globalThis as Record<string, unknown>).__tb = {
      ctx, BrowserWindowCtl, openWindow, allTabs, snapshot, waitFor, tabsByWebContents, startedAt, runCommand,
      sleepBlockerOf: (tab: Tab) => sleepBlocker(candidateOf(tab)),
    };
  }
  const out = process.env.TB_BENCH_OUT;
  if (out) void runBench(out, startedAt);
}

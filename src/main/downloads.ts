// The download manager: every website download goes through here.
//
// Chromium starts each download and writes it straight to its final path. A big file
// from a server that supports ranges then gets a trial: one more range request runs next
// to Chromium's for two seconds. Only if the two together are clearly faster does
// TreeBrower's multi-part downloader take over (src/main/dl/multipart.ts), keeping the
// bytes Chromium already wrote. Otherwise Chromium carries on alone: small files, POST
// downloads, blob: and data: links, servers without ranges, and servers where more
// connections do not help (HTTP/2 multiplexes them onto one) stay with Chromium.
//
// Nothing here holds file data in memory or sends it over IPC. The list is written to the
// database at most every 2 seconds per download (state changes at once), and pages get at
// most two updates a second.
//
// Queue: at most `downloadsMaxActive` downloads run at once; the rest wait. Speed limits
// (global and per download) apply to both engines. The optional schedule holds the queue
// outside its hours.
//
// Resuming after TreeBrower restarts: Chromium deletes its partial files when the app
// quits, so each running Chromium download is paused and its file kept under a second
// name (a hard link) before quitting; Retry hands it back with createInterruptedDownload.
// Multi-part downloads keep each part's exact progress in the database.
//
// Private-window downloads are listed in memory only; the files themselves are kept.
import { app, dialog, shell, utilityProcess, type DownloadItem, type Session, type WebContents } from 'electron';
import { existsSync, linkSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { mkdir, open, rm, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { PARTIAL_SUFFIX, TEMP_SUFFIX, VIDEO_TEMP_SUFFIX, diagnose, safeFilename, uniquePath } from './download-files.ts';
import { parseJobState, type StreamPlan, type VideoJobState } from './dl/video-plan.ts';
import {
  MAX_PARTS_PER_SERVER, MIN_MULTIPART_BYTES, MIN_SPLIT_BYTES, START_PARTS, categoryOf, hasValidator, isProgram, partsValid,
  planParts, sameSite, validatorFrom, type Part,
} from './dl/ranges.ts';
import { TokenBucket } from './dl/throttle.ts';
import { scheduleOpen, msToNextBoundary } from './dl/schedule.ts';
import { markFromInternet } from './dl/quarantine.ts';
import { addRequestHandlers } from './web-request.ts';
import { DL_ENGINE_MODULE, DL_WORKER, VIDEO_WORKER } from './env.ts';
import type { DownloadJobInfo, DownloadResumeInfo, DownloadStore, StoredPart } from './db/stores.ts';
import type {
  DownloadAction, DownloadBulkAction, DownloadDetails, DownloadPartInfo, DownloadProblem, DownloadRow, DownloadState,
  DownloadSummary, Settings,
} from '../shared/types.ts';
import type { Tab } from './tab.ts';
import type * as Engine from './dl/engine.ts';
import type { JobProblem } from './dl/multipart.ts';

/** Progress reaches the database at most this often per download. */
const PERSIST_MS = 2000;
/** A retry whose download never starts is forgotten after this long. */
const PENDING_MS = 30_000;
/** Chromium alone first, then Chromium with one range request: how long each is measured. */
const TRIAL_WAIT_MS = 1500;
const TRIAL_MS = 2000;
/** How long the trial waits for its response before giving up (not part of the measurement). */
const TRIAL_HEADER_MS = 10_000;

/**
 * Copies the first `bytes` of `from` (a file Chromium is writing; its download is paused) to
 * a new file `to`, with a small fixed buffer. Returns how many bytes were copied: 0 when
 * `from` cannot be read, and then the parts simply start from the beginning.
 */
async function copyStart(from: string, to: string, bytes: number): Promise<number> {
  const out = await open(to, 'w');
  let copied = 0;
  try {
    if (bytes <= 0) return 0;
    const src = await open(from, 'r');
    try {
      const buf = Buffer.allocUnsafe(1024 * 1024);
      while (copied < bytes) {
        const { bytesRead } = await src.read(buf, 0, Math.min(buf.length, bytes - copied), copied);
        if (bytesRead <= 0) break;
        await out.write(buf, 0, bytesRead, copied);
        copied += bytesRead;
      }
    } finally {
      await src.close();
    }
    return copied;
  } catch {
    await out.truncate(0).catch(() => {});
    return 0;
  } finally {
    await out.close();
  }
}

/** A short description of an error, with its system code when it has one. */
function problemText(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  const msg = e instanceof Error ? e.message : String(e);
  return typeof code === 'string' && !msg.includes(code) ? `${code} ${msg}` : msg;
}
/** The trial must be at least this much faster than Chromium alone. */
const TRIAL_GAIN = 1.2;
/** A download that stopped on a network problem is tried again after these waits. */
const AUTO_RETRY_MS = [10_000, 30_000, 60_000, 120_000, 300_000];
const THROTTLE_TICK_MS = 250;

/** What runs a download other than Chromium: the multi-part engine, or a video download. */
export interface Runner {
  start(): Promise<void>;
  pause(): Promise<void>;
  stopNow(): void;
  cancel(): Promise<void>;
  readonly received: number;
  readonly total: number;
  readonly speed: number;
  readonly connections: number;
  readonly running: boolean;
  readonly currentUrl: string;
  partInfo(): DownloadPartInfo[];
  segments?(): { done: number; total: number } | null;
}

/** Why a download stayed with Chromium, or that it switched to parts (tests and details). */
export type MultipartDecision =
  | 'small' | 'not-http' | 'post' | 'no-validator' | 'unknown-size' | 'resumed' | 'busy-server' | 'trial-failed'
  | 'not-faster' | 'finished-first' | 'disabled' | 'parts' | 'pending';

interface Entry {
  row: DownloadRow;
  isPrivate: boolean;
  tab: Tab | null;
  item: DownloadItem | null;
  runner: Runner | null;
  lastPersist: number;
  resumeSaved: boolean;
  /** Bytes already on disk when a resumed download started; less later means it restarted. */
  resumeOffset: number;
  /** What the user or the queue asked for. */
  want: 'run' | 'pause' | 'queue';
  /** Started by "Start now": runs outside the schedule and the queue limit. */
  forced: boolean;
  trial: AbortController | null;
  /** The Chromium download was cancelled because the parts took over. */
  handedOff: boolean;
  bucket: TokenBucket;
  /** Chromium downloads under a speed limit: paused until this time. */
  throttledUntil: number;
  lastBytes: number;
  pageUrl: string;
  decision: MultipartDecision;
  /** Why the trial failed (which step, and the error), for the tests and for debugging. */
  trialProblem: string;
  autoRetries: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
}

interface Pending {
  row: DownloadRow;
  isPrivate: boolean;
  resume: boolean;
  offset: number;
  timer: ReturnType<typeof setTimeout>;
}

/** A download TreeBrower itself started (a video, a pasted link): name and kind for it. */
export interface Requested {
  filename: string;
  kind: 'file' | 'video';
  pageUrl: string;
}

export interface DownloadHost {
  tabForWebContents(wc: WebContents): Tab | null;
  downloadDir(): string;
  /** Used when the chosen download folder is missing and cannot be created. */
  fallbackDir(): string;
  /** Throttled notification that rows or the summary changed. */
  changed(): void;
  settings(): Readonly<Settings>;
  /** Asks before opening a program; tests replace it. */
  confirmOpenProgram(filename: string): Promise<boolean>;
  /** A finished .torrent file: TreeBrower shows what it contains instead of another app. */
  openTorrent(path: string, isPrivate: boolean): boolean;
}

export class DownloadManager {
  private readonly live = new Map<number, Entry>();
  private readonly pending = new Map<string, Pending>();
  private readonly requested = new Map<string, Requested & { timer: ReturnType<typeof setTimeout> }>();
  private privateRows: DownloadRow[] = [];
  private readonly privateResume = new Map<number, DownloadResumeInfo>();
  private readonly privateJobs = new Map<number, { info: DownloadJobInfo; parts: StoredPart[] }>();
  private nextPrivateId = -1;
  private readonly sessions: { normal: Session | null; private: Session | null } = { normal: null, private: null };
  private quitting = false;
  private readonly store: DownloadStore;
  private readonly host: DownloadHost;
  private engine: typeof Engine | null = null;
  private readonly global = new TokenBucket();
  private throttleTimer: ReturnType<typeof setInterval> | null = null;
  private scheduleTimer: ReturnType<typeof setTimeout> | null = null;
  /** Recent non-GET navigations (POST forms): their downloads stay with Chromium. */
  private readonly postUrls = new Map<string, number>();
  /** Page each recent navigation came from, for the Referer of a download's parts. */
  private readonly referrers = new Map<string, string>();
  /** Asks whether to quit while downloads run; main.ts sets a dialog, tests replace it. */
  askQuit: (running: number) => Promise<boolean> = async () => true;
  private readonly marks = new Map<string, Promise<void>>();
  /** Turns the multi-part downloader off (benchmarks compare both). */
  multipartEnabled = true;
  /**
   * Whether the parts keep Chromium's bytes through a hard link to its file. Not on Windows:
   * there Chromium keeps its file open and lets nobody else write to it, also through a
   * link, so its bytes are copied. (A field so the tests can use the copy everywhere.)
   */
  useHardLinks = process.platform !== 'win32';

  constructor(store: DownloadStore, host: DownloadHost) {
    this.store = store;
    this.host = host;
    store.markStaleInterrupted();
    // Downloads still waiting in the queue when TreeBrower stopped wait again.
    for (const row of store.queued()) this.live.set(row.id, this.newEntry(row, false, null, null, 'queue'));
    this.settingsChanged();
  }

  install(ses: Session, isPrivate: boolean): void {
    this.sessions[isPrivate ? 'private' : 'normal'] = ses;
    ses.on('will-download', (_event, item, wc) => this.start(item, wc, isPrivate));
    // Not a webRequest listener of its own: a handler in the session's shared pipeline.
    addRequestHandlers(ses, {
      beforeRequest: (d) => {
        if (d.resourceType === 'mainFrame' || d.resourceType === 'subFrame') this.noteNavigation(d.url, d.method, d.referrer);
        return {};
      },
    });
  }

  private noteNavigation(url: string, method: string, referrer: string): void {
    if (method !== 'GET') {
      this.postUrls.set(url, Date.now());
      if (this.postUrls.size > 50) this.postUrls.delete(this.postUrls.keys().next().value!);
    }
    if (referrer) {
      this.referrers.delete(url);
      this.referrers.set(url, referrer);
      if (this.referrers.size > 100) this.referrers.delete(this.referrers.keys().next().value!);
    }
  }

  /** A download TreeBrower starts itself gets this name and kind when it arrives. */
  expect(url: string, req: Requested): void {
    const old = this.requested.get(url);
    if (old) clearTimeout(old.timer);
    const timer = setTimeout(() => this.requested.delete(url), PENDING_MS);
    timer.unref?.();
    this.requested.set(url, { ...req, timer });
  }

  /** The download engine bundle, loaded on first use. */
  loadEngine(): typeof Engine {
    this.engine ??= require(DL_ENGINE_MODULE) as typeof Engine;
    return this.engine;
  }

  /** The folder for a new download: the chosen one, created if missing, or the fallback. */
  targetDir(): { dir: string; fallback: boolean } {
    const dir = this.host.downloadDir();
    try {
      mkdirSync(dir, { recursive: true });
      return { dir, fallback: false };
    } catch {
      const alt = this.host.fallbackDir();
      try {
        mkdirSync(alt, { recursive: true });
      } catch {
        /* Chromium reports the failure as an interrupted download */
      }
      return { dir: alt, fallback: true };
    }
  }

  private takePending(item: DownloadItem): Pending | null {
    for (const key of [`path:${item.getSavePath()}`, `url:${item.getURL()}`, `url:${item.getURLChain()[0] ?? ''}`]) {
      const p = this.pending.get(key);
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(key);
        return p;
      }
    }
    return null;
  }

  private takeRequested(item: DownloadItem): Requested | null {
    for (const u of [item.getURL(), item.getURLChain()[0] ?? '']) {
      const r = this.requested.get(u);
      if (r) {
        clearTimeout(r.timer);
        this.requested.delete(u);
        return r;
      }
    }
    return null;
  }

  takenPaths(): Set<string> {
    return new Set([...this.live.values()].map((l) => l.row.path));
  }

  private newEntry(row: DownloadRow, isPrivate: boolean, item: DownloadItem | null, tab: Tab | null, want: Entry['want']): Entry {
    return {
      row, isPrivate, tab, item, runner: null, lastPersist: 0, resumeSaved: false, resumeOffset: 0, want, forced: false,
      trial: null, handedOff: false, bucket: new TokenBucket(row.speedLimit), throttledUntil: 0, lastBytes: 0, pageUrl: '',
      decision: 'pending', trialProblem: '', autoRetries: 0, retryTimer: null,
    };
  }

  private start(item: DownloadItem, wc: WebContents | undefined, isPrivate: boolean): void {
    const retry = this.takePending(item);
    const req = retry ? null : this.takeRequested(item);
    let row: DownloadRow;
    if (retry) {
      row = retry.row;
      row.problem = null;
      row.engine = 'chromium';
      if (!retry.resume) item.setSavePath(row.path);
    } else {
      const filename = safeFilename(req?.filename || item.getFilename());
      const { dir, fallback } = this.targetDir();
      const path = uniquePath(dir, filename, this.takenPaths());
      item.setSavePath(path);
      row = {
        id: 0,
        url: item.getURL(),
        filename: basename(path),
        path,
        state: 'progressing',
        received: 0,
        total: item.getTotalBytes(),
        startTime: Date.now(),
        canResume: false,
        speed: 0,
        problem: null,
        notice: fallback ? 'folder-fallback' : null,
        kind: req?.kind ?? 'file',
        engine: 'chromium',
        category: req?.kind === 'video' ? 'video' : categoryOf(basename(path), item.getMimeType()),
        speedLimit: 0,
        connections: 1,
        waiting: null,
        sha256: '',
        expectedSha256: '',
        shaState: 'none',
      };
      if (isPrivate) {
        row.id = this.nextPrivateId--;
        this.privateRows.unshift(row);
      } else {
        row.id = this.store.insert(row);
      }
    }
    const tab = wc ? this.host.tabForWebContents(wc) : null;
    if (tab) tab.downloads++;
    const old = this.live.get(row.id);
    if (old?.retryTimer) clearTimeout(old.retryTimer);
    const entry = this.newEntry(row, isPrivate, item, tab, 'run');
    entry.resumeOffset = retry?.resume ? retry.offset : 0;
    entry.pageUrl = req?.pageUrl || this.referrers.get(item.getURLChain()[0] ?? '') || (wc && !wc.isDestroyed() ? wc.getURL() : '');
    entry.lastBytes = item.getReceivedBytes();
    if (old) {
      entry.autoRetries = old.autoRetries;
      entry.forced = old.forced;
    }
    this.live.set(row.id, entry);
    if (!this.mayRunNow(entry)) {
      entry.want = 'queue';
      item.pause();
    }
    row.state = entry.want === 'queue' ? 'queued' : 'progressing';
    row.waiting = entry.want === 'queue' ? this.waitReason() : null;

    const update = (state: DownloadState, final = false) => {
      if (this.quitting || entry.handedOff) return;
      const changed = state !== row.state;
      row.state = state;
      row.received = item.getReceivedBytes();
      row.total = item.getTotalBytes();
      row.path = item.getSavePath() || row.path;
      row.filename = basename(row.path);
      row.canResume = !final && item.canResume();
      if (state !== 'progressing') row.speed = 0;
      else if (entry.throttledUntil === 0 && !this.throttleTimer) row.speed = item.getCurrentBytesPerSecond();
      row.connections = state === 'progressing' ? 1 : 0;
      row.waiting = state === 'queued' ? (row.waiting ?? this.waitReason()) : null;
      if (entry.resumeOffset > 0 && row.received < entry.resumeOffset && state === 'progressing') {
        // The server sent the file from the start instead of the rest.
        row.notice = 'restarted';
        entry.resumeOffset = 0;
      }
      if (state === 'interrupted') row.problem = diagnose(row.path, row.total > 0 ? row.total - row.received : 0);
      else if (state !== 'cancelled') row.problem = null;
      this.saveResumeInfo(entry);
      this.persist(entry, changed || final);
      this.host.changed();
    };

    item.on('updated', (_e, state) => {
      if (state === 'interrupted') {
        update('interrupted');
        this.scheduleAutoRetry(entry);
        this.pump();
        return;
      }
      update(entry.want === 'queue' ? 'queued' : entry.want === 'pause' ? 'paused' : 'progressing');
    });
    item.once('done', (_e, state) => {
      item.removeAllListeners('updated');
      if (entry.handedOff) return;
      entry.trial?.abort();
      update(state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'interrupted', true);
      entry.item = null;
      this.releaseTab(entry);
      if (this.live.get(row.id) === entry) this.live.delete(row.id);
      if (state === 'completed') {
        this.privateResume.delete(row.id);
        this.mark(row.path, row.url, entry.pageUrl, isPrivate);
      }
      if (isPrivate) this.privateRowsTrim();
      this.pump();
      this.updateThrottle();
    });
    if (retry?.resume) setImmediate(() => item.getState() === 'interrupted' && entry.want === 'run' && item.resume());
    if (entry.want === 'run') this.considerParts(entry, !!retry);
    this.updateThrottle();
    this.host.changed();
  }

  private releaseTab(entry: Entry): void {
    if (entry.tab) {
      entry.tab.downloads = Math.max(0, entry.tab.downloads - 1);
      entry.tab = null;
    }
  }

  private persist(entry: Entry, now: boolean): void {
    const t = Date.now();
    if (!now && t - entry.lastPersist < PERSIST_MS) return;
    entry.lastPersist = t;
    if (!entry.isPrivate) this.store.update(entry.row);
  }

  /** Remembers what Chromium needs to resume this download in a later run. */
  private saveResumeInfo(l: Entry): void {
    const item = l.item;
    if (l.resumeSaved || !item) return;
    const etag = item.getETag();
    const lastModified = item.getLastModifiedTime();
    if (!etag && !lastModified) return;
    l.resumeSaved = true;
    const info = { etag, lastModified, mime: item.getMimeType(), urlChain: item.getURLChain() };
    if (l.isPrivate) this.privateResume.set(l.row.id, info);
    else this.store.setResumeInfo(l.row.id, info);
  }

  private privateRowsTrim(): void {
    if (this.privateRows.length > 200) this.privateRows.length = 200;
  }

  // ---------------------------------------------------------------- multi-part

  private serverOf(url: string): string {
    try {
      return new URL(url).host;
    } catch {
      return '';
    }
  }

  /** Connections open to `server` by downloads other than `except`. */
  connectionsTo(server: string, except: unknown = null): number {
    let n = 0;
    for (const e of this.live.values()) {
      if (e === except || e.runner === except) continue;
      const url = e.runner?.currentUrl ?? e.item?.getURL() ?? '';
      if (this.serverOf(url) !== server) continue;
      n += e.runner ? e.runner.connections : e.item && e.row.state === 'progressing' ? 1 + (e.trial ? 1 : 0) : 0;
    }
    return n;
  }

  /** Whether this Chromium download may switch to parts, before any trial. */
  private eligibility(entry: Entry, resumed: boolean): MultipartDecision | null {
    const item = entry.item!;
    const chain = item.getURLChain();
    const url = chain[chain.length - 1] ?? item.getURL();
    if (!this.multipartEnabled) return 'disabled';
    if (resumed) return 'resumed';
    if (!/^https?:/i.test(url)) return 'not-http';
    if (chain.some((u) => this.postUrls.has(u))) return 'post';
    const total = item.getTotalBytes();
    if (total <= 0) return 'unknown-size';
    if (total < MIN_MULTIPART_BYTES) return 'small';
    if (!hasValidator(validatorFrom(item.getETag(), item.getLastModifiedTime()))) return 'no-validator';
    return null;
  }

  private considerParts(entry: Entry, resumed: boolean): void {
    const no = this.eligibility(entry, resumed);
    if (no) {
      entry.decision = no;
      return;
    }
    const ctl = new AbortController();
    entry.trial = ctl;
    void this.trial(entry, ctl.signal)
      .catch((e: unknown) => {
        entry.decision = 'trial-failed';
        entry.trialProblem = `error: ${problemText(e)}`;
      })
      .finally(() => {
        if (entry.trial === ctl) entry.trial = null;
      });
  }

  private async trial(entry: Entry, signal: AbortSignal): Promise<void> {
    const item = entry.item!;
    const r0 = item.getReceivedBytes();
    const t0 = performance.now();
    await delay(TRIAL_WAIT_MS, signal);
    if (signal.aborted || entry.item !== item || item.getState() !== 'progressing' || entry.want !== 'run') {
      entry.decision = 'finished-first';
      return;
    }
    let r1 = item.getReceivedBytes();
    let t1 = performance.now();
    const alone = ((r1 - r0) / (t1 - t0)) * 1000;
    const total = item.getTotalBytes();
    const chain = item.getURLChain();
    const url = chain[chain.length - 1]!;
    if (this.connectionsTo(this.serverOf(url), entry) + 2 > MAX_PARTS_PER_SERVER) {
      entry.decision = 'busy-server';
      return;
    }
    // The trial asks for the last quarter of what is left, which becomes the last part.
    const start = r1 + Math.floor(((total - r1) * (START_PARTS - 1)) / START_PARTS);
    if (total - start < MIN_SPLIT_BYTES || start - r1 < MIN_SPLIT_BYTES) {
      entry.decision = 'small';
      return;
    }
    const engine = this.loadEngine();
    const dir = join(app.getPath('temp'), 'treebrower-trials');
    await mkdir(dir, { recursive: true });
    const file = join(dir, `${process.pid}-${Math.abs(entry.row.id)}-${Date.now()}.part`);
    const cookies = chain.every((u) => sameSite(u, chain[0]!));
    const validator = validatorFrom(item.getETag(), item.getLastModifiedTime());
    const ses = this.sessions[entry.isPrivate ? 'private' : 'normal']!;
    try {
      // Both downloads are measured together from the moment the trial's data starts.
      const onStart = () => {
        r1 = item.getReceivedBytes();
        t1 = performance.now();
      };
      const res = await engine.runTrial({ session: ses, url, pageUrl: entry.pageUrl, cookies, start, total, validator, file, ms: TRIAL_MS, headerMs: TRIAL_HEADER_MS, onStart, signal });
      const t2 = performance.now();
      const together = ((item.getReceivedBytes() - r1 + res.bytes) / (t2 - t1)) * 1000;
      const stillRunning = !signal.aborted && entry.item === item && item.getState() === 'progressing' && entry.want === 'run';
      if (res.check !== 'ok') {
        entry.decision = 'trial-failed';
        entry.trialProblem = `response: ${res.check} (${res.reason})`;
      }
      else if (!stillRunning || item.getReceivedBytes() >= start) entry.decision = 'finished-first';
      else if (together < alone * TRIAL_GAIN) entry.decision = 'not-faster';
      else await this.handOff(entry, { url, cookies, validator, chain, trialStart: start, trialBytes: res.bytes, trialFile: file });
    } finally {
      await rm(file, { force: true });
    }
  }

  /**
   * Moves a Chromium download to the parts: keeps the bytes Chromium wrote (a hard link to
   * its file, which Chromium deletes on cancel, or a copy), adds the trial's bytes, and
   * starts the parts for the rest. Chromium's download is cancelled only after all of that worked.
   */
  private async handOff(
    entry: Entry,
    t: { url: string; cookies: boolean; validator: ReturnType<typeof validatorFrom>; chain: string[]; trialStart: number; trialBytes: number; trialFile: string },
  ): Promise<void> {
    const item = entry.item!;
    const path = item.getSavePath();
    const total = item.getTotalBytes();
    const temp = path + TEMP_SUFFIX;
    item.pause();
    await waitUntil(() => item.isPaused() || item.getState() !== 'progressing', 2000);
    const resume = () => {
      if (entry.item === item && entry.want === 'run' && item.getState() === 'progressing') item.resume();
    };
    if (item.getState() !== 'progressing') return;
    let kept = 0;
    let fh: FileHandle | null = null;
    rmSync(temp, { force: true });
    try {
      kept = Math.min(item.getReceivedBytes(), statSync(path).size, t.trialStart);
    } catch {
      kept = 0;
    }
    // A hard link keeps Chromium's bytes without copying them (see useHardLinks).
    if (kept > 0 && this.useHardLinks) {
      try {
        linkSync(path, temp);
        fh = await open(temp, 'r+');
      } catch {
        // No hard links on this drive (FAT, some network drives).
        await fh?.close().catch(() => {});
        fh = null;
        rmSync(temp, { force: true });
      }
    }
    // Otherwise copy what Chromium wrote (its download is paused).
    if (!fh) kept = await copyStart(path, temp, kept);
    try {
      fh ??= await open(temp, 'r+');
      try {
        await fh.truncate(total);
        // The trial's bytes go to their place in the file.
        if (t.trialBytes > 0) {
          const src = await open(t.trialFile, 'r');
          try {
            const buf = Buffer.allocUnsafe(1024 * 1024);
            for (let off = 0; off < t.trialBytes;) {
              const { bytesRead } = await src.read(buf, 0, Math.min(buf.length, t.trialBytes - off), off);
              if (bytesRead <= 0) break;
              await fh.write(buf, 0, bytesRead, t.trialStart + off);
              off += bytesRead;
            }
          } finally {
            await src.close();
          }
        }
        await fh.datasync();
      } finally {
        await fh.close();
      }
    } catch (e) {
      // Not enough room for the whole file, or the folder went away: Chromium goes on.
      rmSync(temp, { force: true });
      entry.decision = 'trial-failed';
      entry.trialProblem = `preparing the file: ${problemText(e)}`;
      resume();
      return;
    }
    if (entry.item !== item || item.getState() !== 'progressing' || entry.want !== 'run') {
      rmSync(temp, { force: true });
      resume();
      return;
    }
    const parts: Part[] = [
      // What Chromium already wrote: a finished part, so the parts always cover the file.
      ...(kept > 0 ? [{ start: 0, end: kept - 1, pos: kept }] : []),
      ...planParts(kept, t.trialStart, START_PARTS - 1),
      { start: t.trialStart, end: total - 1, pos: t.trialStart + t.trialBytes },
    ];
    const info: DownloadJobInfo = {
      sourceUrl: t.url, pageUrl: entry.pageUrl, cookies: t.cookies, etag: t.validator.etag, lastModified: t.validator.lastModified, urlChain: t.chain, job: '',
    };
    this.saveJob(entry, info, parts);
    // Accepted: Chromium's download can go now.
    entry.handedOff = true;
    entry.item = null;
    item.cancel();
    this.releaseTab(entry);
    entry.row.engine = 'parts';
    entry.decision = 'parts';
    entry.row.canResume = true;
    this.persist(entry, true);
    this.startRunner(entry, info, parts, temp);
  }

  private saveJob(entry: Entry, info: DownloadJobInfo, parts: StoredPart[]): void {
    if (entry.isPrivate) this.privateJobs.set(entry.row.id, { info, parts: parts.map((p) => ({ ...p })) });
    else {
      this.store.setJobInfo(entry.row.id, info);
      this.store.setParts(entry.row.id, parts);
    }
  }

  private jobOf(entry: Entry): { info: DownloadJobInfo; parts: StoredPart[] } | null {
    if (entry.isPrivate) return this.privateJobs.get(entry.row.id) ?? null;
    const info = this.store.jobInfo(entry.row.id);
    return info ? { info, parts: this.store.parts(entry.row.id) } : null;
  }

  private startRunner(entry: Entry, info: DownloadJobInfo, parts: Part[], temp: string): void {
    const engine = this.loadEngine();
    const ses = this.sessions[entry.isPrivate ? 'private' : 'normal'];
    if (!ses) return;
    const row = entry.row;
    const job: InstanceType<typeof engine.MultipartJob> = new engine.MultipartJob(
      {
        session: ses, url: info.sourceUrl, originUrl: info.urlChain[0] ?? row.url, pageUrl: info.pageUrl, cookies: info.cookies,
        temp, path: row.path, total: row.total, validator: { etag: info.etag, lastModified: info.lastModified }, parts,
        bucket: entry.bucket, global: this.global,
      },
      {
        progress: () => {
          if (entry.runner !== job) return;
          row.received = job.received;
          row.speed = job.speed;
          row.connections = job.connections;
          this.persist(entry, false);
          this.host.changed();
        },
        persist: (p, url) => {
          if (entry.runner !== job && !this.quitting) return;
          const cur = this.jobOf(entry);
          const next = { ...(cur?.info ?? info), sourceUrl: url };
          if (entry.isPrivate) this.privateJobs.set(row.id, { info: next, parts: p });
          else {
            if (!cur || cur.info.sourceUrl !== url) this.store.setJobInfo(row.id, next);
            this.store.setParts(row.id, p);
          }
          row.received = job.received;
          this.persist(entry, this.quitting);
        },
        finished: () => {
          if (entry.runner !== job) return;
          entry.runner = null;
          row.state = 'completed';
          row.received = row.total;
          row.speed = 0;
          row.connections = 0;
          row.canResume = false;
          row.problem = null;
          this.persist(entry, true);
          if (!entry.isPrivate) this.store.clearParts(row.id);
          else this.privateJobs.delete(row.id);
          if (this.live.get(row.id) === entry) this.live.delete(row.id);
          this.mark(row.path, row.url, entry.pageUrl, entry.isPrivate);
          this.pump();
          this.host.changed();
        },
        failed: (problem) => {
          if (entry.runner !== job) return;
          this.runnerFailed(entry, problem);
        },
        allowedParts: () => Math.max(1, MAX_PARTS_PER_SERVER - this.connectionsTo(this.serverOf(job.currentUrl), entry)),
      },
    );
    entry.runner = job;
    row.engine = 'parts';
    row.state = 'progressing';
    row.problem = null;
    row.waiting = null;
    entry.want = 'run';
    void job.start();
    this.host.changed();
  }

  private runnerFailed(entry: Entry, problem: JobProblem): void {
    const row = entry.row;
    entry.runner = null;
    row.speed = 0;
    row.connections = 0;
    if (problem === 'changed' || problem === 'server') {
      // The file changed on the server, or the server stopped honouring ranges: start over
      // with a fresh download, and say so.
      this.restartFresh(entry, problem === 'changed' ? 'changed' : 'restarted');
      return;
    }
    row.state = 'interrupted';
    row.problem = problem as DownloadProblem;
    row.canResume = problem === 'network' || problem === 'no-space';
    this.persist(entry, true);
    if (problem === 'network') this.scheduleAutoRetry(entry);
    this.pump();
    this.host.changed();
  }

  /** Starts a download from scratch through Chromium (its trial may move it to parts again). */
  private restartFresh(entry: Entry, notice: 'changed' | 'restarted'): void {
    const row = entry.row;
    rmSync(row.path + TEMP_SUFFIX, { force: true });
    const job = this.jobOf(entry);
    if (entry.isPrivate) this.privateJobs.delete(row.id);
    else this.store.clearParts(row.id);
    row.engine = 'chromium';
    row.notice = notice;
    row.received = 0;
    row.state = 'interrupted';
    row.problem = null;
    this.persist(entry, true);
    if (this.live.get(row.id) === entry) this.live.delete(row.id);
    const url = job?.info.urlChain[0] ?? row.url;
    this.startOver(row, entry.isPrivate, url);
    this.host.changed();
  }

  private scheduleAutoRetry(entry: Entry): void {
    if (entry.retryTimer || entry.autoRetries >= AUTO_RETRY_MS.length || this.quitting) return;
    if (entry.row.problem !== 'network' && entry.row.problem !== null) return;
    const wait = AUTO_RETRY_MS[entry.autoRetries++]!;
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null;
      if (entry.row.state === 'interrupted' && entry.want === 'run' && this.live.get(entry.row.id) === entry) this.retry(entry.row, entry.isPrivate);
    }, wait);
    entry.retryTimer.unref?.();
  }

  // ---------------------------------------------------------------- queue

  private waitReason(): 'queue' | 'schedule' {
    return this.scheduleAllows() ? 'queue' : 'schedule';
  }

  private scheduleAllows(): boolean {
    const s = this.host.settings();
    return !s.downloadScheduleEnabled || scheduleOpen(new Date(), s.downloadScheduleStart, s.downloadScheduleStop);
  }

  private runningCount(except?: Entry): number {
    let n = 0;
    for (const e of this.live.values()) if (e !== except && e.want === 'run' && (e.item || e.runner) && e.row.state === 'progressing') n++;
    return n;
  }

  private mayRunNow(entry: Entry): boolean {
    if (entry.forced) return true;
    return this.scheduleAllows() && this.runningCount(entry) < this.host.settings().downloadsMaxActive;
  }

  /** Starts waiting downloads while there is room. */
  private pump(): void {
    if (this.quitting || !this.scheduleAllows()) return;
    const max = this.host.settings().downloadsMaxActive;
    const waiting = [...this.live.values()].filter((e) => e.want === 'queue').sort((a, b) => a.row.startTime - b.row.startTime);
    for (const e of waiting) {
      if (this.runningCount() >= max) break;
      this.run(e);
    }
  }

  private run(entry: Entry): void {
    entry.want = 'run';
    const row = entry.row;
    row.waiting = null;
    if (entry.item) {
      row.state = 'progressing';
      if (entry.item.getState() !== 'interrupted' || entry.item.canResume()) entry.item.resume();
      entry.lastBytes = entry.item.getReceivedBytes();
      this.persist(entry, true);
      if (entry.decision === 'pending' && !entry.trial) this.considerParts(entry, false);
    } else if (entry.runner) {
      row.state = 'progressing';
      void entry.runner.start();
    } else {
      // Waiting from an earlier run: continue it as Retry would.
      if (this.live.get(row.id) === entry && row.engine !== 'parts' && row.engine !== 'video') this.live.delete(row.id);
      if (row.state === 'queued') row.state = 'interrupted';
      this.retry(row, entry.isPrivate, entry.forced);
      return;
    }
    this.updateThrottle();
    this.host.changed();
  }

  private hold(entry: Entry, to: 'pause' | 'queue', waiting: 'queue' | 'schedule' = 'queue'): void {
    entry.want = to;
    entry.trial?.abort();
    const row = entry.row;
    if (row.state !== 'interrupted' || to === 'queue') row.state = to === 'pause' ? 'paused' : 'queued';
    row.waiting = to === 'queue' ? waiting : null;
    row.speed = 0;
    row.connections = 0;
    if (entry.item && entry.item.getState() === 'progressing' && !entry.item.isPaused()) entry.item.pause();
    if (entry.runner) void entry.runner.pause();
    if (entry.retryTimer) clearTimeout(entry.retryTimer);
    entry.retryTimer = null;
    this.persist(entry, true);
    this.host.changed();
  }

  /** Settings that the queue, the limits and the schedule follow. */
  settingsChanged(): void {
    const s = this.host.settings();
    this.global.setRate(s.downloadSpeedLimit * 1024);
    if (this.scheduleTimer) clearTimeout(this.scheduleTimer);
    this.scheduleTimer = null;
    if (s.downloadScheduleEnabled) {
      const wait = msToNextBoundary(new Date(), s.downloadScheduleStart, s.downloadScheduleStop);
      this.scheduleTimer = setTimeout(() => this.settingsChanged(), Math.min(wait + 500, 2 ** 31 - 1));
      this.scheduleTimer.unref?.();
      if (!this.scheduleAllows()) {
        // Outside the hours: running downloads wait for the next start (unless started by hand).
        for (const e of this.live.values()) if (e.want === 'run' && !e.forced && e.row.state === 'progressing') this.hold(e, 'queue', 'schedule');
      }
    }
    // Over the limit of running downloads (the setting went down): the newest wait.
    const running = [...this.live.values()].filter((e) => e.want === 'run' && !e.forced && e.row.state === 'progressing').sort((a, b) => a.row.startTime - b.row.startTime);
    for (const e of running.slice(s.downloadsMaxActive)) this.hold(e, 'queue');
    for (const e of this.live.values()) if (e.want === 'queue') e.row.waiting = this.waitReason();
    this.pump();
    this.updateThrottle();
    this.host.changed();
  }

  /**
   * Chromium has no speed limit of its own: a limited Chromium download is paused for as
   * long as the bucket says, four times a second. The timer runs only while one needs it.
   */
  private updateThrottle(): void {
    const needed = [...this.live.values()].some((e) => e.item && e.want === 'run' && (this.global.limit > 0 || e.bucket.limit > 0));
    if (needed && !this.throttleTimer) {
      for (const e of this.live.values()) if (e.item) e.lastBytes = e.item.getReceivedBytes();
      this.throttleTimer = setInterval(() => this.throttleTick(), THROTTLE_TICK_MS);
    } else if (!needed && this.throttleTimer) {
      clearInterval(this.throttleTimer);
      this.throttleTimer = null;
      for (const e of this.live.values()) {
        if (e.item && e.throttledUntil > 0) {
          e.throttledUntil = 0;
          if (e.want === 'run' && e.item.isPaused()) e.item.resume();
        }
      }
    }
  }

  private throttleTick(): void {
    const now = performance.now();
    for (const e of this.live.values()) {
      const item = e.item;
      if (!item || e.want !== 'run' || item.getState() !== 'progressing') continue;
      const got = item.getReceivedBytes();
      const n = Math.max(0, got - e.lastBytes);
      e.lastBytes = got;
      const wait = Math.max(this.global.take(n), e.bucket.take(n));
      if (e.throttledUntil > 0 && now >= e.throttledUntil) {
        e.throttledUntil = 0;
        if (wait === 0) item.resume();
      }
      if (wait > 0) {
        e.throttledUntil = now + wait;
        if (!item.isPaused()) item.pause();
      }
      // Average speed under the limit, since Chromium's own figure stalls while paused.
      e.row.speed = Math.round((n / THROTTLE_TICK_MS) * 1000 * 0.3 + e.row.speed * 0.7);
    }
  }

  // ---------------------------------------------------------------- list and actions

  private withLive(r: DownloadRow): DownloadRow {
    const l = this.live.get(r.id);
    if (!l) return r;
    const row = { ...l.row };
    if (l.item) row.canResume = l.item.canResume();
    if (l.runner) {
      row.received = l.runner.received;
      row.speed = l.row.state === 'progressing' ? l.runner.speed : 0;
      row.connections = l.row.state === 'progressing' ? l.runner.connections : 0;
      row.canResume = true;
      if (l.row.engine === 'video') {
        row.segments = l.runner.segments?.() ?? null;
        row.total = Math.max(l.runner.total, row.received);
      }
    }
    return row;
  }

  list(isPrivate: boolean): DownloadRow[] {
    if (isPrivate) return this.privateRows.map((r) => this.withLive(r));
    return this.store.list().map((r) => this.withLive(r));
  }

  /** Running downloads together; torrents are added by the caller (window state). */
  totals(isPrivate: boolean): { active: number; received: number; total: number; unknown: boolean; speed: number } {
    let active = 0;
    let received = 0;
    let total = 0;
    let speed = 0;
    let unknown = false;
    for (const l of this.live.values()) {
      if (l.isPrivate !== isPrivate || l.row.state !== 'progressing') continue;
      active++;
      const r = this.withLive(l.row);
      received += r.received;
      speed += r.speed;
      if (r.total > 0) total += r.total;
      else unknown = true;
    }
    return { active, received, total, unknown, speed };
  }

  summary(isPrivate: boolean): DownloadSummary {
    const t = this.totals(isPrivate);
    return { active: t.active, progress: t.active === 0 ? 0 : t.unknown || t.total === 0 ? -1 : t.received / t.total, speed: t.speed };
  }

  details(id: number, isPrivate: boolean): DownloadDetails | null {
    const row = this.find(id, isPrivate);
    if (!row) return null;
    const l = this.live.get(id);
    let job: { info: DownloadJobInfo | null; parts: StoredPart[] } | null = null;
    if (l) job = this.jobOf(l);
    else if (row.engine !== 'chromium' && !isPrivate) job = { info: this.store.jobInfo(id), parts: this.store.parts(id) };
    const parts: DownloadPartInfo[] = l?.runner
      ? l.runner.partInfo()
      : (job?.parts ?? []).map((p) => ({ start: p.start, end: p.end, pos: p.pos, active: false, speed: 0 }));
    return {
      id,
      url: row.url,
      source: l?.runner?.currentUrl ?? job?.info?.sourceUrl ?? l?.item?.getURLChain().slice(-1)[0] ?? row.url,
      engine: row.engine,
      parts,
      segments: l?.runner?.segments?.() ?? null,
    };
  }

  /** Why the download stayed with Chromium or moved to parts (tests). */
  decisionOf(id: number): MultipartDecision | null {
    return this.live.get(id)?.decision ?? null;
  }

  /** Why a download's trial failed, if it did (see Entry.trialProblem). */
  trialProblemOf(id: number): string {
    return this.live.get(id)?.trialProblem ?? '';
  }

  private find(id: number, isPrivate: boolean): DownloadRow | null {
    if ((id < 0) !== isPrivate) return null;
    const l = this.live.get(id);
    if (l) return l.row;
    if (isPrivate) return this.privateRows.find((r) => r.id === id) ?? null;
    return this.store.get(id);
  }

  action(id: number, action: DownloadAction, isPrivate: boolean): void {
    const row = this.find(id, isPrivate);
    if (!row) return;
    const entry = this.live.get(id) ?? null;
    const item = entry?.item ?? null;
    switch (action) {
      case 'pause':
        if (entry && entry.want !== 'pause' && row.state !== 'interrupted') this.hold(entry, 'pause');
        break;
      case 'resume':
        if (entry && (item || entry.runner)) {
          if (this.mayRunNow(entry)) this.run(entry);
          else this.hold(entry, 'queue', this.waitReason());
        } else this.retry(row, isPrivate);
        break;
      case 'start-now':
        if (entry) {
          entry.forced = true;
          this.run(entry);
        }
        break;
      case 'retry':
        this.retry(row, isPrivate);
        break;
      case 'cancel':
        if (entry) {
          entry.trial?.abort();
          if (entry.retryTimer) clearTimeout(entry.retryTimer);
          entry.retryTimer = null;
          if (item) item.cancel();
          else this.cancelRunner(entry);
        }
        break;
      case 'open':
        if (row.state === 'completed' && existsSync(row.path)) void this.openFile(row.path, row.filename, isPrivate);
        break;
      case 'show':
        if (existsSync(row.path)) shell.showItemInFolder(row.path);
        else if (existsSync(dirname(row.path))) void shell.openPath(dirname(row.path));
        break;
      case 'remove':
        if (entry && (item || entry.runner?.running)) return;
        if (entry) this.live.delete(id);
        this.dropPartial(row);
        if (isPrivate) {
          this.privateRows = this.privateRows.filter((r) => r.id !== id);
          this.privateResume.delete(id);
          this.privateJobs.delete(id);
        } else {
          this.store.remove(id);
        }
        break;
    }
    this.host.changed();
  }

  // ---------------------------------------------------------------- video downloads

  /**
   * Starts a video download that TreeBrower fetches itself (HLS or DASH). It joins the queue
   * like any download. Returns the new row's id.
   */
  startVideo(o: { plan: StreamPlan; filename: string; isPrivate: boolean; tab: Tab | null; url: string }): number {
    const { dir, fallback } = this.targetDir();
    const path = uniquePath(dir, safeFilename(o.filename), this.takenPaths());
    const row: DownloadRow = {
      id: 0, url: o.url, filename: basename(path), path, state: 'queued', received: 0, total: o.plan.estimate, startTime: Date.now(),
      canResume: true, speed: 0, problem: null, notice: fallback ? 'folder-fallback' : null, kind: 'video', engine: 'video', category: 'video',
      speedLimit: 0, connections: 0, waiting: null, sha256: '', expectedSha256: '', shaState: 'none',
    };
    if (o.isPrivate) {
      row.id = this.nextPrivateId--;
      this.privateRows.unshift(row);
      this.privateRowsTrim();
    } else row.id = this.store.insert(row);
    const entry = this.newEntry(row, o.isPrivate, null, o.tab, 'run');
    entry.pageUrl = o.plan.pageUrl;
    this.live.set(row.id, entry);
    this.saveJob(entry, {
      sourceUrl: o.url, pageUrl: o.plan.pageUrl, cookies: false, etag: '', lastModified: '', urlChain: [], job: JSON.stringify({ plan: o.plan }),
    }, []);
    if (!this.mayRunNow(entry)) {
      entry.want = 'queue';
      row.waiting = this.waitReason();
      this.persist(entry, true);
      this.host.changed();
      return row.id;
    }
    this.startVideoRunner(entry, o.plan, null);
    return row.id;
  }

  private videoJobOf(entry: Entry): { plan: StreamPlan; state: VideoJobState | null } | null {
    const job = this.jobOf(entry);
    if (!job) return null;
    const state = parseJobState(job.info.job);
    if (state) return { plan: state.plan, state };
    try {
      const plan = (JSON.parse(job.info.job) as { plan?: StreamPlan }).plan;
      return plan && parseJobState(JSON.stringify({ plan, counts: [], done: [], phase: 'segments' })) ? { plan, state: null } : null;
    } catch {
      return null;
    }
  }

  private retryVideo(row: DownloadRow, isPrivate: boolean, forced: boolean, old: Entry | null): void {
    const entry = old ?? this.newEntry(row, isPrivate, null, null, 'run');
    entry.forced = forced || entry.forced;
    entry.want = 'run';
    this.live.set(row.id, entry);
    const job = this.videoJobOf(entry);
    if (!job) {
      row.state = 'interrupted';
      row.problem = 'server';
      row.canResume = false;
      this.persist(entry, true);
      this.live.delete(row.id);
      this.host.changed();
      return;
    }
    if (row.state === 'cancelled') {
      rmSync(row.path + VIDEO_TEMP_SUFFIX, { recursive: true, force: true });
      job.state = null;
    }
    entry.pageUrl = job.plan.pageUrl;
    if (!this.mayRunNow(entry)) {
      entry.want = 'queue';
      row.state = 'queued';
      row.waiting = this.waitReason();
      this.persist(entry, true);
      this.host.changed();
      return;
    }
    this.startVideoRunner(entry, job.plan, job.state);
  }

  private startVideoRunner(entry: Entry, plan: StreamPlan, state: VideoJobState | null): void {
    const engine = this.loadEngine();
    const ses = this.sessions[entry.isPrivate ? 'private' : 'normal'];
    if (!ses) return;
    const row = entry.row;
    const job: InstanceType<typeof engine.VideoJob> = new engine.VideoJob(
      { session: ses, plan, state, path: row.path, bucket: entry.bucket, global: this.global },
      {
        progress: () => {
          if (entry.runner !== job) return;
          row.received = job.received;
          row.speed = job.speed;
          row.connections = job.connections;
          this.persist(entry, false);
          this.host.changed();
        },
        persist: (s) => {
          if (entry.runner !== job && !this.quitting) return;
          const cur = this.jobOf(entry);
          if (!cur) return;
          const info = { ...cur.info, job: JSON.stringify(s) };
          if (entry.isPrivate) this.privateJobs.set(row.id, { info, parts: [] });
          else this.store.setJobInfo(row.id, info);
          row.received = job.received;
          this.persist(entry, this.quitting);
        },
        restarted: () => {
          row.notice = 'changed';
          row.received = 0;
          this.host.changed();
        },
        finished: (size) => {
          if (entry.runner !== job) return;
          entry.runner = null;
          row.state = 'completed';
          row.received = size;
          row.total = size;
          row.speed = 0;
          row.connections = 0;
          row.canResume = false;
          row.problem = null;
          this.persist(entry, true);
          if (entry.isPrivate) this.privateJobs.delete(row.id);
          if (this.live.get(row.id) === entry) this.live.delete(row.id);
          this.mark(row.path, row.url, entry.pageUrl, entry.isPrivate);
          this.pump();
          this.host.changed();
        },
        failed: (problem) => {
          if (entry.runner !== job) return;
          entry.runner = null;
          row.speed = 0;
          row.connections = 0;
          row.state = 'interrupted';
          row.problem = problem;
          row.canResume = problem === 'network' || problem === 'no-space' || problem === 'no-folder';
          this.persist(entry, true);
          if (problem === 'network') this.scheduleAutoRetry(entry);
          this.pump();
          this.host.changed();
        },
        remux: (inputs, out, container) => remuxVideo(inputs, out, container),
      },
    );
    entry.runner = job;
    row.engine = 'video';
    row.state = 'progressing';
    row.problem = null;
    row.waiting = null;
    entry.want = 'run';
    void job.start();
    this.host.changed();
  }

  private cancelRunner(entry: Entry): void {
    const row = entry.row;
    const runner = entry.runner;
    entry.runner = null;
    entry.want = 'pause';
    row.state = 'cancelled';
    row.speed = 0;
    row.connections = 0;
    row.canResume = false;
    row.waiting = null;
    if (this.live.get(row.id) === entry) this.live.delete(row.id);
    if (runner) void runner.cancel();
    rmSync(row.path + TEMP_SUFFIX, { force: true });
    if (row.engine === 'video') void rm(row.path + VIDEO_TEMP_SUFFIX, { recursive: true, force: true });
    if (entry.isPrivate) this.privateJobs.delete(row.id);
    else this.store.clearParts(row.id);
    this.persist(entry, true);
    this.pump();
  }

  bulk(action: DownloadBulkAction, isPrivate: boolean): void {
    for (const r of this.list(isPrivate)) {
      if (action === 'pause' && (r.state === 'progressing' || r.state === 'queued')) this.action(r.id, 'pause', isPrivate);
      else if (action === 'resume' && r.state === 'paused') this.action(r.id, 'resume', isPrivate);
      else if (action === 'cancel' && (r.state === 'progressing' || r.state === 'paused' || r.state === 'queued')) this.action(r.id, 'cancel', isPrivate);
      else if (action === 'retry' && r.state === 'interrupted') this.action(r.id, 'retry', isPrivate);
    }
  }

  /** This download's own speed limit, in KB per second (0 = none). */
  setLimit(id: number, kbps: number, isPrivate: boolean): void {
    const row = this.find(id, isPrivate);
    if (!row) return;
    row.speedLimit = Math.max(0, Math.floor(kbps)) * 1024;
    const entry = this.live.get(id);
    if (entry) {
      entry.row.speedLimit = row.speedLimit;
      entry.bucket.setRate(row.speedLimit);
      this.persist(entry, true);
    } else if (!isPrivate) {
      this.store.update(row);
    }
    this.updateThrottle();
    this.host.changed();
  }

  /** Download a link the user pasted. Only http and https. */
  addLink(url: string, isPrivate: boolean): boolean {
    const ses = this.sessions[isPrivate ? 'private' : 'normal'];
    if (!ses || !/^https?:\/\//i.test(url)) return false;
    ses.downloadURL(url);
    return true;
  }

  /** Marks a finished file as from the internet; Open waits for the mark. */
  private mark(path: string, url: string, pageUrl: string, isPrivate: boolean): void {
    const p = markFromInternet(path, url, pageUrl, isPrivate).finally(() => {
      if (this.marks.get(path) === p) this.marks.delete(path);
    });
    this.marks.set(path, p);
  }

  /** Resolves once the finished file at `path` carries its mark (tests). */
  marked(path: string): Promise<void> {
    return this.marks.get(path) ?? Promise.resolve();
  }

  private async openFile(path: string, filename: string, isPrivate: boolean): Promise<void> {
    // Never opened on its own: only from the Open button, and programs ask first.
    await this.marks.get(path);
    if (/\.torrent$/i.test(filename) && this.host.openTorrent(path, isPrivate)) return;
    if (isProgram(filename) && !(await this.host.confirmOpenProgram(filename))) return;
    await shell.openPath(path);
  }

  /** Checks the finished file's SHA-256 in a utility process; `expected` may be ''. */
  verify(id: number, expected: string, isPrivate: boolean): void {
    const row = this.find(id, isPrivate);
    if (!row || row.state !== 'completed' || !existsSync(row.path)) return;
    const want = expected.trim().toLowerCase();
    row.expectedSha256 = want;
    row.shaState = 'checking';
    this.host.changed();
    const done = (sha: string, state: 'ok' | 'mismatch' | 'error' | 'none') => {
      row.sha256 = sha;
      row.expectedSha256 = want;
      row.shaState = state;
      if (!isPrivate) this.store.setSha(id, sha, want, state);
      this.host.changed();
    };
    void hashFile(row.path).then(
      (sha) => done(sha, want ? (sha === want ? 'ok' : 'mismatch') : 'none'),
      () => done('', 'error'),
    );
  }

  /**
   * Retry an interrupted or cancelled download: resume it where the server allows that,
   * otherwise download it again from the start into the same file.
   */
  private retry(row: DownloadRow, isPrivate: boolean, forced = false): void {
    const l = this.live.get(row.id);
    if (l?.item) {
      if (l.item.getState() === 'interrupted' && l.item.canResume()) {
        l.want = 'run';
        l.item.resume();
      }
      return;
    }
    if (l?.runner) return;
    if (row.state !== 'interrupted' && row.state !== 'cancelled' && row.state !== 'queued') return;
    const ses = this.sessions[isPrivate ? 'private' : 'normal'];
    if (!ses) return;
    if (row.engine === 'parts' && row.state !== 'cancelled') {
      this.retryParts(row, isPrivate, forced, l ?? null);
      return;
    }
    if (row.engine === 'video') {
      this.retryVideo(row, isPrivate, forced, l ?? null);
      return;
    }
    const kept = row.path + PARTIAL_SUFFIX;
    try {
      if (existsSync(kept) && !existsSync(row.path)) renameSync(kept, row.path);
    } catch {
      /* resumes from nothing: a full download */
    }
    const info = isPrivate ? this.privateResume.get(row.id) ?? null : this.store.resumeInfo(row.id);
    const onDisk = row.state === 'interrupted' && this.isOwnPartial(row) ? statSync(row.path).size : 0;
    if (info && info.urlChain.length > 0 && (info.etag || info.lastModified) && onDisk > 0 && row.received > 0) {
      const offset = Math.min(row.received, onDisk);
      this.remember(`path:${row.path}`, { row, isPrivate, resume: true, offset });
      ses.createInterruptedDownload({
        path: row.path,
        urlChain: info.urlChain,
        mimeType: info.mime,
        offset,
        length: row.total,
        lastModified: info.lastModified,
        eTag: info.etag,
        startTime: row.startTime / 1000,
      });
      return;
    }
    this.startOver(row, isPrivate, row.url);
  }

  private remember(key: string, p: Omit<Pending, 'timer'>): void {
    const old = this.pending.get(key);
    if (old) clearTimeout(old.timer);
    const timer = setTimeout(() => this.pending.delete(key), PENDING_MS);
    timer.unref?.();
    this.pending.set(key, { ...p, timer });
  }

  /** Download again from the start into the same file (a file someone else put there is kept). */
  private startOver(row: DownloadRow, isPrivate: boolean, url: string): void {
    const ses = this.sessions[isPrivate ? 'private' : 'normal'];
    if (!ses) return;
    if (existsSync(row.path)) {
      if (this.isOwnPartial(row)) rmSync(row.path, { force: true });
      else {
        row.path = uniquePath(dirname(row.path), row.filename, this.takenPaths());
        row.filename = basename(row.path);
      }
    }
    if (row.state === 'interrupted' && row.received > 0 && row.notice !== 'changed') row.notice = 'restarted';
    row.received = 0;
    this.remember(`url:${url}`, { row, isPrivate, resume: false, offset: 0 });
    ses.downloadURL(url);
  }

  /** Continues a multi-part download from its saved parts, or starts over if they don't fit the file. */
  private retryParts(row: DownloadRow, isPrivate: boolean, forced: boolean, old: Entry | null): void {
    const entry = old ?? this.newEntry(row, isPrivate, null, null, 'run');
    entry.forced = forced || entry.forced;
    entry.want = 'run';
    this.live.set(row.id, entry);
    const job = this.jobOf(entry);
    const temp = row.path + TEMP_SUFFIX;
    let ok = false;
    try {
      ok = !!job && existsSync(temp) && statSync(temp).size === row.total && partsValid(job.parts, row.total);
    } catch {
      ok = false;
    }
    if (!job || !ok) {
      this.restartFresh(entry, 'restarted');
      return;
    }
    if (!this.mayRunNow(entry)) {
      entry.want = 'queue';
      row.state = 'queued';
      row.waiting = this.waitReason();
      this.persist(entry, true);
      this.host.changed();
      return;
    }
    entry.pageUrl = job.info.pageUrl;
    this.startRunner(entry, job.info, job.parts.map((p) => ({ ...p })), temp);
  }

  /** A file at the row's path that only this unfinished download can have written. */
  private isOwnPartial(row: DownloadRow): boolean {
    if (row.state === 'completed' || !existsSync(row.path)) return false;
    const others = [...this.live.values()].some((l) => l.row.id !== row.id && l.row.path === row.path)
      || (row.id > 0 ? this.store.list().some((r) => r.id !== row.id && r.path === row.path && r.state === 'completed') : false);
    if (others) return false;
    try {
      const st = statSync(row.path);
      return st.isFile() && (row.total <= 0 || st.size <= row.total);
    } catch {
      return false;
    }
  }

  /** Deletes the partial files of an unfinished download that leaves the list. */
  private dropPartial(row: DownloadRow): void {
    if (row.state === 'completed') return;
    rmSync(row.path + PARTIAL_SUFFIX, { force: true });
    rmSync(row.path + TEMP_SUFFIX, { force: true });
    if (row.engine === 'video') rmSync(row.path + VIDEO_TEMP_SUFFIX, { recursive: true, force: true });
  }

  clearList(since: number): void {
    for (const row of this.store.clearRange(since)) {
      this.dropPartial(row);
      const l = this.live.get(row.id);
      if (l && !l.item && !l.runner) this.live.delete(row.id);
    }
    this.host.changed();
  }

  /** Private window downloads are forgotten when the last private window closes. */
  clearPrivate(): void {
    // Running downloads finish normally: the files are the user's.
    const running = (id: number) => {
      const l = this.live.get(id);
      return !!l && !!(l.item || l.runner);
    };
    this.privateRows = this.privateRows.filter((r) => running(r.id));
    for (const id of [...this.privateResume.keys()]) if (!running(id)) this.privateResume.delete(id);
    for (const id of [...this.privateJobs.keys()]) if (!running(id)) this.privateJobs.delete(id);
    for (const [id, l] of this.live) if (l.isPrivate && !running(id)) this.live.delete(id);
    this.sessions.private = null;
  }

  /** Downloads still running, paused or waiting. */
  get activeCount(): number {
    let n = 0;
    for (const l of this.live.values()) {
      const s = l.row.state;
      if (s === 'queued' || ((s === 'progressing' || s === 'paused') && (l.item || l.runner))) n++;
    }
    return n;
  }

  /**
   * TreeBrower is quitting: stop the normal downloads that are still running and keep
   * their progress, so Retry can resume them next time. Private downloads stop.
   */
  prepareForQuit(): void {
    if (this.quitting) return;
    this.quitting = true;
    if (this.throttleTimer) clearInterval(this.throttleTimer);
    this.throttleTimer = null;
    if (this.scheduleTimer) clearTimeout(this.scheduleTimer);
    this.scheduleTimer = null;
    for (const l of this.live.values()) {
      l.trial?.abort();
      if (l.retryTimer) clearTimeout(l.retryTimer);
      l.retryTimer = null;
      const row = l.row;
      if (l.runner) {
        l.runner.stopNow();
        l.runner = null;
        if (row.state !== 'queued') row.state = 'interrupted';
        row.problem = null;
        row.speed = 0;
        if (!l.isPrivate) this.store.update(row);
        continue;
      }
      const item = l.item;
      if (!item || l.isPrivate || row.state === 'completed' || row.state === 'cancelled') continue;
      if (!item.isPaused()) item.pause();
      this.saveResumeInfo(l);
      row.received = item.getReceivedBytes();
      row.total = item.getTotalBytes();
      if (row.state !== 'queued') row.state = 'interrupted';
      row.problem = null;
      row.speed = 0;
      try {
        if (existsSync(row.path)) {
          rmSync(row.path + PARTIAL_SUFFIX, { force: true });
          linkSync(row.path, row.path + PARTIAL_SUFFIX);
        }
      } catch {
        /* no hard links here (some network drives): the download starts over next time */
      }
      this.store.update(row);
    }
  }

  /**
   * Tests: the state a fresh start finds after prepareForQuit() (the downloads Chromium
   * dropped are interrupted rows with their partial files kept), without restarting.
   */
  restartedForTests(): void {
    this.quitting = false;
    for (const [id, l] of this.live) if (!l.isPrivate) this.live.delete(id);
    this.store.markStaleInterrupted();
    for (const row of this.store.queued()) this.live.set(row.id, this.newEntry(row, false, null, null, 'queue'));
    this.settingsChanged();
  }

  /**
   * Tests: as if TreeBrower crashed now. Running downloads stop without saving anything
   * more (Chromium's files stay where they are), then a fresh start's state is loaded.
   */
  crashForTests(): void {
    for (const l of this.live.values()) {
      l.trial?.abort();
      if (l.retryTimer) clearTimeout(l.retryTimer);
      (l.runner as unknown as { abandon?: () => void } | null)?.abandon?.();
      l.runner = null;
      if (l.item) {
        l.handedOff = true;
        l.item.pause();
      }
    }
    // Writes still waiting in the batch are lost, as in a real crash.
    this.store.dropPendingForTests();
    this.restartedForTests();
  }

  fileExists(path: string): boolean {
    return existsSync(path);
  }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done);
  });
}

async function waitUntil(fn: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!fn() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
}

/** SHA-256 of a file, computed in a utility process that exits when done. */
/** Joins a video's track files in a utility process (Mediabunny), which ends when done. */
export function remuxVideo(inputs: { path: string; take: 'video' | 'audio' | 'both' }[], out: string, container: 'mp4' | 'webm'): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = utilityProcess.fork(VIDEO_WORKER, [], { serviceName: 'TreeBrower Video Join', stdio: 'ignore' });
    let settled = false;
    child.on('message', (m: { ok?: boolean; error?: string }) => {
      settled = true;
      if (m?.ok === true) resolve();
      else reject(new Error(m?.error || 'join failed'));
      child.kill();
    });
    child.on('exit', () => {
      if (!settled) reject(new Error('join process ended'));
    });
    child.postMessage({ type: 'remux', inputs, out, container });
  });
}

export function hashFile(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = utilityProcess.fork(DL_WORKER, [], { serviceName: 'TreeBrower File Check', stdio: 'ignore' });
    let settled = false;
    child.on('message', (m: { sha256?: string; error?: string }) => {
      settled = true;
      if (typeof m?.sha256 === 'string' && /^[0-9a-f]{64}$/.test(m.sha256)) resolve(m.sha256);
      else reject(new Error(m?.error || 'hash failed'));
      child.kill();
    });
    child.on('exit', () => {
      if (!settled) reject(new Error('hash process ended'));
    });
    child.postMessage({ type: 'sha256', path });
  });
}

/** Opening a program asks first: the native dialog, outside tests. */
export async function confirmOpenProgramDialog(filename: string): Promise<boolean> {
  const r = await dialog.showMessageBox({
    type: 'warning',
    buttons: ['Open', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    message: `“${filename}” is a program.`,
    detail: 'Programs from the internet can harm your computer. Open it only if you trust where it came from.',
    noLink: true,
  });
  return r.response === 0;
}

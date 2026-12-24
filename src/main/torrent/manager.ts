// Torrents: the list, the queue, the seeding rule and the helper's lifetime.
//
// Loaded only when torrents are used (src/main/torrent/service.ts). The helper (rqbit)
// runs only while a torrent downloads, seeds or is being looked up, and stops when none
// is. Normal torrents are kept in the database and in the helper's own fast-resume files
// inside TreeBrower's profile; private-window torrents use a second helper that keeps
// nothing on disk, and are forgotten when the last private window closes.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, rmdirSync, rmSync, statfsSync } from 'node:fs';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { Helper, HelperError } from './helper.ts';
import type { StoredTorrent, TorrentFileEntry, TorrentStore } from '../db/stores.ts';
import {
  MAX_TORRENT_FILES, checkTorrentFiles, parseMagnet, seedingDone, torrentFileInfo, unsafeTorrentPath, bdecode, type BValue,
} from '../../shared/torrent.ts';
import type { Settings, TorrentPreview, TorrentPreviewFile, TorrentProblem, TorrentRow, TorrentState, TorrentsInfo } from '../../shared/types.ts';

/** Peer connections per torrent: measured against 30 and 128 on a real torrent (BENCHMARKS.md). */
const PEER_LIMIT = 60;
const POLL_MS = 1000;
/** The helper stops this long after the last torrent stopped running (tests: shorter). */
const IDLE_STOP_MS = Number(process.env.TB_TORRENT_IDLE_MS) > 0 && process.env.TB_TEST_HOOKS === '1' ? Number(process.env.TB_TORRENT_IDLE_MS) : 10_000;
/** A downloading torrent without a single peer for this long shows "No peers". */
const NO_PEERS_MS = 60_000;
const RESOLVE_TIMEOUT_MS = 120_000;
const MAX_PENDING = 5;
const PERSIST_MS = 5000;

export interface TorrentHost {
  store: TorrentStore;
  settings(): Readonly<Settings>;
  downloadDir(): string;
  /** TreeBrower's profile folder: the helper's resume files and pid files go here. */
  userData: string;
  binary(): string | null;
  /** Tests: no DHT, local discovery or port mapping; a local tracker only. */
  offline: boolean;
  changed(): void;
  /** Marks a finished file as from the internet (quarantine, Mark of the Web). */
  mark(path: string, isPrivate: boolean): Promise<void>;
  showInFolder(path: string): void;
}

export type TorrentSource = { kind: 'magnet'; text: string } | { kind: 'torrent'; bytes: Uint8Array; label: string };
export type TorrentAction = 'pause' | 'resume' | 'remove' | 'delete' | 'show' | 'retry';

interface Live {
  t: StoredTorrent;
  downSpeed: number;
  upSpeed: number;
  peers: number;
  eta: number;
  /** The helper's upload count for this torrent since it last started it; null if unknown. */
  lastUploaded: number | null;
  noPeersSince: number;
  inHelper: boolean;
  marked: Set<number>;
  lastPersist: number;
}

interface Pending {
  token: string;
  label: string;
  state: 'resolving' | 'ready' | 'failed';
  error: string | null;
  source: Uint8Array;
  sourceKind: 'magnet' | 'torrent';
  infoHash: string;
  name: string;
  files: (TorrentFileEntry & { padding: boolean })[];
  privateTorrent: boolean;
  base: string;
  folder: string;
  ownFolder: boolean;
  free: number;
  problem: string | null;
}

interface Realm {
  isPrivate: boolean;
  helper: Helper | null;
  rows: Map<number, Live>;
  pending: Map<string, Pending>;
  /** Helper calls run one after another, so a pause never overtakes the add before it. */
  chain: Promise<unknown>;
  idleTimer: ReturnType<typeof setTimeout> | null;
  restartTimer: ReturnType<typeof setTimeout> | null;
  starting: boolean;
}

interface Stats {
  state: string;
  file_progress: number[];
  error: string | null;
  progress_bytes: number;
  uploaded_bytes: number;
  total_bytes: number;
  finished: boolean;
  live: {
    snapshot?: { peer_stats?: { live?: number } };
    download_speed?: { mbps?: number };
    upload_speed?: { mbps?: number };
    time_remaining?: { duration?: { secs?: number } } | null;
  } | null;
}

/** The reason a helper error message gives, as far as it can be told. */
export function problemOf(message: string): TorrentProblem {
  if (/no space|os error 28|os error 112|disk full|ENOSPC/i.test(message)) return 'no-space';
  if (/no such file|os error 2\b|os error 3\b|cannot find the path|ENOENT/i.test(message)) return 'no-folder';
  return 'error';
}

function text(v: BValue | undefined): string | null {
  return v instanceof Uint8Array ? new TextDecoder().decode(v) : null;
}

/** The files a .torrent describes, in the helper's order (its file indexes). */
export function filesOf(bytes: Uint8Array): { name: string; files: (TorrentFileEntry & { padding: boolean; symlink: boolean })[]; multi: boolean } {
  const top = bdecode(bytes);
  const info = top instanceof Map ? top.get('info') : undefined;
  if (!(info instanceof Map)) throw new Error('not a torrent file');
  if (!(info.get('pieces') instanceof Uint8Array)) throw new Error('only BitTorrent v1 and hybrid torrents are supported');
  const name = text(info.get('name.utf-8')) ?? text(info.get('name')) ?? '';
  const list = info.get('files');
  if (list === undefined) {
    const length = info.get('length');
    if (typeof length !== 'number') throw new Error('the torrent has no file size');
    return { name, multi: false, files: [{ index: 0, parts: [name], length, padding: false, symlink: false }] };
  }
  if (!Array.isArray(list)) throw new Error('the torrent file list is damaged');
  if (list.length > MAX_TORRENT_FILES) throw new Error(`the torrent has more than ${MAX_TORRENT_FILES.toLocaleString('en-US')} files`);
  const files = list.map((f, index) => {
    if (!(f instanceof Map)) throw new Error('the torrent file list is damaged');
    const length = f.get('length');
    const path = f.get('path.utf-8') ?? f.get('path');
    if (typeof length !== 'number' || !Array.isArray(path)) throw new Error('the torrent file list is damaged');
    const parts = path.map((p) => text(p) ?? '');
    const attr = text(f.get('attr')) ?? '';
    return { index, parts, length, padding: attr.includes('p'), symlink: attr.includes('l') || f.has('symlink path') };
  });
  return { name, multi: true, files };
}

/** Free bytes where `dir` is, or would be created; -1 if unknown. */
function freeSpace(dir: string): number {
  let d = dir;
  for (let i = 0; i < 64; i++) {
    try {
      const s = statfsSync(d);
      return s.bavail * s.bsize;
    } catch {
      const up = dirname(d);
      if (up === d) return -1;
      d = up;
    }
  }
  return -1;
}

function uniquePath(p: string): string {
  if (!existsSync(p)) return p;
  const ext = extname(p);
  const stem = ext && ext.length <= 8 ? p.slice(0, -ext.length) : p;
  const tail = ext && ext.length <= 8 ? ext : '';
  for (let n = 2; n < 1000; n++) {
    const c = `${stem} (${n})${tail}`;
    if (!existsSync(c)) return c;
  }
  return `${stem} (${Date.now()})${tail}`;
}

/** True if `child` is inside `parent` (both resolved). */
function inside(parent: string, child: string): boolean {
  const p = resolve(parent);
  const c = resolve(child);
  return c.startsWith(p.endsWith(sep) ? p : p + sep);
}

/** No existing part of the path from `folder` to the file may be a link to elsewhere. */
function linkOnPath(folder: string, parts: readonly string[]): boolean {
  let p = folder;
  for (const part of parts) {
    p = join(p, part);
    try {
      if (lstatSync(p).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

export class TorrentManager {
  private readonly host: TorrentHost;
  private readonly realms: { normal: Realm; private: Realm };
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private nextPrivateId = -1;
  private quitting = false;
  /** This build has no helper program (a development build without build-cache/rqbit). */
  private missingHelper = false;

  constructor(host: TorrentHost) {
    this.host = host;
    const realm = (isPrivate: boolean): Realm => ({
      isPrivate, helper: null, rows: new Map(), pending: new Map(), chain: Promise.resolve(), idleTimer: null, restartTimer: null, starting: false,
    });
    this.realms = { normal: realm(false), private: realm(true) };
    for (const t of host.store.list()) this.realms.normal.rows.set(t.id, this.live(t));
    // A helper a crashed TreeBrower left running is stopped before a new one starts.
    void Helper.stopLeftBehind(this.stateDir, 'normal');
    void Helper.stopLeftBehind(this.stateDir, 'private');
  }

  private get stateDir(): string {
    return join(this.host.userData, 'torrents');
  }

  private live(t: StoredTorrent): Live {
    return { t, downSpeed: 0, upSpeed: 0, peers: 0, eta: -1, lastUploaded: null, noPeersSince: 0, inHelper: false, marked: new Set(), lastPersist: 0 };
  }

  private realm(isPrivate: boolean): Realm {
    return isPrivate ? this.realms.private : this.realms.normal;
  }

  /** Starts what should run (torrents left running last time included). */
  resume(): void {
    this.pump(this.realms.normal);
  }

  // ---------------------------------------------------------------- helper lifetime

  private helperFor(r: Realm): Helper {
    if (r.helper) return r.helper;
    const binary = this.host.binary();
    if (!binary) throw new Error('the torrent helper is not part of this build');
    const helper = new Helper({
      binary,
      name: r.isPrivate ? 'private' : 'normal',
      stateDir: this.stateDir,
      persistence: r.isPrivate ? null : join(this.stateDir, 'session'),
      defaultFolder: this.host.downloadDir(),
      upnp: this.host.settings().torrentUpnp,
      peerLimit: PEER_LIMIT,
      offline: this.host.offline,
      onExit: (unexpected) => this.helperExited(r, helper, unexpected),
    });
    r.helper = helper;
    return helper;
  }

  private needsHelper(r: Realm): boolean {
    for (const p of r.pending.values()) if (p.state === 'resolving') return true;
    for (const l of r.rows.values()) if (l.t.state === 'downloading' || l.t.state === 'seeding') return true;
    return false;
  }

  /** Starts the helper, then brings it in line with the list. */
  private async ensureHelper(r: Realm): Promise<Helper | null> {
    if (r.idleTimer) clearTimeout(r.idleTimer);
    r.idleTimer = null;
    let helper: Helper;
    try {
      helper = this.helperFor(r);
    } catch (e) {
      console.error('[torrent]', e instanceof Error ? e.message : e);
      this.missingHelper = true;
      this.helperFailed(r);
      this.host.changed();
      return null;
    }
    if (helper.failed) return null;
    if (helper.running) return helper;
    if (r.starting) {
      await helper.start().catch(() => {});
      return helper.running ? helper : null;
    }
    r.starting = true;
    this.host.changed();
    try {
      await helper.start();
      await this.reconcile(r, helper);
      await this.applyLimits(helper);
    } catch (e) {
      console.error('[torrent] helper did not start:', e instanceof Error ? e.message : e);
      helper.kill();
      if (helper.mayRestart()) this.scheduleRestart(r, helper);
      else this.helperFailed(r);
      return null;
    } finally {
      r.starting = false;
      this.host.changed();
    }
    this.startPolling();
    return helper;
  }

  private helperExited(r: Realm, helper: Helper, unexpected: boolean): void {
    for (const l of r.rows.values()) {
      l.inHelper = false;
      l.lastUploaded = null;
      l.downSpeed = l.upSpeed = l.peers = 0;
      l.eta = -1;
    }
    if (!unexpected || this.quitting || r.helper !== helper) {
      this.host.changed();
      return;
    }
    console.error('[torrent] helper stopped unexpectedly');
    if (!this.needsHelper(r)) return this.host.changed();
    if (helper.mayRestart()) this.scheduleRestart(r, helper);
    else this.helperFailed(r);
    this.host.changed();
  }

  private scheduleRestart(r: Realm, helper: Helper): void {
    if (r.restartTimer) clearTimeout(r.restartTimer);
    r.restartTimer = setTimeout(() => {
      r.restartTimer = null;
      if (r.helper === helper && !this.quitting) this.pump(r);
    }, helper.restartDelay());
  }

  private helperFailed(r: Realm): void {
    for (const l of r.rows.values()) {
      if (l.t.state === 'downloading' || l.t.state === 'seeding') this.setProblem(r, l, 'helper');
    }
    for (const p of r.pending.values()) {
      if (p.state === 'resolving') {
        p.state = 'failed';
        p.error = 'The torrent helper stopped working.';
      }
    }
  }

  private stopWhenIdle(r: Realm): void {
    if (!r.helper?.running || r.idleTimer || this.needsHelper(r)) return;
    r.idleTimer = setTimeout(() => {
      r.idleTimer = null;
      if (this.needsHelper(r) || !r.helper) return;
      // Calls still queued (a pause) finish first.
      void r.chain.then(() => {
        if (!this.needsHelper(r)) r.helper?.kill();
        this.host.changed();
      });
    }, IDLE_STOP_MS);
    r.idleTimer.unref?.();
  }

  private run<T>(r: Realm, fn: () => Promise<T>): Promise<T> {
    const p = r.chain.then(fn, fn);
    r.chain = p.catch(() => {});
    return p;
  }

  /** Matches the helper's own list (restored from its resume files) to TreeBrower's. */
  private async reconcile(r: Realm, helper: Helper): Promise<void> {
    const list = await helper.json<{ torrents: { info_hash: string }[] }>('GET', '/torrents');
    const byHash = new Map<string, Live>();
    for (const l of r.rows.values()) byHash.set(l.t.infoHash, l);
    for (const t of list.torrents) {
      const l = byHash.get(t.info_hash);
      if (!l) {
        // Removed while the helper was not running.
        await helper.request('POST', `/torrents/${t.info_hash}/forget`).catch(() => {});
        continue;
      }
      l.inHelper = true;
      const run = l.t.state === 'downloading' || l.t.state === 'seeding';
      await helper.request('POST', `/torrents/${t.info_hash}/${run ? 'start' : 'pause'}`).catch(() => {});
    }
  }

  private async applyLimits(helper: Helper): Promise<void> {
    const s = this.host.settings();
    const bps = (kb: number) => (kb > 0 ? Math.min(kb * 1024, 4_000_000_000) : null);
    await helper.request('POST', '/torrents/limits', JSON.stringify({ download_bps: bps(s.torrentDownloadLimit), upload_bps: bps(s.torrentUploadLimit) }));
  }

  // ---------------------------------------------------------------- queue

  private pump(r: Realm): void {
    if (this.quitting) return;
    const max = Math.max(1, this.host.settings().torrentMaxActive);
    const rows = [...r.rows.values()];
    let downloading = rows.filter((l) => l.t.state === 'downloading').length;
    for (const l of rows.sort((a, b) => a.t.added - b.t.added || a.t.id - b.t.id)) {
      if (l.t.state !== 'queued' || downloading >= max) continue;
      this.setState(r, l, 'downloading');
      downloading++;
    }
    for (const l of rows) {
      if (l.t.state === 'downloading' && downloading > max && !l.inHelper) {
        this.setState(r, l, 'queued');
        downloading--;
      }
    }
    if (this.needsHelper(r)) {
      void this.ensureHelper(r).then((helper) => {
        if (helper) this.sync(r, helper);
      });
    } else {
      if (r.helper?.running) this.sync(r, r.helper);
      this.stopWhenIdle(r);
    }
    this.host.changed();
  }

  /** Starts or pauses each torrent in the helper to match its state. */
  private sync(r: Realm, helper: Helper): void {
    for (const l of r.rows.values()) {
      const want = l.t.state === 'downloading' || l.t.state === 'seeding';
      if (want && !l.inHelper) {
        l.inHelper = true;
        void this.run(r, () => this.add(helper, l)).catch((e: unknown) => {
          l.inHelper = false;
          const msg = e instanceof Error ? e.message : String(e);
          console.error('[torrent] add failed:', msg);
          if (helper.running) this.fail(r, l, problemOf(msg));
        });
      } else if (!want && l.inHelper) {
        void this.run(r, () => helper.request('POST', `/torrents/${l.t.infoHash}/pause`)).catch(() => {});
      } else if (want && l.inHelper && l.lastUploaded === null) {
        void this.run(r, () => helper.request('POST', `/torrents/${l.t.infoHash}/start`)).catch(() => {});
      }
    }
  }

  private async add(helper: Helper, l: Live): Promise<void> {
    const t = l.t;
    if (t.paths.some((f) => linkOnPath(t.folder, f.parts))) throw new Error('a file of this torrent would be written through a link to another place');
    const q = new URLSearchParams({
      overwrite: 'true',
      output_folder: t.folder,
      only_files: t.onlyFiles.join(','),
      is_url: t.sourceKind === 'magnet' ? 'true' : 'false',
    });
    await helper.request('POST', `/torrents?${q.toString()}`, t.source, RESOLVE_TIMEOUT_MS);
  }

  private setState(r: Realm, l: Live, state: TorrentState): void {
    l.t.state = state;
    if (state !== 'downloading' && state !== 'seeding') {
      l.downSpeed = l.upSpeed = l.peers = 0;
      l.eta = -1;
    }
    if (state !== 'error') l.t.problem = null;
    this.persist(r, l, true);
  }

  private setProblem(r: Realm, l: Live, problem: TorrentProblem | null): void {
    if (l.t.problem === problem) return;
    l.t.problem = problem;
    this.persist(r, l, true);
  }

  private fail(r: Realm, l: Live, problem: TorrentProblem): void {
    this.setState(r, l, 'error');
    l.t.problem = problem;
    this.persist(r, l, true);
    this.pump(r);
  }

  private persist(r: Realm, l: Live, now: boolean): void {
    if (r.isPrivate) return;
    const t = Date.now();
    if (!now && t - l.lastPersist < PERSIST_MS) return;
    l.lastPersist = t;
    this.host.store.update(l.t);
  }

  // ---------------------------------------------------------------- progress

  private startPolling(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => void this.poll(), POLL_MS);
  }

  private async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      let any = false;
      for (const r of [this.realms.normal, this.realms.private]) {
        const helper = r.helper;
        if (!helper?.running) continue;
        any = true;
        for (const l of [...r.rows.values()]) {
          if (!l.inHelper || (l.t.state !== 'downloading' && l.t.state !== 'seeding')) continue;
          let s: Stats;
          try {
            s = await helper.json<Stats>('GET', `/torrents/${l.t.infoHash}/stats/v1`, null, 5000);
          } catch (e) {
            // Not added yet (the add is still resolving a magnet) or the helper is going away.
            if (e instanceof HelperError && e.status === 404) continue;
            continue;
          }
          if (r.rows.get(l.t.id) !== l) continue;
          this.update(r, l, s);
        }
      }
      if (!any && this.pollTimer) {
        clearInterval(this.pollTimer);
        this.pollTimer = null;
      }
    } finally {
      this.polling = false;
    }
    this.host.changed();
  }

  private update(r: Realm, l: Live, s: Stats): void {
    const t = l.t;
    // The chosen files' own progress: the helper's totals also count whole pieces that
    // reach into files that were not chosen.
    if (s.file_progress.length > 0) t.done = t.paths.reduce((sum, f) => sum + Math.min(s.file_progress[f.index] ?? 0, f.length), 0);
    else t.done = Math.min(s.progress_bytes, t.size);
    if (s.state === 'live' || s.state === 'initializing') {
      const up = s.uploaded_bytes;
      if (l.lastUploaded !== null) t.uploaded += up >= l.lastUploaded ? up - l.lastUploaded : up;
      l.lastUploaded = up;
    }
    const live = s.live;
    l.downSpeed = Math.round((live?.download_speed?.mbps ?? 0) * 1024 * 1024);
    l.upSpeed = Math.round((live?.upload_speed?.mbps ?? 0) * 1024 * 1024);
    l.peers = live?.snapshot?.peer_stats?.live ?? 0;
    l.eta = live?.time_remaining?.duration?.secs ?? -1;
    if (s.state === 'error' || s.error) {
      this.fail(r, l, problemOf(s.error ?? ''));
      return;
    }
    if (s.state === 'paused') {
      // Should run but the helper has it paused (a start that failed): start it again.
      l.lastUploaded = null;
      const helper = r.helper;
      if (helper) void this.run(r, () => helper.request('POST', `/torrents/${t.infoHash}/start`)).catch(() => {});
      return;
    }
    // Each finished file is marked as from the internet as soon as it is complete.
    for (const f of t.paths) {
      if (l.marked.has(f.index) || (s.file_progress[f.index] ?? -1) < f.length) continue;
      l.marked.add(f.index);
      const path = join(t.folder, ...f.parts);
      if (inside(t.folder, path)) void this.host.mark(path, r.isPrivate);
    }
    if (t.state === 'downloading') {
      if (l.peers > 0 || s.finished) {
        l.noPeersSince = 0;
        if (t.problem === 'no-peers') this.setProblem(r, l, null);
      } else if (s.state === 'live') {
        l.noPeersSince ||= Date.now();
        if (Date.now() - l.noPeersSince > NO_PEERS_MS) this.setProblem(r, l, 'no-peers');
      }
      if (s.finished) {
        this.finishOrSeed(r, l);
        return;
      }
    } else if (t.state === 'seeding') {
      this.finishOrSeed(r, l);
      return;
    }
    this.persist(r, l, false);
  }

  private finishOrSeed(r: Realm, l: Live): void {
    const s = this.host.settings();
    const done = seedingDone(s.torrentSeedMode, s.torrentSeedRatio, l.t.uploaded, l.t.size);
    const next: TorrentState = done ? 'finished' : 'seeding';
    if (l.t.state !== next) {
      this.setState(r, l, next);
      this.pump(r);
    } else {
      this.persist(r, l, false);
    }
  }

  // ---------------------------------------------------------------- adding

  /** Starts looking at a magnet link or .torrent file; nothing downloads until confirmed. */
  open(source: TorrentSource, isPrivate: boolean): string {
    const r = this.realm(isPrivate);
    if (r.pending.size >= MAX_PENDING) {
      const oldest = [...r.pending.values()].find((p) => p.state !== 'resolving');
      if (oldest) r.pending.delete(oldest.token);
      else throw new Error('Too many torrents are waiting for a choice.');
    }
    const token = randomBytes(16).toString('hex');
    const p: Pending = {
      token, label: '', state: 'resolving', error: null, source: new Uint8Array(), sourceKind: source.kind, infoHash: '', name: '', files: [],
      privateTorrent: false, base: this.host.downloadDir(), folder: '', ownFolder: false, free: -1, problem: null,
    };
    r.pending.set(token, p);
    if (source.kind === 'magnet') {
      const m = parseMagnet(source.text);
      p.label = m?.name || (m ? `Magnet link ${m.infoHash.slice(0, 8)}…` : 'Magnet link');
      if (!m) {
        p.state = 'failed';
        p.error = 'This magnet link is not valid.';
      } else if (this.findHash(m.infoHash)) {
        p.state = 'failed';
        p.error = 'This torrent is already in the list.';
      } else {
        p.source = new TextEncoder().encode(source.text.trim());
        p.infoHash = m.infoHash;
        void this.resolveMagnet(r, p);
      }
    } else {
      p.label = basename(source.label) || 'Torrent file';
      try {
        this.prepare(p, source.bytes);
        p.source = source.bytes;
      } catch (e) {
        p.state = 'failed';
        p.error = `${p.label} cannot be added: ${e instanceof Error ? e.message : String(e)}.`;
      }
    }
    this.host.changed();
    return token;
  }

  private async resolveMagnet(r: Realm, p: Pending): Promise<void> {
    try {
      const helper = await this.ensureHelper(r);
      if (!helper) throw new Error('The torrent helper could not start.');
      const bytes = await helper.request('POST', '/torrents/resolve_magnet', p.source, RESOLVE_TIMEOUT_MS);
      if (r.pending.get(p.token) !== p) return;
      this.prepare(p, new Uint8Array(bytes));
    } catch (e) {
      if (r.pending.get(p.token) !== p) return;
      p.state = 'failed';
      const msg = e instanceof Error ? e.message : String(e);
      p.error = /timeout|did not answer/i.test(msg)
        ? 'No peers sent the file list of this magnet link. Try again later.'
        : `The magnet link could not be opened: ${msg}`;
    }
    this.pump(r);
  }

  private prepare(p: Pending, bytes: Uint8Array): void {
    const info = torrentFileInfo(bytes);
    const hash = createHash('sha1').update(bytes.subarray(info.infoStart, info.infoEnd)).digest('hex');
    if (p.infoHash && p.infoHash !== hash) throw new Error('the file list does not match the magnet link');
    if (this.findHash(hash)) throw new Error('this torrent is already in the list');
    const parsed = filesOf(bytes);
    const real = parsed.files.filter((f) => !f.padding);
    const why = checkTorrentFiles(real.map((f) => ({ components: f.parts, length: f.length, symlink: f.symlink })));
    const nameWhy = parsed.multi ? unsafeTorrentPath([parsed.name]) : null;
    if (why || nameWhy) throw new Error(why ?? nameWhy ?? '');
    p.infoHash = hash;
    p.name = parsed.name;
    p.files = real.map(({ index, parts, length, padding }) => ({ index, parts, length, padding }));
    p.privateTorrent = info.privateTorrent;
    if (p.sourceKind === 'torrent') p.label = parsed.name;
    else p.label = parsed.name || p.label;
    this.placeIn(p, p.base);
    p.state = 'ready';
  }

  /** Picks the folder inside `base`: a new folder for many files, else the file itself. */
  private placeIn(p: Pending, base: string): void {
    p.base = base;
    if (p.files.length === 1 && p.files[0]!.parts.length === 1 && !existsSync(join(base, p.files[0]!.parts[0]!))) {
      p.folder = base;
      p.ownFolder = false;
    } else {
      const multi = p.files.length > 1 || p.files[0]!.parts.length > 1;
      const name = multi ? p.name : p.files[0]!.parts[0]!.replace(/\.[^.]{1,8}$/, '');
      p.folder = uniquePath(join(base, name || p.infoHash.slice(0, 12)));
      p.ownFolder = true;
    }
    p.free = freeSpace(p.folder);
    p.problem = p.files.some((f) => linkOnPath(p.folder, f.parts)) ? 'A file would be written through a link to another place on the disk.' : null;
  }

  private findHash(hash: string): Live | null {
    for (const r of [this.realms.normal, this.realms.private]) {
      for (const l of r.rows.values()) if (l.t.infoHash === hash) return l;
    }
    return null;
  }

  changeFolder(token: string, base: string, isPrivate: boolean): void {
    const p = this.realm(isPrivate).pending.get(token);
    if (!p || p.state !== 'ready') return;
    this.placeIn(p, base);
    this.host.changed();
  }

  /** The person confirmed the files to download. */
  confirm(token: string, indexes: readonly number[], isPrivate: boolean): boolean {
    const r = this.realm(isPrivate);
    const p = r.pending.get(token);
    if (!p || p.state !== 'ready' || p.problem) return false;
    const chosen = new Set(indexes);
    const files = p.files.filter((f) => chosen.has(f.index));
    if (files.length === 0 || files.length !== chosen.size) return false;
    if (this.findHash(p.infoHash)) return false;
    r.pending.delete(token);
    const t: Omit<StoredTorrent, 'id'> = {
      infoHash: p.infoHash,
      name: p.name || p.label,
      folder: p.folder,
      onlyFiles: files.map((f) => f.index),
      paths: files.map(({ index, parts, length }) => ({ index, parts, length })),
      ownFolder: p.ownFolder,
      files: p.files.length,
      size: files.reduce((s, f) => s + f.length, 0),
      done: 0,
      uploaded: 0,
      state: 'queued',
      problem: null,
      privateTorrent: p.privateTorrent,
      source: p.source,
      sourceKind: p.sourceKind,
      added: Date.now(),
    };
    const id = isPrivate ? this.nextPrivateId-- : this.host.store.insert(t);
    r.rows.set(id, this.live({ ...t, id }));
    this.pump(r);
    return true;
  }

  dismiss(token: string, isPrivate: boolean): void {
    const r = this.realm(isPrivate);
    if (r.pending.delete(token)) this.pump(r);
  }

  // ---------------------------------------------------------------- actions

  async action(id: number, action: TorrentAction, isPrivate: boolean): Promise<void> {
    const r = this.realm(isPrivate);
    const l = r.rows.get(id);
    if (!l) return;
    const t = l.t;
    switch (action) {
      case 'pause':
        if (t.state === 'downloading' || t.state === 'seeding' || t.state === 'queued') this.setState(r, l, 'paused');
        break;
      case 'resume':
        if (t.state !== 'paused') return;
        if (t.size > 0 && t.done >= t.size) {
          this.setState(r, l, 'seeding');
          this.finishOrSeed(r, l);
        } else {
          this.setState(r, l, 'queued');
        }
        break;
      case 'retry':
        if (t.state !== 'error' && t.problem !== 'helper') return;
        r.helper?.resetFailures();
        this.setState(r, l, 'queued');
        break;
      case 'show':
        this.host.showInFolder(t.ownFolder ? t.folder : join(t.folder, ...(t.paths[0]?.parts ?? [])));
        return;
      case 'remove':
      case 'delete': {
        r.rows.delete(id);
        if (!isPrivate) this.host.store.remove(id);
        const helper = r.helper;
        if (l.inHelper && helper?.running) {
          // Forgotten first, so the helper lets go of the files before they are deleted.
          await this.run(r, () => helper.request('POST', `/torrents/${t.infoHash}/forget`)).catch(() => {});
        }
        if (action === 'delete') this.deleteFiles(t);
        break;
      }
    }
    this.pump(r);
  }

  /** Deletes the torrent's own files: only the chosen files inside its folder, never links' targets. */
  private deleteFiles(t: StoredTorrent): void {
    const dirs = new Set<string>();
    for (const f of t.paths) {
      if (unsafeTorrentPath(f.parts)) continue;
      const path = join(t.folder, ...f.parts);
      if (!inside(t.folder, path)) continue;
      try {
        rmSync(path, { force: true });
      } catch (e) {
        console.error('[torrent] could not delete', path, e instanceof Error ? e.message : e);
      }
      for (let d = dirname(path); inside(t.folder, d); d = dirname(d)) dirs.add(d);
    }
    // Folders the torrent made, deepest first, only if empty.
    const list = [...dirs].sort((a, b) => b.length - a.length);
    if (t.ownFolder) list.push(t.folder);
    for (const d of list) {
      try {
        if (readdirSync(d).length === 0) rmdirSync(d);
      } catch {
        /* not empty or already gone */
      }
    }
  }

  settingsChanged(key: keyof Settings): void {
    for (const r of [this.realms.normal, this.realms.private]) {
      const helper = r.helper;
      if (key === 'torrentDownloadLimit' || key === 'torrentUploadLimit') {
        if (helper?.running) void this.run(r, () => this.applyLimits(helper)).catch(() => {});
      } else if (key === 'torrentUpnp') {
        // Port mapping is chosen when the helper starts: start it again with the new choice.
        if (helper) {
          helper.kill();
          r.helper = null;
        }
        this.pump(r);
      } else if (key === 'torrentSeedMode' || key === 'torrentSeedRatio') {
        for (const l of r.rows.values()) if (l.t.state === 'seeding') this.finishOrSeed(r, l);
      } else if (key === 'torrentMaxActive') {
        this.pump(r);
      }
    }
  }

  // ---------------------------------------------------------------- what the page sees

  private row(l: Live): TorrentRow {
    const t = l.t;
    return {
      id: t.id, infoHash: t.infoHash, name: t.name, folder: t.folder, state: t.state, problem: t.problem, size: t.size, done: t.done,
      downSpeed: l.downSpeed, upSpeed: l.upSpeed, peers: l.peers, eta: l.eta, uploaded: t.uploaded, files: t.files, selected: t.paths.length,
      privateTorrent: t.privateTorrent, added: t.added,
    };
  }

  private preview(p: Pending): TorrentPreview | null {
    if (p.state !== 'ready') return null;
    const files: TorrentPreviewFile[] = p.files.map((f) => ({ index: f.index, path: f.parts.join('/'), length: f.length }));
    return {
      token: p.token, name: p.name || p.label, size: p.files.reduce((s, f) => s + f.length, 0), files, folder: p.folder, free: p.free,
      privateTorrent: p.privateTorrent, problem: p.problem,
    };
  }

  info(isPrivate: boolean): TorrentsInfo {
    const r = this.realm(isPrivate);
    const h = r.helper;
    return {
      rows: [...r.rows.values()].sort((a, b) => b.t.added - a.t.added || b.t.id - a.t.id).map((l) => this.row(l)),
      helper: h?.failed || this.missingHelper ? 'failed' : r.starting ? 'starting' : h?.running ? 'running' : 'stopped',
      pending: [...r.pending.values()].map((p) => ({ token: p.token, label: p.label, state: p.state, preview: this.preview(p), error: p.error })),
      noticeSeen: this.host.settings().torrentNoticeSeen,
      private: isPrivate,
    };
  }

  summary(isPrivate: boolean): { active: number; done: number; size: number; speed: number } {
    let active = 0;
    let done = 0;
    let size = 0;
    let speed = 0;
    for (const l of this.realm(isPrivate).rows.values()) {
      if (l.t.state !== 'downloading') continue;
      active++;
      done += l.t.done;
      size += l.t.size;
      speed += l.downSpeed;
    }
    return { active, done, size, speed };
  }

  /** Torrents still downloading (seeding ones can stop at any time). */
  get activeCount(): number {
    let n = 0;
    for (const r of [this.realms.normal, this.realms.private]) {
      for (const l of r.rows.values()) if (l.t.state === 'downloading' || l.t.state === 'queued') n++;
    }
    return n;
  }

  /** The helpers' API ports while they run (the web sessions refuse requests to them). */
  helperPorts(): number[] {
    return [this.realms.normal.helper?.apiPort ?? 0, this.realms.private.helper?.apiPort ?? 0].filter((p) => p > 0);
  }

  /** Tests: the running helpers' process ids. */
  helperPids(): { normal: number | null; private: number | null } {
    return { normal: this.realms.normal.helper?.pid ?? null, private: this.realms.private.helper?.pid ?? null };
  }

  /** The last private window closed: its torrents stop and are forgotten; the files stay. */
  clearPrivate(): void {
    const r = this.realms.private;
    r.helper?.kill();
    r.helper = null;
    r.rows.clear();
    r.pending.clear();
    if (r.idleTimer) clearTimeout(r.idleTimer);
    if (r.restartTimer) clearTimeout(r.restartTimer);
    r.idleTimer = r.restartTimer = null;
    this.host.changed();
  }

  /** TreeBrower is quitting: the helpers stop now; the list keeps what was running. */
  prepareForQuit(): void {
    this.quitting = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    for (const r of [this.realms.normal, this.realms.private]) {
      if (r.idleTimer) clearTimeout(r.idleTimer);
      if (r.restartTimer) clearTimeout(r.restartTimer);
      r.helper?.kill();
      if (!r.isPrivate) for (const l of r.rows.values()) this.persist(r, l, true);
    }
  }

  /** Tests: kills the normal helper as if it crashed. */
  crashHelperForTests(): void {
    const pid = this.realms.normal.helper?.pid;
    if (pid) process.kill(pid, 'SIGKILL');
  }

  /** Tests: the state a fresh start finds, without restarting TreeBrower. */
  restartedForTests(): void {
    this.prepareForQuit();
    this.quitting = false;
    this.realms.normal.helper = null;
    this.realms.normal.rows.clear();
    for (const t of this.host.store.list()) this.realms.normal.rows.set(t.id, this.live(t));
    this.resume();
  }
}

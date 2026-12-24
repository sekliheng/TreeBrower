// Downloads: progress, speed, pause, resume, retry, cancel, open and show in folder.
//
// Chromium's own download system does the work: it streams each file straight to its
// final path on disk. Nothing here holds file data in memory or sends it over IPC; the
// manager only keeps the list, which it writes to the database at most every 2 seconds
// per download (state changes are written at once).
//
// Resuming after TreeBrower restarts: Chromium deletes partial files when the app quits,
// so before quitting each running download is paused and its file is kept under a second
// name (a hard link, which costs no copying). Retry then hands the file back to Chromium
// with `createInterruptedDownload`, which asks the server for the rest (an HTTP range
// request checked against the ETag or Last-Modified date). A server that cannot do that
// sends the whole file again; the download then starts over and the list says so.
//
// Private-window downloads are listed in memory only; the files themselves are kept.
import { shell, type DownloadItem, type Session, type WebContents } from 'electron';
import { existsSync, linkSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { PARTIAL_SUFFIX, diagnose, safeFilename, uniquePath } from './download-files.ts';
import type { DownloadResumeInfo, DownloadStore } from './db/stores.ts';
import type { DownloadAction, DownloadRow, DownloadState, DownloadSummary } from '../shared/types.ts';
import type { Tab } from './tab.ts';

/** Progress reaches the database at most this often per download. */
const PERSIST_MS = 2000;
/** A retry whose download never starts is forgotten after this long. */
const PENDING_MS = 30_000;

interface Live {
  row: DownloadRow;
  item: DownloadItem | null;
  isPrivate: boolean;
  tab: Tab | null;
  lastPersist: number;
  resumeSaved: boolean;
  /** Bytes already on disk when a resumed download started; less later means it restarted. */
  resumeOffset: number;
}

interface Pending {
  row: DownloadRow;
  isPrivate: boolean;
  resume: boolean;
  offset: number;
  timer: ReturnType<typeof setTimeout>;
}

export interface DownloadHost {
  tabForWebContents(wc: WebContents): Tab | null;
  downloadDir(): string;
  /** Used when the chosen download folder is missing and cannot be created. */
  fallbackDir(): string;
  /** Throttled notification that rows or the summary changed. */
  changed(): void;
}

export class DownloadManager {
  private readonly live = new Map<number, Live>();
  private readonly pending = new Map<string, Pending>();
  private privateRows: DownloadRow[] = [];
  private readonly privateResume = new Map<number, DownloadResumeInfo>();
  private nextPrivateId = -1;
  private readonly sessions: { normal: Session | null; private: Session | null } = { normal: null, private: null };
  private quitting = false;
  private readonly store: DownloadStore;
  private readonly host: DownloadHost;
  /** Asks whether to quit while downloads run; main.ts sets a dialog, tests replace it. */
  askQuit: (running: number) => Promise<boolean> = async () => true;

  constructor(store: DownloadStore, host: DownloadHost) {
    this.store = store;
    this.host = host;
    store.markStaleInterrupted();
  }

  install(ses: Session, isPrivate: boolean): void {
    this.sessions[isPrivate ? 'private' : 'normal'] = ses;
    ses.on('will-download', (_event, item, wc) => this.start(item, wc, isPrivate));
  }

  /** The folder for a new download: the chosen one, created if missing, or the fallback. */
  private targetDir(): { dir: string; fallback: boolean } {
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

  private start(item: DownloadItem, wc: WebContents | undefined, isPrivate: boolean): void {
    const retry = this.takePending(item);
    let row: DownloadRow;
    if (retry) {
      row = retry.row;
      row.state = 'progressing';
      row.problem = null;
      if (!retry.resume) item.setSavePath(row.path);
    } else {
      const filename = safeFilename(item.getFilename());
      const taken = new Set([...this.live.values()].map((l) => l.row.path));
      const { dir, fallback } = this.targetDir();
      const path = uniquePath(dir, filename, taken);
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
    const live: Live = { row, item, isPrivate, tab, lastPersist: 0, resumeSaved: false, resumeOffset: retry?.resume ? retry.offset : 0 };
    this.live.set(row.id, live);

    const update = (state: DownloadState, final = false) => {
      if (this.quitting) return;
      const changed = state !== row.state;
      row.state = state;
      row.received = item.getReceivedBytes();
      row.total = item.getTotalBytes();
      row.path = item.getSavePath() || row.path;
      row.filename = basename(row.path);
      row.canResume = !final && item.canResume();
      row.speed = state === 'progressing' ? item.getCurrentBytesPerSecond() : 0;
      if (live.resumeOffset > 0 && row.received < live.resumeOffset && state === 'progressing') {
        // The server sent the file from the start instead of the rest.
        row.notice = 'restarted';
        live.resumeOffset = 0;
      }
      if (state === 'interrupted') row.problem = diagnose(row.path, row.total > 0 ? row.total - row.received : 0);
      else if (state !== 'cancelled') row.problem = null;
      this.saveResumeInfo(live);
      const now = Date.now();
      if (changed || final || now - live.lastPersist >= PERSIST_MS) {
        live.lastPersist = now;
        if (!isPrivate) this.store.update(row);
      }
      this.host.changed();
    };

    item.on('updated', (_e, state) => {
      update(state === 'interrupted' ? 'interrupted' : item.isPaused() ? 'paused' : 'progressing');
    });
    item.once('done', (_e, state) => {
      update(state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'interrupted', true);
      live.item = null;
      item.removeAllListeners('updated');
      if (live.tab) {
        live.tab.downloads = Math.max(0, live.tab.downloads - 1);
        live.tab = null;
      }
      this.live.delete(row.id);
      if (state === 'completed') this.privateResume.delete(row.id);
      if (isPrivate) this.privateRowsTrim();
    });
    if (retry?.resume) setImmediate(() => item.getState() === 'interrupted' && item.resume());
    this.host.changed();
  }

  /** Remembers what Chromium needs to resume this download in a later run. */
  private saveResumeInfo(l: Live): void {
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

  private withLive(r: DownloadRow): DownloadRow {
    const l = this.live.get(r.id);
    if (!l) return r;
    return { ...l.row, canResume: l.item?.canResume() ?? false };
  }

  list(isPrivate: boolean): DownloadRow[] {
    if (isPrivate) return this.privateRows.map((r) => this.withLive(r));
    return this.store.list().map((r) => this.withLive(r));
  }

  summary(isPrivate: boolean): DownloadSummary {
    let active = 0;
    let received = 0;
    let total = 0;
    let unknown = false;
    for (const l of this.live.values()) {
      if (l.isPrivate !== isPrivate || l.row.state !== 'progressing') continue;
      active++;
      received += l.row.received;
      if (l.row.total > 0) total += l.row.total;
      else unknown = true;
    }
    return { active, progress: active === 0 ? 0 : unknown || total === 0 ? -1 : received / total };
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
    const item = this.live.get(id)?.item ?? null;
    switch (action) {
      case 'pause':
        if (item && !item.isPaused()) item.pause();
        break;
      case 'resume':
        if (item && item.canResume()) item.resume();
        else this.retry(row, isPrivate);
        break;
      case 'retry':
        this.retry(row, isPrivate);
        break;
      case 'cancel':
        item?.cancel();
        break;
      case 'open':
        if (row.state === 'completed' && existsSync(row.path)) void shell.openPath(row.path);
        break;
      case 'show':
        if (existsSync(row.path)) shell.showItemInFolder(row.path);
        else if (existsSync(dirname(row.path))) void shell.openPath(dirname(row.path));
        break;
      case 'remove':
        if (item) return;
        this.dropPartial(row);
        if (isPrivate) {
          this.privateRows = this.privateRows.filter((r) => r.id !== id);
          this.privateResume.delete(id);
        } else {
          this.store.remove(id);
        }
        break;
    }
    this.host.changed();
  }

  /**
   * Retry an interrupted or cancelled download: resume it where the server allows that,
   * otherwise download it again from the start into the same file.
   */
  private retry(row: DownloadRow, isPrivate: boolean): void {
    const l = this.live.get(row.id);
    if (l?.item) {
      if (l.item.getState() === 'interrupted' && l.item.canResume()) l.item.resume();
      return;
    }
    if (row.state !== 'interrupted' && row.state !== 'cancelled') return;
    const ses = this.sessions[isPrivate ? 'private' : 'normal'];
    if (!ses) return;
    const kept = row.path + PARTIAL_SUFFIX;
    try {
      if (existsSync(kept) && !existsSync(row.path)) renameSync(kept, row.path);
    } catch {
      /* resumes from nothing: a full download */
    }
    const info = isPrivate ? this.privateResume.get(row.id) ?? null : this.store.resumeInfo(row.id);
    const onDisk = row.state === 'interrupted' && this.isOwnPartial(row) ? statSync(row.path).size : 0;
    const remember = (key: string, p: Omit<Pending, 'timer'>) => {
      const old = this.pending.get(key);
      if (old) clearTimeout(old.timer);
      const timer = setTimeout(() => this.pending.delete(key), PENDING_MS);
      timer.unref?.();
      this.pending.set(key, { ...p, timer });
    };
    if (info && info.urlChain.length > 0 && (info.etag || info.lastModified) && onDisk > 0 && row.received > 0) {
      const offset = Math.min(row.received, onDisk);
      remember(`path:${row.path}`, { row, isPrivate, resume: true, offset });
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
    // Start over. The partial file is replaced; a file someone else put there is not.
    if (existsSync(row.path)) {
      if (this.isOwnPartial(row)) rmSync(row.path, { force: true });
      else {
        const taken = new Set([...this.live.values()].map((x) => x.row.path));
        row.path = uniquePath(dirname(row.path), row.filename, taken);
        row.filename = basename(row.path);
      }
    }
    if (row.state === 'interrupted' && row.received > 0) row.notice = 'restarted';
    row.received = 0;
    remember(`url:${row.url}`, { row, isPrivate, resume: false, offset: 0 });
    ses.downloadURL(row.url);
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

  /** Deletes the partial file of an unfinished download that leaves the list. */
  private dropPartial(row: DownloadRow): void {
    if (row.state === 'completed') return;
    rmSync(row.path + PARTIAL_SUFFIX, { force: true });
  }

  clearList(since: number): void {
    for (const row of this.store.clearRange(since)) this.dropPartial(row);
    this.host.changed();
  }

  /** Private window downloads are forgotten when the last private window closes. */
  clearPrivate(): void {
    // Running downloads finish normally: the files are the user's.
    this.privateRows = this.privateRows.filter((r) => this.live.has(r.id));
    for (const id of [...this.privateResume.keys()]) if (!this.live.has(id)) this.privateResume.delete(id);
    this.sessions.private = null;
  }

  /** Downloads still running or paused. */
  get activeCount(): number {
    let n = 0;
    for (const l of this.live.values()) if (l.item && (l.row.state === 'progressing' || l.row.state === 'paused')) n++;
    return n;
  }

  /**
   * TreeBrower is quitting: pause the normal downloads that are still running and keep their
   * partial files, so Retry can resume them next time. Private downloads stop.
   */
  prepareForQuit(): void {
    if (this.quitting) return;
    for (const l of this.live.values()) {
      const item = l.item;
      if (!item || l.isPrivate || l.row.state === 'completed' || l.row.state === 'cancelled') continue;
      if (!item.isPaused()) item.pause();
      this.saveResumeInfo(l);
      l.row.received = item.getReceivedBytes();
      l.row.total = item.getTotalBytes();
      l.row.state = 'interrupted';
      l.row.problem = null;
      l.row.speed = 0;
      try {
        if (existsSync(l.row.path)) {
          rmSync(l.row.path + PARTIAL_SUFFIX, { force: true });
          linkSync(l.row.path, l.row.path + PARTIAL_SUFFIX);
        }
      } catch {
        /* no hard links here (some network drives): the download starts over next time */
      }
      this.store.update(l.row);
    }
    this.quitting = true;
  }

  /**
   * Tests: the state a fresh start finds after prepareForQuit() (the downloads Chromium
   * dropped are interrupted rows with their partial files kept), without restarting.
   */
  restartedForTests(): void {
    this.quitting = false;
    this.store.markStaleInterrupted();
  }

  fileExists(path: string): boolean {
    return existsSync(path);
  }
}

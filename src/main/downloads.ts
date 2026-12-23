// Downloads: progress, pause, resume, cancel, open and show in folder.
// Private-window downloads are listed in memory only; the files themselves are kept.
import { shell, type DownloadItem, type Session, type WebContents } from 'electron';
import { existsSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { DownloadStore } from './db/stores.ts';
import type { DownloadRow, DownloadState, DownloadSummary } from '../shared/types.ts';
import type { Tab } from './tab.ts';

interface Live {
  row: DownloadRow;
  item: DownloadItem | null;
  isPrivate: boolean;
  tab: Tab | null;
}

export interface DownloadHost {
  tabForWebContents(wc: WebContents): Tab | null;
  downloadDir(): string;
  /** Throttled notification that rows or the summary changed. */
  changed(): void;
}

/** Characters that are unsafe in file names on Windows or macOS. */
export function safeFilename(name: string): string {
  let n = basename(name.replace(/\\/g, '/')).replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_').replace(/^[. ]+|[. ]+$/g, '').trim();
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(n)) n = `_${n}`;
  if (!n) n = 'download';
  return n.slice(0, 200);
}

function uniquePath(dir: string, filename: string, taken: Set<string>): string {
  const ext = extname(filename);
  const stem = filename.slice(0, filename.length - ext.length);
  let candidate = join(dir, filename);
  for (let i = 1; existsSync(candidate) || taken.has(candidate); i++) candidate = join(dir, `${stem} (${i})${ext}`);
  return candidate;
}

export class DownloadManager {
  private readonly live = new Map<number, Live>();
  private privateRows: DownloadRow[] = [];
  private nextPrivateId = -1;
  private readonly store: DownloadStore;
  private readonly host: DownloadHost;

  constructor(store: DownloadStore, host: DownloadHost) {
    this.store = store;
    this.host = host;
    store.markStaleInterrupted();
  }

  install(ses: Session, isPrivate: boolean): void {
    ses.on('will-download', (_event, item, wc) => this.start(item, wc, isPrivate));
  }

  private start(item: DownloadItem, wc: WebContents | undefined, isPrivate: boolean): void {
    const filename = safeFilename(item.getFilename());
    const taken = new Set([...this.live.values()].map((l) => l.row.path));
    const path = uniquePath(this.host.downloadDir(), filename, taken);
    item.setSavePath(path);
    const row: DownloadRow = {
      id: 0,
      url: item.getURL(),
      filename: basename(path),
      path,
      state: 'progressing',
      received: 0,
      total: item.getTotalBytes(),
      startTime: Date.now(),
      canResume: false,
    };
    if (isPrivate) {
      row.id = this.nextPrivateId--;
      this.privateRows.unshift(row);
    } else {
      row.id = this.store.insert(row);
    }
    const tab = wc ? this.host.tabForWebContents(wc) : null;
    if (tab) tab.downloads++;
    const live: Live = { row, item, isPrivate, tab };
    this.live.set(row.id, live);

    const update = (state: DownloadState) => {
      row.state = state;
      row.received = item.getReceivedBytes();
      row.total = item.getTotalBytes();
      row.path = item.getSavePath() || row.path;
      row.canResume = item.canResume();
      if (!isPrivate) this.store.update(row.id, state, row.received, row.total, row.path);
      this.host.changed();
    };

    item.on('updated', (_e, state) => {
      update(state === 'interrupted' ? 'interrupted' : item.isPaused() ? 'paused' : 'progressing');
    });
    item.once('done', (_e, state) => {
      update(state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'interrupted');
      live.item = null;
      item.removeAllListeners('updated');
      if (live.tab) {
        live.tab.downloads = Math.max(0, live.tab.downloads - 1);
        live.tab = null;
      }
      this.live.delete(row.id);
      if (isPrivate) this.privateRowsTrim();
    });
    this.host.changed();
  }

  private privateRowsTrim(): void {
    if (this.privateRows.length > 200) this.privateRows.length = 200;
  }

  list(isPrivate: boolean): DownloadRow[] {
    if (isPrivate) {
      return this.privateRows.map((r) => ({ ...r, canResume: this.live.get(r.id)?.item?.canResume() ?? false }));
    }
    const rows = this.store.list();
    return rows.map((r) => {
      const l = this.live.get(r.id);
      return l ? { ...l.row, canResume: l.item?.canResume() ?? false } : r;
    });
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
    return this.store.list().find((r) => r.id === id) ?? null;
  }

  action(id: number, action: 'pause' | 'resume' | 'cancel' | 'open' | 'show' | 'remove', isPrivate: boolean): void {
    const row = this.find(id, isPrivate);
    if (!row) return;
    const item = this.live.get(id)?.item ?? null;
    switch (action) {
      case 'pause':
        if (item && !item.isPaused()) item.pause();
        break;
      case 'resume':
        if (item && item.canResume()) item.resume();
        break;
      case 'cancel':
        item?.cancel();
        break;
      case 'open':
        if (row.state === 'completed' && existsSync(row.path)) void shell.openPath(row.path);
        break;
      case 'show':
        if (existsSync(row.path)) shell.showItemInFolder(row.path);
        break;
      case 'remove':
        if (item) return;
        if (isPrivate) this.privateRows = this.privateRows.filter((r) => r.id !== id);
        else this.store.remove(id);
        break;
    }
    this.host.changed();
  }

  clearList(since: number): void {
    this.store.clearRange(since);
    this.host.changed();
  }

  /** Private window downloads are forgotten when the last private window closes. */
  clearPrivate(): void {
    // Running downloads finish normally: the files are the user's.
    this.privateRows = this.privateRows.filter((r) => this.live.has(r.id));
  }

  get activeCount(): number {
    return this.live.size;
  }

  fileExists(path: string): boolean {
    return existsSync(path);
  }
}

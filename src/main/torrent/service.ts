// Torrents as the rest of TreeBrower sees them. Small and always loaded; the manager and
// the helper code (src/main/torrent/manager.ts, bundled apart) load on first use: a magnet
// link, a .torrent file, the Torrents tab, or torrents left running last time.
import { app, dialog, shell } from 'electron';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { TorrentHost, TorrentManager, TorrentSource } from './manager.ts';
import type { TorrentStore } from '../db/stores.ts';
import type { RequestHandlers } from '../web-request.ts';
import type { Settings, TorrentsInfo } from '../../shared/types.ts';
import { MAX_TORRENT_FILE_BYTES, parseMagnet } from '../../shared/torrent.ts';
import { DIST_DIR, TORRENT_MODULE } from '../env.ts';

/** Torrents left running last time start this long after launch, not during it. */
const RESUME_DELAY_MS = 4000;

export interface TorrentServiceHost {
  store: TorrentStore;
  settings(): Readonly<Settings>;
  downloadDir(): string;
  userData: string;
  changed(): void;
  mark(path: string, isPrivate: boolean): Promise<void>;
}

const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0|\[::\])$/i;

/** The rqbit binary: shipped next to the app, or built into build-cache/ for development. */
export function helperBinary(): string | null {
  const exe = process.platform === 'win32' ? 'rqbit.exe' : 'rqbit';
  const candidates = [
    process.env.TB_RQBIT_PATH ?? '',
    app.isPackaged ? join(process.resourcesPath, 'rqbit', exe) : '',
    // Development: dist/ sits next to build-cache/ in the project folder.
    join(DIST_DIR, '..', 'build-cache', 'rqbit', `${process.platform}-${process.arch}`, exe),
  ];
  for (const c of candidates) if (c && isAbsolute(c) && existsSync(c)) return c;
  return null;
}

export class TorrentService {
  private readonly host: TorrentServiceHost;
  private mgr: TorrentManager | null = null;
  private resumeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(host: TorrentServiceHost) {
    this.host = host;
  }

  get loaded(): boolean {
    return !!this.mgr;
  }

  manager(): TorrentManager {
    if (this.mgr) return this.mgr;
    const { TorrentManager: Manager } = require(TORRENT_MODULE) as typeof import('./manager.ts');
    const h = this.host;
    const host: TorrentHost = {
      store: h.store,
      settings: h.settings,
      downloadDir: h.downloadDir,
      userData: h.userData,
      binary: helperBinary,
      // Tests and benchmarks: a local tracker only (no DHT, local discovery or port mapping).
      offline: process.env.TB_TORRENT_OFFLINE === '1' && (!app.isPackaged || !!process.env.TB_BENCH_OUT),
      changed: h.changed,
      mark: h.mark,
      showInFolder: (p) => shell.showItemInFolder(p),
    };
    this.mgr = new Manager(host);
    return this.mgr;
  }

  /** At launch: torrents that were downloading or seeding start again, a little later. */
  startup(): void {
    if (this.host.store.activeCount() === 0) return;
    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = null;
      this.manager().resume();
    }, RESUME_DELAY_MS);
  }

  info(isPrivate: boolean): TorrentsInfo {
    // An empty list needs no torrent code: the page can show it without loading any.
    if (!this.mgr && this.host.store.count() === 0) {
      return { rows: [], helper: 'stopped', pending: [], noticeSeen: this.host.settings().torrentNoticeSeen, private: isPrivate };
    }
    return this.manager().info(isPrivate);
  }

  /** A magnet link from a website, the address bar or the system. */
  openMagnet(url: string, isPrivate: boolean): boolean {
    if (!parseMagnet(url)) return false;
    this.manager().open({ kind: 'magnet', text: url }, isPrivate);
    return true;
  }

  /** A .torrent file on disk: a finished download, or one picked in a dialog. */
  openFile(path: string, isPrivate: boolean): boolean {
    let bytes: Buffer;
    try {
      const st = lstatSync(path);
      if (!st.isFile() || st.size > MAX_TORRENT_FILE_BYTES) return false;
      bytes = readFileSync(path);
    } catch {
      return false;
    }
    this.manager().open({ kind: 'torrent', bytes: new Uint8Array(bytes), label: path }, isPrivate);
    return true;
  }

  openBytes(bytes: Uint8Array, label: string, isPrivate: boolean): void {
    const source: TorrentSource = { kind: 'torrent', bytes, label };
    this.manager().open(source, isPrivate);
  }

  async pickFile(parent: Electron.BaseWindow | null, isPrivate: boolean): Promise<boolean> {
    const opts: Electron.OpenDialogOptions = { title: 'Open torrent file', properties: ['openFile'], filters: [{ name: 'Torrent files', extensions: ['torrent'] }] };
    const r = parent ? await dialog.showOpenDialog(parent, opts) : await dialog.showOpenDialog(opts);
    const path = r.filePaths[0];
    return !r.canceled && !!path && this.openFile(path, isPrivate);
  }

  async pickFolder(parent: Electron.BaseWindow | null, token: string, isPrivate: boolean): Promise<void> {
    const opts: Electron.OpenDialogOptions = { title: 'Choose where to save the torrent', defaultPath: this.host.downloadDir(), properties: ['openDirectory', 'createDirectory'] };
    const r = parent ? await dialog.showOpenDialog(parent, opts) : await dialog.showOpenDialog(opts);
    const dir = r.filePaths[0];
    if (!r.canceled && dir) this.manager().changeFolder(token, dir, isPrivate);
  }

  summary(isPrivate: boolean): { active: number; done: number; size: number; speed: number } {
    return this.mgr?.summary(isPrivate) ?? { active: 0, done: 0, size: 0, speed: 0 };
  }

  get activeCount(): number {
    return this.mgr?.activeCount ?? 0;
  }

  settingsChanged(key: keyof Settings): void {
    this.mgr?.settingsChanged(key);
  }

  /**
   * Keeps websites away from the helper's API: requests to its port on this computer are
   * refused before they leave TreeBrower. (The API also needs a password no page has.)
   */
  guard(): RequestHandlers {
    return {
      beforeRequest: (d) => {
        if (!this.mgr) return {};
        const ports = this.mgr.helperPorts();
        if (ports.length === 0) return {};
        try {
          const u = new URL(d.url);
          const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
          if (LOOPBACK.test(u.hostname) && ports.includes(port)) return { cancel: true };
        } catch {
          /* not a URL the pipeline would pass */
        }
        return {};
      },
    };
  }

  isDefaultMagnetApp(): boolean {
    const a = this.protocolArgs();
    return a ? app.isDefaultProtocolClient('magnet', a.path, a.args) : app.isDefaultProtocolClient('magnet');
  }

  /** Only from the Settings button: TreeBrower never makes itself the magnet app on its own. */
  makeDefaultMagnetApp(): boolean {
    const a = this.protocolArgs();
    return a ? app.setAsDefaultProtocolClient('magnet', a.path, a.args) : app.setAsDefaultProtocolClient('magnet');
  }

  private protocolArgs(): { path: string; args: string[] } | null {
    // A development run is "electron <app folder>": the system must start it the same way.
    return app.isPackaged || process.defaultApp !== true ? null : { path: process.execPath, args: [app.getAppPath()] };
  }

  clearPrivate(): void {
    this.mgr?.clearPrivate();
  }

  prepareForQuit(): void {
    if (this.resumeTimer) clearTimeout(this.resumeTimer);
    this.resumeTimer = null;
    this.mgr?.prepareForQuit();
  }
}

// Services shared across main-process modules. Filled in once by main.ts at startup,
// before any window exists, so modules can use it without import cycles.
import type { Session } from 'electron';
import type { Database } from './db/database.ts';
import type { Stores } from './db/stores.ts';
import type { SettingsManager } from './settings.ts';
import type { DownloadManager } from './downloads.ts';
import type { PermissionManager } from './permissions.ts';
import type { SessionStore } from './session-store.ts';
import type { SleepManager } from './sleep-manager.ts';
import type { AdBlocker } from './adblock/adblock.ts';
import type { FilterUpdater } from './adblock/updater.ts';
import type { UpdateController } from './update/controller.ts';
import type { TabMemoryMonitor } from './tab-memory.ts';
import type { VideoService } from './video/service.ts';
import type { TorrentService } from './torrent/service.ts';

export interface AppContext {
  db: Database;
  stores: Stores;
  settings: SettingsManager;
  uiSession: Session;
  webSession: Session;
  /** The in-memory session shared by open private windows; created on demand. */
  privateSession: () => Session;
  downloads: DownloadManager;
  permissions: PermissionManager;
  sessionStore: SessionStore;
  sleep: SleepManager;
  adblock: AdBlocker;
  filterUpdater: FilterUpdater;
  updates: UpdateController;
  tabMemory: TabMemoryMonitor;
  videos: VideoService;
  torrents: TorrentService;
  quitting: boolean;
}

export const ctx = {} as AppContext;

// Paths and build-time flags for the main process.
import { app } from 'electron';
import { join } from 'node:path';

declare const __DEV__: boolean;

/** True only for `npm run dev` builds. Release builds are compiled with __DEV__ = false. */
export const IS_DEV: boolean = __DEV__;

/** DevTools are never available in release builds; in dev builds only with TB_DEVTOOLS=1. */
export const DEVTOOLS_ENABLED = IS_DEV && !app.isPackaged && process.env.TB_DEVTOOLS === '1';

export const IS_MAC = process.platform === 'darwin';
export const IS_WIN = process.platform === 'win32';

/** dist/ directory: main, preload and renderer bundles live under it. */
export const DIST_DIR = join(__dirname, '..');
export const RENDERER_DIR = join(DIST_DIR, 'renderer');
export const PRELOAD_UI = join(DIST_DIR, 'preload', 'ui.js');
export const PRELOAD_PAGE = join(DIST_DIR, 'preload', 'page.js');
/** Ad blocker's cosmetic-filter preload for web pages (no API exposed to the page). */
export const PRELOAD_ADBLOCK = join(DIST_DIR, 'preload', 'adblock.js');
/** Download button on videos (no API exposed to the page). */
export const PRELOAD_VIDEO = join(DIST_DIR, 'preload', 'video.js');
export const FILTER_WORKER = join(DIST_DIR, 'main', 'filter-worker.js');
/** App update code (network, download, verification); loaded only when an update check runs. */
export const APP_UPDATE_MODULE = join(DIST_DIR, 'main', 'app-update.js');
/** Multi-part download engine; loaded on the first download big enough to try parts. */
export const DL_ENGINE_MODULE = join(DIST_DIR, 'main', 'download-engine.js');
/** Utility process for SHA-256 checks of finished downloads. */
export const DL_WORKER = join(DIST_DIR, 'main', 'download-worker.js');
/** Torrent manager and helper control; loaded when torrents are first used. */
export const TORRENT_MODULE = join(DIST_DIR, 'main', 'torrent-engine.js');
export const VIDEO_WORKER = join(DIST_DIR, 'main', 'video-worker.js');
/** Bundled, prebuilt ad blocker engines. */
export const FILTERS_DIR = join(DIST_DIR, 'filters');

export const UI_SESSION_PARTITION = 'treebrower-ui';
export const WEB_SESSION_PARTITION = 'persist:web';
/** In-memory, cookie-less session used only to download filter list updates. */
export const UPDATER_SESSION_PARTITION = 'treebrower-updates';
/** In-memory, cookie-less session used only to check for and download TreeBrower updates. */
export const APP_UPDATE_SESSION_PARTITION = 'treebrower-app-updates';

/** Layout heights in CSS pixels; the UI's CSS uses the same numbers. */
export const LAYOUT = {
  tabStrip: 38,
  toolbar: 40,
  bookmarksBar: 30,
  findBar: 38,
} as const;

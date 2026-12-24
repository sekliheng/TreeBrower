// Types shared by the main process and the browser UI. Type-only module.
import type { Security } from './url.ts';

export interface TabInfo {
  id: number;
  title: string;
  url: string;
  favicon: string | null;
  pinned: boolean;
  muted: boolean;
  audible: boolean;
  loading: boolean;
  asleep: boolean;
  crashed: boolean;
}

export interface NavInfo {
  url: string;
  canGoBack: boolean;
  canGoForward: boolean;
  loading: boolean;
  security: Security;
  bookmarked: boolean;
  zoomPercent: number;
  shield: ShieldInfo;
  /** Video download icon for the current page. */
  video: VideoToolbarInfo;
}

/**
 * The ad blocker shield for the active tab. none: not a web page. on: blocking. off-site:
 * turned off for this site. off: turned off everywhere. error: the engine failed to load.
 */
export type ShieldState = 'none' | 'on' | 'off-site' | 'off' | 'error';

export interface ShieldInfo {
  state: ShieldState;
  /** Requests and popups blocked on this page since it loaded. */
  blocked: number;
  site: string | null;
}

export interface ShieldPayload extends ShieldInfo {
  private: boolean;
}

export interface DownloadSummary {
  active: number;
  /** 0..1, or -1 if any active download has an unknown size. */
  progress: number;
  /** Bytes per second across every running download and torrent. */
  speed: number;
}

export interface BookmarkBarItem {
  id: number;
  title: string;
  url: string;
  favicon: string | null;
}

export interface UiState {
  platform: NodeJS.Platform;
  private: boolean;
  fullscreen: boolean;
  tabs: TabInfo[];
  activeId: number;
  nav: NavInfo;
  showBookmarksBar: boolean;
  bookmarksBar: BookmarkBarItem[];
  downloads: DownloadSummary;
  find: { open: boolean; active: number; matches: number };
  /** Height of the browser UI strip in CSS pixels, so the UI layout matches the content inset. */
  uiHeight: number;
  /** A newer TreeBrower version, shown as a dot on the menu button; null when there is none. */
  updateVersion: string | null;
  /** Time of the last switch to another tab, `Date.now()`, the clock of the UI's key log (see BrowserWindowCtl.switchedAt). */
  switchedAt: number;
}

export interface Suggestion {
  kind: 'search' | 'url' | 'history' | 'bookmark';
  title: string;
  url: string;
  /** What goes into the address bar when this row is selected. */
  fill: string;
}

export interface SuggestionsPayload {
  items: Suggestion[];
  selected: number;
}

export interface PermissionPrompt {
  id: number;
  origin: string;
  /** Human-readable list, e.g. "use your camera and microphone". */
  what: string;
}

export interface BookmarkEditPayload {
  id: number;
  title: string;
  url: string;
}

export type OverlayPayload =
  | { mode: 'suggestions'; data: SuggestionsPayload }
  | { mode: 'permission'; data: PermissionPrompt }
  | { mode: 'bookmark'; data: BookmarkEditPayload }
  | { mode: 'shield'; data: ShieldPayload }
  | { mode: 'video'; data: VideoMenuPayload };

/** One choice in the video download menu. The token names it in main; the menu never sees URLs. */
export interface VideoMenuItem {
  token: string;
  /** "720p", "Audio only" or "Video". */
  label: string;
  /** "MP4" or "WebM". */
  format: string;
  /** Bytes; 0 if unknown. */
  size: number;
  /** The size is worked out from bit rates, not reported by the server. */
  estimated: boolean;
  audioOnly: boolean;
}

/** A video on the page and its choices. */
export interface VideoMenuGroup {
  /** "Video 1 · 1280×720"; empty when there is only one video. */
  name: string;
  items: VideoMenuItem[];
  /** Why this video cannot be downloaded, when it cannot. */
  problem: 'protected' | 'live' | 'unsupported' | 'error' | null;
}

export interface VideoMenuPayload {
  state: 'loading' | 'ready' | 'blocked' | 'none';
  /** The page title the file is named after. */
  title: string;
  site: string | null;
  /** The service whose terms forbid downloading, for state 'blocked'. */
  service: string | null;
  groups: VideoMenuGroup[];
  /** More than one source matched and TreeBrower could not tell which plays. */
  uncertain: boolean;
  private: boolean;
}

/** The toolbar's video icon for the active tab. */
export type VideoToolbarInfo = { state: 'ready'; count: number } | { state: 'blocked'; service: string } | null;

export interface HistoryRow {
  id: number;
  url: string;
  title: string;
  visitTime: number;
}

export interface Bookmark {
  id: number;
  url: string;
  title: string;
  created: number;
  position: number;
  favicon: string | null;
}

/** 'queued' waits for a free place in the queue (or for the schedule to start). */
export type DownloadState = 'queued' | 'progressing' | 'paused' | 'completed' | 'cancelled' | 'interrupted';

/**
 * Why a download stopped, as far as TreeBrower can tell. Chromium does not report the
 * reason for its own downloads; TreeBrower checks the folder and the free space itself.
 */
export type DownloadProblem = 'no-space' | 'no-folder' | 'network' | 'expired' | 'server' | 'protected' | 'live' | 'convert';

/** Something the list should say about a download that is not an error. */
export type DownloadNotice = 'restarted' | 'folder-fallback' | 'changed';

/** How the file is downloaded: Chromium's own download, TreeBrower's parts, or a video. */
export type DownloadEngine = 'chromium' | 'parts' | 'video';

export type DownloadCategory = 'video' | 'music' | 'documents' | 'programs' | 'compressed' | 'other';

export type ShaState = 'none' | 'checking' | 'ok' | 'mismatch' | 'error';

export interface DownloadRow {
  id: number;
  url: string;
  filename: string;
  path: string;
  state: DownloadState;
  received: number;
  total: number;
  startTime: number;
  canResume: boolean;
  /** Bytes per second right now; 0 when not running. */
  speed: number;
  problem: DownloadProblem | null;
  notice: DownloadNotice | null;
  kind: 'file' | 'video';
  engine: DownloadEngine;
  category: DownloadCategory;
  /** This download's own limit in bytes per second; 0 means none. */
  speedLimit: number;
  /** Connections in use now. */
  connections: number;
  /** Why a queued download waits. */
  waiting: 'queue' | 'schedule' | null;
  /** SHA-256 of the finished file, once checked. */
  sha256: string;
  expectedSha256: string;
  shaState: ShaState;
  /** Video downloads while running: segments on disk of all segments (not stored). */
  segments?: { done: number; total: number } | null;
}

export type DownloadAction = 'pause' | 'resume' | 'retry' | 'cancel' | 'open' | 'show' | 'remove' | 'start-now';
export type DownloadBulkAction = 'pause' | 'resume' | 'cancel' | 'retry';

/** One part of a multi-part download, for the details view. */
export interface DownloadPartInfo {
  start: number;
  end: number;
  pos: number;
  active: boolean;
  speed: number;
}

export interface DownloadDetails {
  id: number;
  url: string;
  /** Where the file actually comes from (after redirects). */
  source: string;
  engine: DownloadEngine;
  parts: DownloadPartInfo[];
  /** Video downloads: segments done of all segments. */
  segments: { done: number; total: number } | null;
}

export type ThemeSetting = 'system' | 'light' | 'dark';

export interface Settings {
  searchEngine: string;
  homepage: string;
  theme: ThemeSetting;
  downloadDir: string;
  /** Minutes in the background before a tab sleeps. 0 means never. */
  sleepMinutes: number;
  showBookmarksBar: boolean;
  adblockEnabled: boolean;
  adblockMode: AdblockMode;
  /** Check for a new TreeBrower version once a day in the background. */
  autoCheckUpdates: boolean;
  /** Show each tab's memory use on the tab. */
  showTabMemory: boolean;
  /** Downloads running at the same time; the rest wait in the queue. */
  downloadsMaxActive: number;
  /** All downloads together, in KB per second; 0 means no limit. */
  downloadSpeedLimit: number;
  /** Start and stop the download queue at set times (while TreeBrower is open). */
  downloadScheduleEnabled: boolean;
  /** "HH:MM", local time. */
  downloadScheduleStart: string;
  downloadScheduleStop: string;
  /** The downloads page tab shown last. */
  lastDownloadsTab: 'manager' | 'torrents';
  /** Show a Download button on videos while they play. */
  showVideoButton: boolean;
  /** Torrents downloading at the same time; the rest wait. Seeding ones do not count. */
  torrentMaxActive: number;
  /** KB per second for all torrents together; 0 means no limit. */
  torrentDownloadLimit: number;
  torrentUploadLimit: number;
  /** When a finished torrent stops uploading. */
  torrentSeedMode: 'ratio' | 'finished' | 'forever';
  /** The ratio for torrentSeedMode 'ratio', in hundredths (100 is 1.0). */
  torrentSeedRatio: number;
  /** Ask the router to forward the torrent port (UPnP). */
  torrentUpnp: boolean;
  /** The note about what torrents share was shown. */
  torrentNoticeSeen: boolean;
}

export type TorrentState = 'resolving' | 'queued' | 'downloading' | 'seeding' | 'paused' | 'finished' | 'error';

/** Why a torrent stopped or waits, as far as TreeBrower can tell. */
export type TorrentProblem = 'no-space' | 'no-folder' | 'no-peers' | 'helper' | 'error';

export interface TorrentRow {
  id: number;
  infoHash: string;
  name: string;
  folder: string;
  state: TorrentState;
  problem: TorrentProblem | null;
  /** Bytes of the chosen files. */
  size: number;
  done: number;
  downSpeed: number;
  upSpeed: number;
  peers: number;
  /** Seconds; -1 if unknown. */
  eta: number;
  /** All bytes uploaded, across restarts. */
  uploaded: number;
  files: number;
  selected: number;
  /** The torrent's own "private" flag: trackers only, no DHT, peer exchange or local discovery. */
  privateTorrent: boolean;
  added: number;
}

export interface TorrentPreviewFile {
  index: number;
  path: string;
  length: number;
}

/** Shown before a torrent starts; nothing is downloaded until the person confirms. */
export interface TorrentPreview {
  token: string;
  name: string;
  size: number;
  files: TorrentPreviewFile[];
  folder: string;
  /** Free bytes in the folder; -1 if unknown. */
  free: number;
  privateTorrent: boolean;
  /** Why it cannot be added, if it cannot. */
  problem: string | null;
}

export interface TorrentsInfo {
  rows: TorrentRow[];
  helper: 'stopped' | 'starting' | 'running' | 'failed';
  /** A magnet or .torrent file is waiting for the person's choice. */
  pending: { token: string; label: string; state: 'resolving' | 'ready' | 'failed'; preview: TorrentPreview | null; error: string | null }[];
  noticeSeen: boolean;
  private: boolean;
}

export type AdblockMode = 'ads' | 'ads-trackers';

/** What the ad blocker section of Settings shows. */
export interface AdblockInfo {
  enabled: boolean;
  mode: AdblockMode;
  allowed: string[];
  engine: 'loading' | 'ready' | 'error';
  source: 'cache' | 'bundled' | null;
  /** When the lists in use were compiled (ms since epoch; 0 if unknown). */
  listsTime: number;
  update: 'idle' | 'updating' | 'failed' | 'updated';
  updateError: string | null;
  cacheProblem: string | null;
  lastAttempt: number;
}

export type PermissionKind = 'camera' | 'microphone' | 'geolocation' | 'notifications';

export interface SitePermission {
  origin: string;
  permission: PermissionKind;
  allowed: boolean;
}

export type ClearRange = 'hour' | 'day' | 'week' | 'month' | 'all';
export type ClearKind = 'history' | 'cookies' | 'cache' | 'downloads' | 'permissions' | 'zoom';

/** Where "Check for updates" is: what Settings > About TreeBrower shows. */
export type UpdateStatus = 'idle' | 'checking' | 'up-to-date' | 'available' | 'downloading' | 'ready' | 'error';

export type UpdateProblem = 'offline' | 'rate-limit' | 'bad-response' | 'no-installer' | 'download' | 'verify' | 'install';

export interface UpdateInfo {
  status: UpdateStatus;
  /** The running version. */
  current: string;
  /** Last successful check (ms since epoch; 0 if never). */
  lastCheck: number;
  /** The newer release, when one was found. */
  latest: { version: string; notes: string; published: number; installer: string; size: number } | null;
  /** Download progress in bytes, while downloading. */
  progress: { received: number; total: number } | null;
  error: { kind: UpdateProblem; message: string; retry: 'check' | 'download' | 'install' } | null;
  /** How the update is installed here: mac opens the disk image, win runs the installer. */
  platform: 'mac' | 'win' | 'other';
  /** "Later" was chosen: the menu dot is hidden until a newer version or a new check. */
  dismissed: boolean;
  releasesUrl: string;
}

/** Answer to an install request: nothing is done while downloads run, unless confirmed. */
export interface UpdateInstallResult {
  info: UpdateInfo;
  runningDownloads: number;
}

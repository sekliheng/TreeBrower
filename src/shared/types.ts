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
  | { mode: 'shield'; data: ShieldPayload };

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

export type DownloadState = 'progressing' | 'paused' | 'completed' | 'cancelled' | 'interrupted';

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

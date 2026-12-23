// Session file format: the tabs and windows to reopen after quit or crash.
// Pure helpers so parsing and validation can be unit tested.

export interface SavedEntry {
  url: string;
  title: string;
  pageState?: string;
}

export interface SavedTab {
  url: string;
  title: string;
  favicon?: string;
  pinned: boolean;
  muted: boolean;
  entries: SavedEntry[];
  index: number;
  scrollX: number;
  scrollY: number;
  lastActive: number;
}

export interface SavedWindow {
  bounds?: { x: number; y: number; width: number; height: number };
  maximized?: boolean;
  activeIndex: number;
  tabs: SavedTab[];
}

export interface SessionFile {
  version: 1;
  savedAt: number;
  windows: SavedWindow[];
}

const MAX_WINDOWS = 20;
const MAX_TABS = 500;
const MAX_ENTRIES = 50;
const MAX_URL = 8192;
const MAX_TITLE = 1024;
const MAX_PAGE_STATE = 512 * 1024;
const MAX_FAVICON = 64 * 1024;

function str(v: unknown, max: number): string | null {
  return typeof v === 'string' && v.length <= max ? v : null;
}

function num(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function isRestorableUrl(url: string): boolean {
  return /^(https?:|file:|treebrower:|about:blank$|data:)/i.test(url);
}

function parseEntry(v: unknown): SavedEntry | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const url = str(o.url, MAX_URL);
  if (!url || !isRestorableUrl(url)) return null;
  const entry: SavedEntry = { url, title: str(o.title, MAX_TITLE) ?? '' };
  const ps = str(o.pageState, MAX_PAGE_STATE);
  if (ps && /^[A-Za-z0-9+/=]*$/.test(ps)) entry.pageState = ps;
  return entry;
}

export function parseTab(v: unknown): SavedTab | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const url = str(o.url, MAX_URL);
  if (!url || !isRestorableUrl(url)) return null;
  const entries = Array.isArray(o.entries)
    ? o.entries.slice(-MAX_ENTRIES).map(parseEntry).filter((e): e is SavedEntry => e !== null)
    : [];
  let index = Math.trunc(num(o.index, entries.length - 1));
  if (index < 0 || index >= entries.length) index = entries.length - 1;
  const favicon = str(o.favicon, MAX_FAVICON);
  return {
    url,
    title: str(o.title, MAX_TITLE) ?? '',
    ...(favicon && favicon.startsWith('data:image/') ? { favicon } : {}),
    pinned: o.pinned === true,
    muted: o.muted === true,
    entries,
    index,
    scrollX: Math.max(0, num(o.scrollX)),
    scrollY: Math.max(0, num(o.scrollY)),
    lastActive: num(o.lastActive),
  };
}

function parseWindow(v: unknown): SavedWindow | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (!Array.isArray(o.tabs)) return null;
  const tabs = o.tabs.slice(0, MAX_TABS).map(parseTab).filter((t): t is SavedTab => t !== null);
  if (tabs.length === 0) return null;
  let activeIndex = Math.trunc(num(o.activeIndex));
  if (activeIndex < 0 || activeIndex >= tabs.length) activeIndex = 0;
  const w: SavedWindow = { activeIndex, tabs, maximized: o.maximized === true };
  const b = o.bounds as Record<string, unknown> | undefined;
  if (b && typeof b === 'object') {
    const bounds = { x: num(b.x), y: num(b.y), width: num(b.width), height: num(b.height) };
    if (bounds.width >= 400 && bounds.height >= 300) w.bounds = bounds;
  }
  return w;
}

/** Parse untrusted JSON text. Returns null when the file is missing, corrupt or empty. */
export function parseSession(text: string | null | undefined): SessionFile | null {
  if (!text) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (o.version !== 1 || !Array.isArray(o.windows)) return null;
  const windows = o.windows.slice(0, MAX_WINDOWS).map(parseWindow).filter((w): w is SavedWindow => w !== null);
  if (windows.length === 0) return null;
  return { version: 1, savedAt: num(o.savedAt), windows };
}

export function serializeSession(windows: SavedWindow[], now = Date.now()): string {
  const file: SessionFile = { version: 1, savedAt: now, windows };
  return JSON.stringify(file);
}

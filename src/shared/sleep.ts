// Rules for putting background tabs to sleep. Pure functions so they can be unit tested.

export interface SleepCandidate {
  id: number;
  active: boolean;
  pinned: boolean;
  asleep: boolean;
  /** Has a live webContents (internal pages and awake web pages). */
  hasView: boolean;
  audible: boolean;
  /** Camera, microphone or screen capture was granted to the current document. */
  capturing: boolean;
  downloads: number;
  /** The page holds form input the user has not submitted. */
  unsavedInput: boolean;
  /** Developer tools are open for the tab. */
  devTools: boolean;
  /** Last time the tab was the active tab (ms since epoch). */
  lastActive: number;
}

export type SleepBlocker =
  | 'active' | 'pinned' | 'asleep' | 'no-view' | 'audible' | 'capturing' | 'downloading'
  | 'unsaved-input' | 'devtools';

/** Why a tab may not sleep, or null if it may. Ignores time; see `isIdleLongEnough`. */
export function sleepBlocker(t: SleepCandidate): SleepBlocker | null {
  if (t.asleep) return 'asleep';
  if (!t.hasView) return 'no-view';
  if (t.active) return 'active';
  if (t.pinned) return 'pinned';
  if (t.audible) return 'audible';
  if (t.capturing) return 'capturing';
  if (t.downloads > 0) return 'downloading';
  if (t.devTools) return 'devtools';
  if (t.unsavedInput) return 'unsaved-input';
  return null;
}

export function isIdleLongEnough(t: SleepCandidate, now: number, sleepAfterMs: number): boolean {
  return sleepAfterMs > 0 && now - t.lastActive >= sleepAfterMs;
}

/** Tabs that the timer should put to sleep now. `sleepAfterMs` of 0 means never. */
export function tabsToSleep(tabs: readonly SleepCandidate[], now: number, sleepAfterMs: number): number[] {
  return tabs
    .filter((t) => sleepBlocker(t) === null && isIdleLongEnough(t, now, sleepAfterMs))
    .map((t) => t.id);
}

/**
 * Under memory pressure: the least recently used eligible tabs first, at most `count`.
 * A short grace period stops a tab the user just left from sleeping at once.
 */
export function lowMemoryVictims(
  tabs: readonly SleepCandidate[],
  count: number,
  now: number,
  graceMs = 30_000,
): number[] {
  return tabs
    .filter((t) => sleepBlocker(t) === null && now - t.lastActive >= graceMs)
    .sort((a, b) => a.lastActive - b.lastActive)
    .slice(0, Math.max(0, count))
    .map((t) => t.id);
}

export interface MemoryReading {
  totalKB: number;
  /** Memory available to apps without paging (KB). */
  availableKB: number;
}

/** True when the system is short of memory: under 10% or 400 MB available, whichever is larger. */
export function isLowMemory(m: MemoryReading): boolean {
  if (m.totalKB <= 0) return false;
  const floor = Math.max(m.totalKB * 0.1, 400 * 1024);
  return m.availableKB < floor;
}

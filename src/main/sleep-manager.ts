// Puts background tabs to sleep after the configured idle time, and the least recently
// used ones first when the system runs low on memory.
import { freemem, totalmem } from 'node:os';
import { isLowMemory, lowMemoryVictims, sleepBlocker, tabsToSleep, type MemoryReading, type SleepCandidate } from '../shared/sleep.ts';
import type { Tab } from './tab.ts';

const CHECK_INTERVAL_MS = 30_000;
/** How many tabs to free per check while memory stays low. */
const LOW_MEMORY_BATCH = 3;

export function readSystemMemory(): MemoryReading {
  const totalKB = totalmem() / 1024;
  // availableMemory() counts reclaimable pages (inactive/standby), unlike freemem() on macOS.
  const avail = typeof process.availableMemory === 'function' ? process.availableMemory() : freemem();
  return { totalKB, availableKB: avail / 1024 };
}

export function candidateOf(tab: Tab): SleepCandidate {
  return {
    id: tab.id,
    active: tab.win.active === tab,
    pinned: tab.pinned,
    asleep: tab.asleep,
    hasView: tab.view !== null,
    audible: tab.audible,
    capturing: tab.capturing,
    downloads: tab.downloads,
    unsavedInput: false, // checked asynchronously just before sleeping
    devTools: tab.wc?.isDevToolsOpened() ?? false,
    lastActive: tab.lastActive,
  };
}

export class SleepManager {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private readonly allTabs: () => Tab[];
  private sleepAfterMs: number;
  private readonly memory: () => MemoryReading;

  constructor(allTabs: () => Tab[], sleepMinutes: number, memory: () => MemoryReading = readSystemMemory) {
    this.allTabs = allTabs;
    this.sleepAfterMs = sleepMinutes * 60_000;
    this.memory = memory;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.check(), CHECK_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  setSleepMinutes(minutes: number): void {
    this.sleepAfterMs = minutes * 60_000;
  }

  /** Try to sleep the given tabs, skipping any with unsaved form input. */
  async sleepTabs(ids: number[]): Promise<number> {
    const byId = new Map(this.allTabs().map((t) => [t.id, t]));
    let slept = 0;
    for (const id of ids) {
      const tab = byId.get(id);
      if (!tab || tab.isDestroyed) continue;
      if (await tab.hasUnsavedInput()) continue;
      // Re-check: the tab may have become active or audible while we waited.
      const c = candidateOf(tab);
      if (sleepBlocker(c) !== null) continue;
      if (await tab.sleep()) slept++;
    }
    return slept;
  }

  async check(now = Date.now()): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const tabs = this.allTabs();
      const candidates = tabs.map(candidateOf);
      let slept = await this.sleepTabs(tabsToSleep(candidates, now, this.sleepAfterMs));
      if (isLowMemory(this.memory())) {
        const fresh = this.allTabs().map(candidateOf);
        slept += await this.sleepTabs(lowMemoryVictims(fresh, LOW_MEMORY_BATCH, now));
      }
      return slept;
    } finally {
      this.running = false;
    }
  }
}

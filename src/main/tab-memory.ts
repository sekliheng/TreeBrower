// Memory shown on each tab. One timer for all windows, every 5 seconds, running only
// while the setting is on and some window can be seen. It reads app.getAppMetrics() in
// main, matches processes to tabs through their frames, and sends each window one
// message with the tabs whose label would change. Nothing runs inside web pages, sleeping
// tabs are not touched, and the numbers go only to TreeBrower's own UI.
import { app } from 'electron';
import {
  memoryChanged, readingsOf, shouldMeasure, tabMemory, totalKB, type TabMemory, type TabProcesses,
} from '../shared/tab-memory.ts';
import { formatMemoryKB } from '../shared/format.ts';
import type { BrowserWindowCtl } from './window.ts';
import type { Tab } from './tab.ts';

export const TAB_MEMORY_INTERVAL_MS = 5000;

export interface TabMemoryUpdate {
  show: boolean;
  /** Changed tabs only (all tabs after a reset). */
  tabs: TabMemory[];
}

export interface TabMemoryHost {
  enabled(): boolean;
  windows(): BrowserWindowCtl[];
  send(win: BrowserWindowCtl, update: TabMemoryUpdate): void;
  /** The app total's label changed (for the Settings page). */
  totalChanged(kb: number): void;
}

/** The distinct processes of a tab's main frame and subframes; none for a sleeping tab. */
export function processesOf(tab: Tab): number[] {
  const wc = tab.wc;
  if (!wc || wc.isCrashed()) return [];
  try {
    const pids = new Set<number>();
    for (const f of wc.mainFrame.framesInSubtree) {
      const pid = f.osProcessId;
      if (pid > 0) pids.add(pid);
    }
    if (pids.size === 0) {
      const pid = wc.getOSProcessId();
      if (pid > 0) pids.add(pid);
    }
    return [...pids];
  } catch {
    // The page is navigating or closing; it is measured next time.
    return [];
  }
}

export class TabMemoryMonitor {
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly sent = new Map<number, Map<number, TabMemory>>();
  private lastTotal = '';
  private totalKBValue = 0;
  private readonly host: TabMemoryHost;
  /** For tests: how many times the processes were measured. */
  ticks = 0;

  constructor(host: TabMemoryHost) {
    this.host = host;
  }

  get running(): boolean {
    return this.timer !== null;
  }

  /** Starts or stops the timer; call when the setting or a window's visibility changes. */
  refresh(): void {
    const wins = this.host.windows().filter((w) => !w.isClosed);
    const run = shouldMeasure(this.host.enabled(), wins.map((w) => ({ visible: w.win.isVisible(), minimized: w.win.isMinimized() })));
    if (run && !this.timer) {
      this.timer = setInterval(() => this.tick(), TAB_MEMORY_INTERVAL_MS);
      this.timer.unref?.();
      setImmediate(() => this.tick());
    } else if (!run && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** The setting changed: windows show or hide their labels at once. */
  settingChanged(): void {
    const show = this.host.enabled();
    for (const w of this.host.windows()) {
      this.sent.delete(w.id);
      if (!show && !w.isClosed) this.host.send(w, { show: false, tabs: [] });
    }
    this.refresh();
  }

  windowClosed(win: BrowserWindowCtl): void {
    this.sent.delete(win.id);
    this.refresh();
  }

  /** TreeBrower's total memory now, every process counted once (for Settings). */
  measureTotal(): number {
    this.totalKBValue = totalKB(readingsOf(app.getAppMetrics(), process.platform));
    return this.totalKBValue;
  }

  tick(): void {
    if (!this.host.enabled()) return;
    this.ticks++;
    const readings = readingsOf(app.getAppMetrics(), process.platform);
    const windows = this.host.windows().filter((w) => !w.isClosed);
    const tabs: { win: BrowserWindowCtl; tab: Tab }[] = [];
    const procs: TabProcesses[] = [];
    for (const win of windows) {
      for (const tab of win.tabs) {
        tabs.push({ win, tab });
        procs.push({ id: tab.id, pids: processesOf(tab) });
      }
    }
    const mem = tabMemory(procs, readings);
    const byWin = new Map<BrowserWindowCtl, TabMemory[]>();
    mem.forEach((m, i) => {
      const win = tabs[i]!.win;
      const list = byWin.get(win);
      if (list) list.push(m);
      else byWin.set(win, [m]);
    });
    for (const win of windows) {
      const now = byWin.get(win) ?? [];
      let prev = this.sent.get(win.id);
      const first = !prev;
      if (!prev) {
        prev = new Map();
        this.sent.set(win.id, prev);
      }
      const changed = now.filter((m) => first || memoryChanged(prev.get(m.id), m));
      const live = new Set(now.map((m) => m.id));
      for (const id of [...prev.keys()]) if (!live.has(id)) prev.delete(id);
      for (const m of changed) prev.set(m.id, m);
      if (changed.length > 0) this.host.send(win, { show: true, tabs: changed });
    }
    this.totalKBValue = totalKB(readings);
    const label = formatMemoryKB(this.totalKBValue);
    if (label !== this.lastTotal) {
      this.lastTotal = label;
      this.host.totalChanged(this.totalKBValue);
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

// Memory per tab, from Electron's process metrics. Pure functions, for unit tests.
//
// A tab is its main frame plus every subframe; embedded sites can run in processes of
// their own, so a tab's memory is the sum of the distinct processes its frames use.
// Several tabs of one site can share a process: its memory cannot be split between them,
// so each such tab shows the whole process and says how many other tabs share it. The
// app total counts every process once and is never a sum of the tab numbers.
import { formatMemoryKB } from './format.ts';

export interface TabProcesses {
  id: number;
  /** osProcessId of the main frame and every subframe (repeats allowed). */
  pids: readonly number[];
}

export interface TabMemory {
  id: number;
  /** Kilobytes, or null for a tab with no running process (asleep, not loaded yet). */
  kb: number | null;
  /** How many other tabs share at least one of this tab's processes. */
  shared: number;
}

export interface ProcessMetricLike {
  pid: number;
  memory: { workingSetSize: number; privateBytes?: number };
}

/**
 * One process's memory in KB: private bytes on Windows (what Task Manager shows by
 * default), working set elsewhere (closest to Activity Monitor's figure on macOS).
 */
export function processKB(m: ProcessMetricLike, platform: string): number {
  if (platform === 'win32' && typeof m.memory.privateBytes === 'number') return m.memory.privateBytes;
  return m.memory.workingSetSize;
}

export function readingsOf(metrics: readonly ProcessMetricLike[], platform: string): Map<number, number> {
  const out = new Map<number, number>();
  for (const m of metrics) out.set(m.pid, processKB(m, platform));
  return out;
}

/** Every TreeBrower process, each counted once. */
export function totalKB(readings: ReadonlyMap<number, number>): number {
  let sum = 0;
  for (const kb of readings.values()) sum += kb;
  return sum;
}

export function tabMemory(tabs: readonly TabProcesses[], readings: ReadonlyMap<number, number>): TabMemory[] {
  const sets = tabs.map((t) => new Set(t.pids.filter((p) => p > 0 && readings.has(p))));
  // Which tabs use each process.
  const users = new Map<number, number[]>();
  sets.forEach((set, i) => {
    for (const pid of set) {
      const list = users.get(pid);
      if (list) list.push(i);
      else users.set(pid, [i]);
    }
  });
  return tabs.map((t, i) => {
    const set = sets[i]!;
    if (set.size === 0) return { id: t.id, kb: null, shared: 0 };
    let kb = 0;
    const others = new Set<number>();
    for (const pid of set) {
      kb += readings.get(pid)!;
      for (const j of users.get(pid)!) if (j !== i) others.add(j);
    }
    return { id: t.id, kb, shared: others.size };
  });
}

/** Worth sending to the UI: the label would read differently, or the sharing changed. */
export function memoryChanged(prev: TabMemory | undefined, next: TabMemory): boolean {
  if (!prev) return true;
  if (prev.shared !== next.shared) return true;
  if ((prev.kb === null) !== (next.kb === null)) return true;
  if (prev.kb === null || next.kb === null) return false;
  return formatMemoryKB(prev.kb) !== formatMemoryKB(next.kb);
}

/** The shared timer runs only while the setting is on and some window can be seen. */
export function shouldMeasure(enabled: boolean, windows: readonly { visible: boolean; minimized: boolean }[]): boolean {
  return enabled && windows.some((w) => w.visible && !w.minimized);
}

/** Tooltip text for a tab. */
export function tabTooltip(title: string, asleep: boolean, mem: TabMemory | undefined): string {
  if (asleep) return `${title}\nSleeping to save memory`;
  if (!mem || mem.kb === null) return title;
  const shared = mem.shared > 0 ? ` (shared with ${mem.shared} other ${mem.shared === 1 ? 'tab' : 'tabs'})` : '';
  return `${title}\nMemory: ${formatMemoryKB(mem.kb)}${shared}`;
}

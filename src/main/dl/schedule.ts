// The download schedule: the queue runs between a start and a stop time each day (local
// time). No Electron imports, so unit tests can load it.

function minutesOf(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/** True while the queue may run. A window that passes midnight (22:00–06:00) works too. */
export function scheduleOpen(now: Date, start: string, stop: string): boolean {
  const s = minutesOf(start);
  const e = minutesOf(stop);
  const t = now.getHours() * 60 + now.getMinutes();
  if (s === e) return true;
  return s < e ? t >= s && t < e : t >= s || t < e;
}

/** Milliseconds until the next start or stop time. */
export function msToNextBoundary(now: Date, start: string, stop: string): number {
  const next = (hhmm: string) => {
    const d = new Date(now);
    const m = minutesOf(hhmm);
    d.setHours(Math.floor(m / 60), m % 60, 0, 0);
    if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
    return d.getTime() - now.getTime();
  };
  return Math.max(1000, Math.min(next(start), next(stop)));
}

// Number formatting shared by the browser UI and internal pages. Pure, for unit tests.

/** 512 B, 1.5 KB, 34 MB, 2.1 GB (1024-based, as file managers show sizes). */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) n = 0;
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

/** Download speed, such as 4.2 MB/s. */
export function formatSpeed(bytesPerSecond: number): string {
  return `${formatBytes(bytesPerSecond)}/s`;
}

/** Time left for a download at the current speed: "12 s left", "3 min left", "1 h 5 min left". */
export function formatTimeLeft(remainingBytes: number, bytesPerSecond: number): string | null {
  if (!(bytesPerSecond > 0) || !(remainingBytes > 0)) return null;
  const s = Math.ceil(remainingBytes / bytesPerSecond);
  if (s < 60) return `${s} s left`;
  const min = Math.round(s / 60);
  if (min < 60) return `${min} min left`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} h ${m} min left` : `${h} h left`;
}

/**
 * Memory on a tab: whole megabytes below 1 GB (145 MB), then gigabytes with one decimal
 * (1.2 GB). Input in kilobytes, as Electron's process metrics report it.
 */
export function formatMemoryKB(kb: number): string {
  if (!Number.isFinite(kb) || kb <= 0) return '0 MB';
  const mb = kb / 1024;
  if (mb < 1) return '1 MB';
  if (mb < 1000) return `${Math.round(mb)} MB`;
  return `${(mb / 1024).toFixed(1)} GB`;
}

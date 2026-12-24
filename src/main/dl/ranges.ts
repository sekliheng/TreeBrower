// HTTP range rules and part planning for the multi-part downloader. No Electron imports,
// so unit tests can load it.
import { siteOfUrl } from '../../shared/site.ts';

/** A byte range of the file; `end` is inclusive, `pos` is the next byte to write. */
export interface Part {
  start: number;
  end: number;
  pos: number;
}

/** What identifies one version of the file on the server. */
export interface Validator {
  /** A strong ETag (never a weak `W/` one), or ''. */
  etag: string;
  lastModified: string;
}

/** Files at least this big are downloaded in parts. */
export const MIN_MULTIPART_BYTES = 10 * 1024 * 1024;
export const START_PARTS = 4;
/** At most this many connections to one server, across all downloads. */
export const MAX_PARTS_PER_SERVER = 6;
/** A part is split only if at least this much of it is left. */
export const MIN_SPLIT_BYTES = 2 * 1024 * 1024;

export function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string {
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== want || v === undefined) continue;
    return Array.isArray(v) ? (v[0] ?? '') : v;
  }
  return '';
}

/** `bytes 100-199/1000` → { start: 100, end: 199, total: 1000 }; null if malformed or the size is unknown. */
export function parseContentRange(value: string): { start: number; end: number; total: number } | null {
  const m = /^\s*bytes\s+(\d+)-(\d+)\/(\d+)\s*$/i.exec(value);
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  const total = Number(m[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total)) return null;
  if (start > end || end >= total) return null;
  return { start, end, total };
}

export function isStrongEtag(etag: string): boolean {
  return /^"[^"]*"$/.test(etag.trim()) && etag.trim().length > 2;
}

export function validatorFrom(etag: string, lastModified: string): Validator {
  return {
    etag: isStrongEtag(etag) ? etag.trim() : '',
    lastModified: lastModified && !Number.isNaN(Date.parse(lastModified)) ? lastModified.trim() : '',
  };
}

export function hasValidator(v: Validator): boolean {
  return v.etag !== '' || v.lastModified !== '';
}

/** The If-Range value: a strong ETag if there is one, otherwise the Last-Modified date. */
export function ifRangeOf(v: Validator): string {
  return v.etag || v.lastModified;
}

export type PartCheck = 'ok' | 'changed' | 'no-ranges' | 'bad-range' | 'expired' | 'busy' | 'error';

/**
 * Whether a response to `Range: bytes=start-end` (sent with If-Range) may be written into
 * the file: a 206 for exactly that range of a file of the same size and version.
 */
export function checkPartResponse(
  status: number,
  headers: Record<string, string | string[] | undefined>,
  want: { start: number; end: number; total: number; validator: Validator },
): PartCheck {
  if (status === 429 || status === 503) return 'busy';
  if (status === 401 || status === 403 || status === 404 || status === 410) return 'expired';
  if (status === 200) {
    // If-Range did not match (the file changed), or the server ignores ranges.
    const etag = headerValue(headers, 'etag');
    const lm = headerValue(headers, 'last-modified');
    if (versionDiffers(want.validator, etag, lm)) return 'changed';
    return 'no-ranges';
  }
  if (status !== 206) return 'error';
  const cr = parseContentRange(headerValue(headers, 'content-range'));
  if (!cr || cr.start !== want.start || cr.end !== want.end || cr.total !== want.total) return 'bad-range';
  const len = headerValue(headers, 'content-length');
  if (len && Number(len) !== want.end - want.start + 1) return 'bad-range';
  if (versionDiffers(want.validator, headerValue(headers, 'etag'), headerValue(headers, 'last-modified'))) return 'changed';
  return 'ok';
}

/** True if the response names a different version than the one being downloaded. */
function versionDiffers(v: Validator, etag: string, lastModified: string): boolean {
  if (v.etag && etag && etag.trim() !== v.etag) return true;
  if (!v.etag && v.lastModified && lastModified && lastModified.trim() !== v.lastModified) return true;
  return false;
}

/** Splits [from, total) into `n` parts of nearly equal size. */
export function planParts(from: number, total: number, n: number): Part[] {
  const size = total - from;
  if (size <= 0) return [];
  const count = Math.max(1, Math.min(n, Math.floor(size / MIN_SPLIT_BYTES) || 1));
  const step = Math.ceil(size / count);
  const parts: Part[] = [];
  for (let s = from; s < total; s += step) parts.push({ start: s, end: Math.min(total, s + step) - 1, pos: s });
  return parts;
}

export function remaining(p: Part): number {
  return Math.max(0, p.end + 1 - p.pos);
}

/**
 * Takes the second half of what is left of the part with the most left, as a new part.
 * The old part's end moves down; its running request stops when it reaches it.
 * Returns null when no part has enough left to be worth splitting.
 */
export function splitLargest(parts: Part[], minBytes = MIN_SPLIT_BYTES): Part | null {
  let best: Part | null = null;
  for (const p of parts) if (remaining(p) >= 2 * minBytes && (!best || remaining(p) > remaining(best))) best = p;
  if (!best) return null;
  const mid = best.pos + Math.floor(remaining(best) / 2);
  const part: Part = { start: mid, end: best.end, pos: mid };
  best.end = mid - 1;
  return part;
}

export function bytesDone(parts: readonly Part[], total: number): number {
  let left = 0;
  for (const p of parts) left += remaining(p);
  return Math.max(0, total - left);
}

/**
 * The parts must cover [0, total) exactly once, each with pos inside its range; anything
 * else (a corrupt or edited record) means the download starts over.
 */
export function partsValid(parts: readonly Part[], total: number, covered = 0): boolean {
  const sorted = [...parts].sort((a, b) => a.start - b.start);
  let next = covered;
  for (const p of sorted) {
    if (p.start !== next || p.end < p.start || p.pos < p.start || p.pos > p.end + 1) return false;
    next = p.end + 1;
  }
  return next === total || (sorted.length === 0 && covered === total);
}

// ------------------------------------------------------------------ referrer and cookies

/** Same site (scheme and registrable domain), for whether cookies may go with a request. */
export function sameSite(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    if (ua.protocol !== ub.protocol) return false;
    const sa = siteOfUrl(a);
    return sa !== null && sa === siteOfUrl(b);
  } catch {
    return false;
  }
}

/** The Referer to send, following the default policy (strict-origin-when-cross-origin). */
export function referrerFor(pageUrl: string, target: string): string {
  try {
    const p = new URL(pageUrl);
    const t = new URL(target);
    if (p.protocol !== 'http:' && p.protocol !== 'https:') return '';
    if (p.protocol === 'https:' && t.protocol === 'http:') return '';
    if (p.origin === t.origin) {
      p.hash = '';
      return p.href;
    }
    return `${p.origin}/`;
  } catch {
    return '';
  }
}

// ------------------------------------------------------------------ categories

export type Category = 'video' | 'music' | 'documents' | 'programs' | 'compressed' | 'other';

const EXT: Record<Exclude<Category, 'other'>, readonly string[]> = {
  video: ['mp4', 'm4v', 'mkv', 'webm', 'mov', 'avi', 'wmv', 'flv', 'mpg', 'mpeg', 'ts', '3gp', 'ogv'],
  music: ['mp3', 'm4a', 'aac', 'flac', 'wav', 'ogg', 'oga', 'opus', 'wma', 'aiff', 'alac'],
  documents: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'rtf', 'txt', 'csv', 'epub', 'md', 'pages', 'numbers', 'key'],
  programs: ['exe', 'msi', 'msix', 'appx', 'dmg', 'pkg', 'app', 'deb', 'rpm', 'apk', 'appimage', 'bat', 'cmd', 'ps1', 'sh', 'command', 'jar', 'scr', 'vbs', 'com'],
  compressed: ['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst', 'iso', 'cab'],
};

export function extensionOf(filename: string): string {
  const i = filename.lastIndexOf('.');
  return i > 0 ? filename.slice(i + 1).toLowerCase() : '';
}

export function categoryOf(filename: string, mime = ''): Category {
  const ext = extensionOf(filename);
  for (const [cat, list] of Object.entries(EXT) as [Exclude<Category, 'other'>, readonly string[]][]) {
    if (list.includes(ext)) return cat;
  }
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'music';
  return 'other';
}

/** Files that run code when opened: TreeBrower asks before opening them. */
export function isProgram(filename: string): boolean {
  return EXT.programs.includes(extensionOf(filename)) || ['lnk', 'url', 'hta', 'wsf', 'reg', 'workflow', 'terminal'].includes(extensionOf(filename));
}

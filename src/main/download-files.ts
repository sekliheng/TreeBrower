// File names and disk checks for downloads. No Electron imports, so unit tests can load it.
import { existsSync, statfsSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import type { DownloadProblem } from '../shared/types.ts';

/** Suffix of a partial file kept across a restart. */
export const PARTIAL_SUFFIX = '.tbpartial';
/** Suffix of a multi-part download's file until it is complete. */
export const TEMP_SUFFIX = '.tbdownload';
/** Folder of a video download's segments until the video is joined. */
export const VIDEO_TEMP_SUFFIX = '.tbvideo';

/** Characters that are unsafe in file names on Windows or macOS. */
export function safeFilename(name: string): string {
  let n = basename(name.replace(/\\/g, '/')).replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_').replace(/^[. ]+|[. ]+$/g, '').trim();
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(n)) n = `_${n}`;
  if (!n) n = 'download';
  if (n.length > 200) {
    const ext = extname(n).slice(0, 20);
    n = n.slice(0, 200 - ext.length) + ext;
  }
  return n;
}

/** A path in `dir` that no file, kept partial file or running download uses yet. */
export function uniquePath(dir: string, filename: string, taken: ReadonlySet<string>, exists: (p: string) => boolean = existsSync): string {
  const ext = extname(filename);
  const stem = filename.slice(0, filename.length - ext.length);
  const used = (p: string) => exists(p) || exists(p + PARTIAL_SUFFIX) || exists(p + TEMP_SUFFIX) || exists(p + VIDEO_TEMP_SUFFIX) || taken.has(p);
  let candidate = join(dir, filename);
  for (let i = 1; used(candidate); i++) candidate = join(dir, `${stem} (${i})${ext}`);
  return candidate;
}

/** Why a download stopped: a missing folder, a full disk, or (otherwise) the network or server. */
export function diagnose(path: string, remaining: number, io: { exists(p: string): boolean; freeBytes(dir: string): number | null } = realIo): DownloadProblem {
  const dir = dirname(path);
  if (!io.exists(dir)) return 'no-folder';
  const free = io.freeBytes(dir);
  if (free !== null && free < Math.max(remaining, 1024 * 1024)) return 'no-space';
  return 'network';
}

const realIo = {
  exists: existsSync,
  freeBytes(dir: string): number | null {
    try {
      const s = statfsSync(dir);
      return Number(s.bavail) * Number(s.bsize);
    } catch {
      return null;
    }
  },
};

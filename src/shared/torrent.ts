// Torrents: magnet links, the safety rules for the files a torrent names, and the seeding
// rule. Pure functions, no Electron.

/** Largest .torrent file TreeBrower reads. */
export const MAX_TORRENT_FILE_BYTES = 10 * 1024 * 1024;
/** Most files one torrent may have. */
export const MAX_TORRENT_FILES = 10_000;
const MAX_MAGNET_LENGTH = 8192;
const MAX_PATH_LENGTH = 1024;

export interface Magnet {
  /** 40 lowercase hex characters. */
  infoHash: string;
  name: string;
  trackers: string[];
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32ToHex(s: string): string | null {
  let bits = '';
  for (const c of s.toUpperCase()) {
    const v = BASE32.indexOf(c);
    if (v < 0) return null;
    bits += v.toString(2).padStart(5, '0');
  }
  let hex = '';
  for (let i = 0; i + 4 <= bits.length; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  return hex.slice(0, 40);
}

/** A magnet link for a BitTorrent v1 info hash, or null. */
export function parseMagnet(input: string): Magnet | null {
  const s = input.trim();
  if (s.length > MAX_MAGNET_LENGTH || !/^magnet:\?/i.test(s)) return null;
  const params = new URLSearchParams(s.slice(s.indexOf('?') + 1));
  let infoHash: string | null = null;
  for (const xt of params.getAll('xt')) {
    const m = /^urn:btih:([0-9a-f]{40}|[a-z2-7]{32})$/i.exec(xt.trim());
    if (!m) continue;
    infoHash = m[1]!.length === 40 ? m[1]!.toLowerCase() : base32ToHex(m[1]!);
    if (infoHash) break;
  }
  if (!infoHash || !/^[0-9a-f]{40}$/.test(infoHash)) return null;
  const trackers = params.getAll('tr').filter((t) => /^(https?|udp):\/\//i.test(t) && t.length < 2048).slice(0, 50);
  return { infoHash, name: (params.get('dn') ?? '').slice(0, 512), trackers };
}

const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/**
 * Why a file named by a torrent may not be written, or null if it is safe: every part must
 * be a plain name inside the download folder on every system TreeBrower runs on.
 */
export function unsafeTorrentPath(components: readonly string[]): string | null {
  if (components.length === 0) return 'a file has no name';
  let length = 0;
  for (const c of components) {
    length += c.length + 1;
    if (c === '' || c === '.' || c === '..') return 'a file name points outside the download folder';
    if (/[/\\]/.test(c)) return 'a file name contains a folder separator';
    if (/[\u0000-\u001f\u007f<>:"|?*]/.test(c)) return 'a file name has characters that are not allowed in file names';
    if (/[. ]$/.test(c)) return 'a file name ends with a dot or a space';
    if (RESERVED.test(c)) return `"${c}" is a name Windows reserves for devices`;
  }
  if (length > MAX_PATH_LENGTH) return 'a file path is too long';
  return null;
}

export interface TorrentFileInfo {
  components: string[];
  length: number;
  symlink: boolean;
}

/** Checks a torrent's file list before anything is written. */
export function checkTorrentFiles(files: readonly TorrentFileInfo[]): string | null {
  if (files.length === 0) return 'the torrent has no files';
  if (files.length > MAX_TORRENT_FILES) return `the torrent has more than ${MAX_TORRENT_FILES.toLocaleString('en-US')} files`;
  const seen = new Set<string>();
  for (const f of files) {
    if (f.symlink) return 'the torrent contains a link to another place on the disk';
    if (!Number.isSafeInteger(f.length) || f.length < 0) return 'a file has an impossible size';
    const why = unsafeTorrentPath(f.components);
    if (why) return why;
    // Two names that differ only in case are the same file on Windows and macOS.
    const key = f.components.join('/').normalize('NFC').toLowerCase();
    if (seen.has(key)) return 'two files have the same name';
    seen.add(key);
  }
  return null;
}

export type SeedMode = 'ratio' | 'finished' | 'forever';

/** Whether a finished torrent has seeded enough under the rule. `ratio` is in hundredths. */
export function seedingDone(mode: SeedMode, ratioHundredths: number, uploaded: number, size: number): boolean {
  if (mode === 'finished') return true;
  if (mode === 'forever') return false;
  if (size <= 0) return true;
  return uploaded * 100 >= ratioHundredths * size;
}

// ------------------------------------------------------------------ .torrent files

export type BValue = number | Uint8Array | BValue[] | Map<string, BValue>;

interface Decoded {
  value: BValue;
  /** Byte range of the top dictionary's "info" value, if there is one. */
  info: [number, number] | null;
}

function decode(buf: Uint8Array): Decoded {
  let pos = 0;
  let info: [number, number] | null = null;
  const text = new TextDecoder('utf-8', { fatal: false });
  const fail = (why: string): never => {
    throw new Error(`not a torrent file (${why})`);
  };
  const readInt = (end: number): number => {
    const s = text.decode(buf.subarray(pos, end));
    if (!/^(0|-?[1-9][0-9]*)$/.test(s)) fail('bad number');
    const n = Number(s);
    if (!Number.isSafeInteger(n)) fail('number too large');
    return n;
  };
  const value = (depth: number): BValue => {
    if (depth > 64) fail('too deeply nested');
    const c = buf[pos];
    if (c === undefined) return fail('ends early');
    if (c === 0x69 /* i */) {
      const end = buf.indexOf(0x65, pos + 1);
      if (end < 0) fail('ends early');
      pos++;
      const n = readInt(end);
      pos = end + 1;
      return n;
    }
    if (c === 0x6c /* l */) {
      pos++;
      const list: BValue[] = [];
      while (buf[pos] !== 0x65) {
        if (pos >= buf.length) fail('ends early');
        list.push(value(depth + 1));
      }
      pos++;
      return list;
    }
    if (c === 0x64 /* d */) {
      pos++;
      const dict = new Map<string, BValue>();
      while (buf[pos] !== 0x65) {
        if (pos >= buf.length) fail('ends early');
        const k = value(depth + 1);
        if (!(k instanceof Uint8Array)) return fail('dictionary key is not a string');
        const name = text.decode(k);
        const start = pos;
        dict.set(name, value(depth + 1));
        if (depth === 0 && name === 'info') info = [start, pos];
      }
      pos++;
      return dict;
    }
    if (c >= 0x30 && c <= 0x39) {
      const colon = buf.indexOf(0x3a, pos);
      if (colon < 0 || colon - pos > 10) fail('bad string length');
      const len = readInt(colon);
      const start = colon + 1;
      if (start + len > buf.length) fail('ends early');
      pos = start + len;
      return buf.subarray(start, start + len);
    }
    return fail('unexpected byte');
  };
  const v = value(0);
  if (pos !== buf.length) fail('extra data at the end');
  return { value: v, info };
}

/** Decodes bencode. Throws on anything malformed, too deep or with bytes left over. */
export function bdecode(buf: Uint8Array): BValue {
  return decode(buf).value;
}

/**
 * The byte range of the "info" dictionary in a .torrent file (its SHA-1 is the info hash),
 * its name, and whether the torrent is marked private. Throws if the file is not a torrent.
 */
export function torrentFileInfo(buf: Uint8Array): { infoStart: number; infoEnd: number; privateTorrent: boolean; name: string } {
  if (buf.length > MAX_TORRENT_FILE_BYTES) throw new Error('the torrent file is larger than 10 MB');
  const d = decode(buf);
  const info = d.value instanceof Map ? d.value.get('info') : undefined;
  if (!(info instanceof Map) || !d.info) throw new Error('not a torrent file');
  const name = info.get('name');
  return {
    infoStart: d.info[0],
    infoEnd: d.info[1],
    privateTorrent: info.get('private') === 1,
    name: name instanceof Uint8Array ? new TextDecoder().decode(name) : '',
  };
}

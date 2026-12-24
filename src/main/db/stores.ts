// History, bookmarks, favicons, site settings, app settings and downloads, on top of Database.
import type { Database } from './database.ts';
import type {
  Bookmark, ClearRange, DownloadEngine, DownloadNotice, DownloadProblem, DownloadRow, HistoryRow, PermissionKind, ShaState, SitePermission,
  TorrentProblem, TorrentState,
} from '../../shared/types.ts';
import { categoryOf } from '../dl/ranges.ts';

const MAX_TITLE = 1024;

function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).host || null;
  } catch {
    return null;
  }
}

export function rangeStart(range: ClearRange, now = Date.now()): number {
  switch (range) {
    case 'hour': return now - 3_600_000;
    case 'day': return now - 86_400_000;
    case 'week': return now - 7 * 86_400_000;
    case 'month': return now - 28 * 86_400_000;
    case 'all': return 0;
  }
}

/** Only real web pages go into history. */
export function isHistoryUrl(url: string): boolean {
  return /^https?:\/\//i.test(url) && url.length <= 8192;
}

export class HistoryStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  addVisit(url: string, title: string, time = Date.now()): void {
    if (!isHistoryUrl(url)) return;
    const t = title.slice(0, MAX_TITLE);
    this.db.enqueue(
      `INSERT INTO urls (url, title, visit_count, last_visit) VALUES (?, ?, 1, ?)
       ON CONFLICT(url) DO UPDATE SET visit_count = visit_count + 1, last_visit = excluded.last_visit,
         title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE urls.title END`,
      url, t, time,
    );
    this.db.enqueue('INSERT INTO visits (url_id, visit_time) SELECT id, ? FROM urls WHERE url = ?', time, url);
  }

  updateTitle(url: string, title: string): void {
    if (!isHistoryUrl(url) || !title) return;
    this.db.enqueue('UPDATE urls SET title = ? WHERE url = ?', title.slice(0, MAX_TITLE), url);
  }

  /** Visits newest first, older than `before`, optionally filtered by text. */
  query(opts: { text?: string; before?: number; limit?: number }): HistoryRow[] {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
    const before = opts.before ?? Number.MAX_SAFE_INTEGER;
    if (opts.text) {
      const p = likePattern(opts.text);
      return this.db.all<HistoryRow>(
        `SELECT v.id AS id, u.url AS url, u.title AS title, v.visit_time AS visitTime
         FROM visits v JOIN urls u ON u.id = v.url_id
         WHERE v.visit_time < ? AND (u.url LIKE ? ESCAPE '\\' OR u.title LIKE ? ESCAPE '\\')
         ORDER BY v.visit_time DESC LIMIT ?`,
        before, p, p, limit,
      );
    }
    return this.db.all<HistoryRow>(
      `SELECT v.id AS id, u.url AS url, u.title AS title, v.visit_time AS visitTime
       FROM visits v JOIN urls u ON u.id = v.url_id
       WHERE v.visit_time < ? ORDER BY v.visit_time DESC LIMIT ?`,
      before, limit,
    );
  }

  /** Address-bar suggestions from visited pages. */
  suggest(text: string, limit = 6): { url: string; title: string }[] {
    const t = text.trim().toLowerCase();
    if (!t) return [];
    const p = likePattern(t);
    const prefix = `${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    return this.db.all(
      `SELECT url, title FROM urls
       WHERE url LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\'
       ORDER BY (CASE WHEN url LIKE 'https://' || ? ESCAPE '\\' OR url LIKE 'http://' || ? ESCAPE '\\'
                  OR url LIKE 'https://www.' || ? ESCAPE '\\' THEN 0 ELSE 1 END),
                visit_count DESC, last_visit DESC
       LIMIT ?`,
      p, p, prefix, prefix, prefix, limit,
    );
  }

  deleteVisit(id: number): boolean {
    return this.db.transaction(() => {
      const row = this.db.stmt('SELECT url_id FROM visits WHERE id = ?').get(id) as { url_id: number } | undefined;
      if (!row) return false;
      this.db.stmt('DELETE FROM visits WHERE id = ?').run(id);
      this.refreshUrl(row.url_id);
      return true;
    });
  }

  /** Remove every visit to a URL (used when clearing a single page completely). */
  deleteUrl(url: string): void {
    this.db.run('DELETE FROM urls WHERE url = ?', url);
  }

  clearRange(range: ClearRange, now = Date.now()): void {
    const since = rangeStart(range, now);
    this.db.transaction(() => {
      if (since === 0) {
        this.db.stmt('DELETE FROM visits').run();
        this.db.stmt('DELETE FROM urls').run();
        return;
      }
      this.db.stmt('DELETE FROM visits WHERE visit_time >= ?').run(since);
      this.db.stmt('DELETE FROM urls WHERE NOT EXISTS (SELECT 1 FROM visits WHERE url_id = urls.id)').run();
      this.db.stmt(
        `UPDATE urls SET
           visit_count = (SELECT COUNT(*) FROM visits WHERE url_id = urls.id),
           last_visit = (SELECT MAX(visit_time) FROM visits WHERE url_id = urls.id)
         WHERE last_visit >= ?`,
      ).run(since);
    });
  }

  count(): number {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM visits')!.n;
  }

  private refreshUrl(urlId: number): void {
    const left = this.db.stmt('SELECT COUNT(*) AS n, MAX(visit_time) AS last FROM visits WHERE url_id = ?')
      .get(urlId) as { n: number; last: number | null };
    if (left.n === 0) this.db.stmt('DELETE FROM urls WHERE id = ?').run(urlId);
    else this.db.stmt('UPDATE urls SET visit_count = ?, last_visit = ? WHERE id = ?').run(left.n, left.last ?? 0, urlId);
  }
}

export class FaviconStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  set(pageUrl: string, data: string): void {
    const host = hostOf(pageUrl);
    if (!host || !data.startsWith('data:image/') || data.length > 64 * 1024) return;
    this.db.enqueue(
      'INSERT INTO favicons (host, data, updated) VALUES (?, ?, ?) ON CONFLICT(host) DO UPDATE SET data = excluded.data, updated = excluded.updated',
      host, data, Date.now(),
    );
  }

  get(pageUrl: string): string | null {
    const host = hostOf(pageUrl);
    if (!host) return null;
    return this.db.get<{ data: string }>('SELECT data FROM favicons WHERE host = ?', host)?.data ?? null;
  }

  clear(): void {
    this.db.run('DELETE FROM favicons');
  }
}

export class BookmarkStore {
  private cache: Bookmark[] | null = null;

  private readonly db: Database;
  private readonly favicons: FaviconStore;
  constructor(db: Database, favicons: FaviconStore) {
    this.db = db;
    this.favicons = favicons;
  }

  list(): Bookmark[] {
    if (!this.cache) {
      this.cache = this.db
        .all<Omit<Bookmark, 'favicon'>>('SELECT id, url, title, created, position FROM bookmarks ORDER BY position, id')
        .map((b) => ({ ...b, favicon: this.favicons.get(b.url) }));
    }
    return this.cache;
  }

  findByUrl(url: string): Bookmark | null {
    return this.list().find((b) => b.url === url) ?? null;
  }

  add(url: string, title: string): Bookmark {
    const existing = this.findByUrl(url);
    if (existing) return existing;
    const pos = (this.db.get<{ p: number | null }>('SELECT MAX(position) AS p FROM bookmarks')?.p ?? -1) + 1;
    const r = this.db.run(
      'INSERT INTO bookmarks (url, title, created, position) VALUES (?, ?, ?, ?)',
      url, title.slice(0, MAX_TITLE), Date.now(), pos,
    );
    this.cache = null;
    return this.list().find((b) => b.id === r.lastInsertRowid)!;
  }

  update(id: number, fields: { title?: string; url?: string }): boolean {
    const cur = this.list().find((b) => b.id === id);
    if (!cur) return false;
    this.db.run(
      'UPDATE bookmarks SET title = ?, url = ? WHERE id = ?',
      (fields.title ?? cur.title).slice(0, MAX_TITLE), fields.url ?? cur.url, id,
    );
    this.cache = null;
    return true;
  }

  remove(id: number): boolean {
    const r = this.db.run('DELETE FROM bookmarks WHERE id = ?', id);
    this.cache = null;
    return r.changes > 0;
  }

  move(id: number, toIndex: number): void {
    const items = this.list().slice();
    const from = items.findIndex((b) => b.id === id);
    if (from < 0) return;
    const [b] = items.splice(from, 1);
    items.splice(Math.max(0, Math.min(toIndex, items.length)), 0, b!);
    this.db.transaction(() => {
      items.forEach((it, i) => this.db.stmt('UPDATE bookmarks SET position = ? WHERE id = ?').run(i, it.id));
    });
    this.cache = null;
  }

  suggest(text: string, limit = 3): Bookmark[] {
    const t = text.trim().toLowerCase();
    if (!t) return [];
    return this.list()
      .filter((b) => b.url.toLowerCase().includes(t) || b.title.toLowerCase().includes(t))
      .slice(0, limit);
  }

  /** Favicons may arrive after the bookmark was listed. */
  invalidate(): void {
    this.cache = null;
  }
}

/** Per-site values: permission decisions and zoom levels. */
export class SiteSettingsStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  get(origin: string, key: string): string | null {
    return this.db.get<{ value: string }>('SELECT value FROM site_settings WHERE origin = ? AND key = ?', origin, key)?.value ?? null;
  }

  set(origin: string, key: string, value: string): void {
    this.db.enqueue(
      'INSERT INTO site_settings (origin, key, value, updated) VALUES (?, ?, ?, ?) ON CONFLICT(origin, key) DO UPDATE SET value = excluded.value, updated = excluded.updated',
      origin, key, value, Date.now(),
    );
  }

  delete(origin: string, key: string): void {
    this.db.run('DELETE FROM site_settings WHERE origin = ? AND key = ?', origin, key);
  }

  deleteKeyPrefix(prefix: string): void {
    this.db.run("DELETE FROM site_settings WHERE key LIKE ? ESCAPE '\\'", `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  }

  /** Sites where the ad blocker is turned off (registrable domains). */
  adblockAllowed(): string[] {
    return this.db
      .all<{ origin: string }>("SELECT origin FROM site_settings WHERE key = 'adblock:allow' ORDER BY origin")
      .map((r) => r.origin);
  }

  /** Sites where the person chose to hide the video download button. */
  videoHidden(): string[] {
    return this.db
      .all<{ origin: string }>("SELECT origin FROM site_settings WHERE key = 'video:hide' ORDER BY origin")
      .map((r) => r.origin);
  }

  setVideoHidden(site: string, hidden: boolean): void {
    if (hidden) {
      this.db.run(
        "INSERT INTO site_settings (origin, key, value, updated) VALUES (?, 'video:hide', '1', ?) ON CONFLICT(origin, key) DO UPDATE SET updated = excluded.updated",
        site, Date.now(),
      );
    } else {
      this.db.run("DELETE FROM site_settings WHERE origin = ? AND key = 'video:hide'", site);
    }
  }

  setAdblockAllowed(site: string, allowed: boolean): void {
    if (allowed) {
      this.db.run(
        "INSERT INTO site_settings (origin, key, value, updated) VALUES (?, 'adblock:allow', '1', ?) ON CONFLICT(origin, key) DO UPDATE SET updated = excluded.updated",
        site, Date.now(),
      );
    } else {
      this.db.run("DELETE FROM site_settings WHERE origin = ? AND key = 'adblock:allow'", site);
    }
  }

  permissions(): SitePermission[] {
    return this.db
      .all<{ origin: string; key: string; value: string }>(
        "SELECT origin, key, value FROM site_settings WHERE key LIKE 'perm:%' ORDER BY origin, key",
      )
      .map((r) => ({ origin: r.origin, permission: r.key.slice(5) as PermissionKind, allowed: r.value === 'allow' }));
  }
}

export class SettingsStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  getAll(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const r of this.db.all<{ key: string; value: string }>('SELECT key, value FROM settings')) {
      try {
        out[r.key] = JSON.parse(r.value);
      } catch {
        /* ignore corrupt value; default applies */
      }
    }
    return out;
  }

  set(key: string, value: unknown): void {
    this.db.run(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      key, JSON.stringify(value),
    );
  }
}

/** What Chromium needs to resume a download in a later run (`createInterruptedDownload`). */
export interface DownloadResumeInfo {
  etag: string;
  lastModified: string;
  mime: string;
  urlChain: string[];
}

/** What a multi-part download needs to continue in a later run. */
export interface DownloadJobInfo {
  sourceUrl: string;
  pageUrl: string;
  cookies: boolean;
  etag: string;
  lastModified: string;
  urlChain: string[];
  /** Engine-specific state (video downloads), as JSON. */
  job: string;
}

export interface StoredPart {
  start: number;
  end: number;
  pos: number;
}

const COLUMNS = `id, url, filename, path, state, received, total, start_time AS startTime, problem, notice,
  engine, kind, speed_limit AS speedLimit, sha256, expected_sha256 AS expectedSha256, sha_state AS shaState`;

type StoredDownload = Omit<DownloadRow, 'canResume' | 'speed' | 'problem' | 'notice' | 'engine' | 'kind' | 'category' | 'connections' | 'waiting' | 'shaState'> & {
  problem: string; notice: string; engine: string; kind: string; shaState: string;
};

const PROBLEMS = new Set<string>(['no-space', 'no-folder', 'network', 'expired', 'server', 'protected', 'live', 'convert']);
const NOTICES = new Set<string>(['restarted', 'folder-fallback', 'changed']);
const ENGINES = new Set<string>(['chromium', 'parts', 'video']);
const SHA_STATES = new Set<string>(['none', 'ok', 'mismatch', 'error']);
const STATES = new Set<string>(['queued', 'progressing', 'paused', 'completed', 'cancelled', 'interrupted']);

export class DownloadStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  insert(row: Pick<DownloadRow, 'url' | 'filename' | 'path' | 'state' | 'received' | 'total' | 'startTime' | 'problem' | 'notice' | 'engine' | 'kind' | 'speedLimit'>): number {
    return this.db.run(
      'INSERT INTO downloads (url, filename, path, state, received, total, start_time, problem, notice, engine, kind, speed_limit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      row.url, row.filename, row.path, row.state, row.received, row.total, row.startTime, row.problem ?? '', row.notice ?? '', row.engine, row.kind, row.speedLimit,
    ).lastInsertRowid;
  }

  /** Progress is batched with other writes; the manager also limits how often it calls this. */
  update(row: Pick<DownloadRow, 'id' | 'state' | 'received' | 'total' | 'path' | 'filename' | 'problem' | 'notice' | 'engine' | 'speedLimit'>): void {
    this.db.enqueue(
      'UPDATE downloads SET state = ?, received = ?, total = ?, path = ?, filename = ?, problem = ?, notice = ?, engine = ?, speed_limit = ? WHERE id = ?',
      row.state, row.received, row.total, row.path, row.filename, row.problem ?? '', row.notice ?? '', row.engine, row.speedLimit, row.id,
    );
  }

  setSha(id: number, sha256: string, expected: string, state: string): void {
    this.db.enqueue('UPDATE downloads SET sha256 = ?, expected_sha256 = ?, sha_state = ? WHERE id = ?', sha256, expected, state, id);
  }

  setResumeInfo(id: number, info: DownloadResumeInfo): void {
    this.db.enqueue(
      'UPDATE downloads SET etag = ?, last_modified = ?, mime = ?, url_chain = ? WHERE id = ?',
      info.etag, info.lastModified, info.mime, JSON.stringify(info.urlChain), id,
    );
  }

  resumeInfo(id: number): DownloadResumeInfo | null {
    const r = this.db.get<{ etag: string; last_modified: string; mime: string; url_chain: string }>(
      'SELECT etag, last_modified, mime, url_chain FROM downloads WHERE id = ?', id,
    );
    if (!r) return null;
    return { etag: r.etag, lastModified: r.last_modified, mime: r.mime, urlChain: parseChain(r.url_chain) };
  }

  setJobInfo(id: number, info: DownloadJobInfo): void {
    this.db.enqueue(
      'UPDATE downloads SET source_url = ?, page_url = ?, cookies = ?, etag = ?, last_modified = ?, url_chain = ?, job = ? WHERE id = ?',
      info.sourceUrl, info.pageUrl, info.cookies ? 1 : 0, info.etag, info.lastModified, JSON.stringify(info.urlChain), info.job, id,
    );
  }

  jobInfo(id: number): DownloadJobInfo | null {
    const r = this.db.get<{ source_url: string; page_url: string; cookies: number; etag: string; last_modified: string; url_chain: string; job: string }>(
      'SELECT source_url, page_url, cookies, etag, last_modified, url_chain, job FROM downloads WHERE id = ?', id,
    );
    if (!r || !r.source_url) return null;
    return { sourceUrl: r.source_url, pageUrl: r.page_url, cookies: r.cookies === 1, etag: r.etag, lastModified: r.last_modified, urlChain: parseChain(r.url_chain), job: r.job };
  }

  /** Replaces the saved parts (batched with the progress write of the same moment). */
  setParts(id: number, parts: readonly StoredPart[]): void {
    this.db.enqueue('DELETE FROM download_parts WHERE download_id = ?', id);
    for (const p of parts) this.db.enqueue('INSERT INTO download_parts (download_id, start, end, pos) VALUES (?, ?, ?, ?)', id, p.start, p.end, p.pos);
  }

  parts(id: number): StoredPart[] {
    return this.db.all<StoredPart>('SELECT start, end, pos FROM download_parts WHERE download_id = ? ORDER BY start', id);
  }

  clearParts(id: number): void {
    this.db.enqueue('DELETE FROM download_parts WHERE download_id = ?', id);
  }

  get(id: number): DownloadRow | null {
    const r = this.db.get<StoredDownload>(`SELECT ${COLUMNS} FROM downloads WHERE id = ?`, id);
    return r ? toRow(r) : null;
  }

  list(limit = 1000): DownloadRow[] {
    return this.db.all<StoredDownload>(`SELECT ${COLUMNS} FROM downloads ORDER BY start_time DESC LIMIT ?`, limit).map(toRow);
  }

  remove(id: number): void {
    this.db.run('DELETE FROM downloads WHERE id = ?', id);
  }

  /** Finished entries only: running and waiting downloads stay listed. Returns the removed rows. */
  clearRange(since: number): DownloadRow[] {
    const where = "start_time >= ? AND state NOT IN ('progressing', 'paused', 'queued')";
    const gone = this.db.all<StoredDownload>(`SELECT ${COLUMNS} FROM downloads WHERE ${where}`, since).map(toRow);
    this.db.run(`DELETE FROM downloads WHERE ${where}`, since);
    return gone;
  }

  /** Downloads that were running or waiting when TreeBrower last stopped; they may resume on retry. */
  markStaleInterrupted(): void {
    this.db.run("UPDATE downloads SET state = 'interrupted' WHERE state IN ('progressing', 'paused')");
  }

  /** Tests: forget batched writes not yet committed, as a crash would. */
  dropPendingForTests(): void {
    this.db.dropPending();
  }

  /** Downloads that were waiting in the queue when TreeBrower last stopped. */
  queued(): DownloadRow[] {
    return this.db.all<StoredDownload>(`SELECT ${COLUMNS} FROM downloads WHERE state = 'queued' ORDER BY start_time`).map(toRow);
  }
}

function parseChain(json: string): string[] {
  let chain: unknown;
  try {
    chain = JSON.parse(json || '[]');
  } catch {
    chain = [];
  }
  return Array.isArray(chain) ? chain.filter((u): u is string => typeof u === 'string') : [];
}

function toRow(r: StoredDownload): DownloadRow {
  return {
    ...r,
    state: STATES.has(r.state) ? r.state : 'interrupted',
    canResume: false,
    speed: 0,
    problem: PROBLEMS.has(r.problem) ? (r.problem as DownloadProblem) : null,
    notice: NOTICES.has(r.notice) ? (r.notice as DownloadNotice) : null,
    engine: ENGINES.has(r.engine) ? (r.engine as DownloadEngine) : 'chromium',
    kind: r.kind === 'video' ? 'video' : 'file',
    category: categoryOf(r.filename),
    connections: 0,
    waiting: null,
    shaState: SHA_STATES.has(r.shaState) ? (r.shaState as ShaState) : 'none',
  };
}

/** One chosen file of a torrent: its index in the torrent and its path parts inside the folder. */
export interface TorrentFileEntry {
  index: number;
  parts: string[];
  length: number;
}

/** A torrent as TreeBrower keeps it; the helper keeps the pieces. */
export interface StoredTorrent {
  id: number;
  infoHash: string;
  name: string;
  folder: string;
  onlyFiles: number[];
  paths: TorrentFileEntry[];
  ownFolder: boolean;
  files: number;
  size: number;
  done: number;
  uploaded: number;
  state: TorrentState;
  problem: TorrentProblem | null;
  privateTorrent: boolean;
  source: Uint8Array;
  sourceKind: 'magnet' | 'torrent';
  added: number;
}

interface TorrentDbRow {
  id: number;
  info_hash: string;
  name: string;
  folder: string;
  only_files: string;
  paths: string;
  own_folder: number;
  files: number;
  size: number;
  done: number;
  uploaded: number;
  state: string;
  problem: string;
  private_flag: number;
  source: Uint8Array | null;
  source_kind: string;
  added: number;
}

const TORRENT_STATES = new Set<TorrentState>(['queued', 'downloading', 'seeding', 'paused', 'finished', 'error']);
const TORRENT_PROBLEMS = new Set<TorrentProblem>(['no-space', 'no-folder', 'no-peers', 'helper', 'error']);

function parseJson<T>(s: string, fallback: T): T {
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

export class TorrentStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  insert(t: Omit<StoredTorrent, 'id'>): number {
    return this.db.run(
      'INSERT INTO torrents (info_hash, name, folder, only_files, paths, own_folder, files, size, done, uploaded, state, problem, private_flag, source, source_kind, added) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      t.infoHash, t.name, t.folder, JSON.stringify(t.onlyFiles), JSON.stringify(t.paths), t.ownFolder ? 1 : 0, t.files, t.size, t.done, t.uploaded,
      t.state, t.problem ?? '', t.privateTorrent ? 1 : 0, t.source, t.sourceKind, t.added,
    ).lastInsertRowid;
  }

  /** Progress, state and upload total; batched with other writes. */
  update(t: Pick<StoredTorrent, 'id' | 'done' | 'uploaded' | 'state' | 'problem'>): void {
    this.db.enqueue('UPDATE torrents SET done = ?, uploaded = ?, state = ?, problem = ? WHERE id = ?', t.done, t.uploaded, t.state, t.problem ?? '', t.id);
  }

  remove(id: number): void {
    this.db.run('DELETE FROM torrents WHERE id = ?', id);
  }

  byHash(infoHash: string): StoredTorrent | null {
    const r = this.db.get<TorrentDbRow>('SELECT * FROM torrents WHERE info_hash = ?', infoHash);
    return r ? toTorrent(r) : null;
  }

  list(): StoredTorrent[] {
    return this.db.all<TorrentDbRow>('SELECT * FROM torrents ORDER BY added DESC, id DESC').map(toTorrent);
  }

  count(): number {
    return this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM torrents')?.n ?? 0;
  }

  /** Torrents that should be running or waiting to run: their helper starts at launch. */
  activeCount(): number {
    return this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM torrents WHERE state IN ('queued', 'downloading', 'seeding')")?.n ?? 0;
  }

  clear(): void {
    this.db.run('DELETE FROM torrents');
  }
}

function isFileEntry(x: unknown): x is TorrentFileEntry {
  if (!x || typeof x !== 'object') return false;
  const f = x as TorrentFileEntry;
  return Number.isSafeInteger(f.index) && Number.isSafeInteger(f.length) && Array.isArray(f.parts) && f.parts.every((c) => typeof c === 'string');
}

function toTorrent(r: TorrentDbRow): StoredTorrent {
  const onlyFiles = parseJson<unknown>(r.only_files, []);
  const paths = parseJson<unknown>(r.paths, []);
  return {
    id: r.id,
    infoHash: r.info_hash,
    name: r.name,
    folder: r.folder,
    onlyFiles: Array.isArray(onlyFiles) ? onlyFiles.filter((x): x is number => Number.isSafeInteger(x)) : [],
    paths: Array.isArray(paths) ? paths.filter(isFileEntry) : [],
    ownFolder: r.own_folder === 1,
    files: r.files,
    size: r.size,
    done: r.done,
    uploaded: r.uploaded,
    state: TORRENT_STATES.has(r.state as TorrentState) ? (r.state as TorrentState) : 'paused',
    problem: TORRENT_PROBLEMS.has(r.problem as TorrentProblem) ? (r.problem as TorrentProblem) : null,
    privateTorrent: r.private_flag === 1,
    source: r.source ?? new Uint8Array(),
    sourceKind: r.source_kind === 'magnet' ? 'magnet' : 'torrent',
    added: r.added,
  };
}

export interface Stores {
  history: HistoryStore;
  favicons: FaviconStore;
  bookmarks: BookmarkStore;
  site: SiteSettingsStore;
  settings: SettingsStore;
  downloads: DownloadStore;
  torrents: TorrentStore;
}

export function createStores(db: Database): Stores {
  const favicons = new FaviconStore(db);
  return {
    history: new HistoryStore(db),
    favicons,
    bookmarks: new BookmarkStore(db, favicons),
    site: new SiteSettingsStore(db),
    settings: new SettingsStore(db),
    downloads: new DownloadStore(db),
    torrents: new TorrentStore(db),
  };
}

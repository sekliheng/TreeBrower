// SQLite storage (node:sqlite, built into Electron's Node). No Electron imports here,
// so the same code runs under plain Node in unit tests.
import { DatabaseSync, type StatementSync, type SQLInputValue } from 'node:sqlite';

const SCHEMA_VERSION = 4;

const MIGRATIONS: Record<number, string> = {
  1: `
    CREATE TABLE urls (
      id INTEGER PRIMARY KEY,
      url TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL DEFAULT '',
      visit_count INTEGER NOT NULL DEFAULT 0,
      last_visit INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX urls_last_visit ON urls(last_visit DESC);
    CREATE INDEX urls_rank ON urls(visit_count DESC, last_visit DESC);

    CREATE TABLE visits (
      id INTEGER PRIMARY KEY,
      url_id INTEGER NOT NULL REFERENCES urls(id) ON DELETE CASCADE,
      visit_time INTEGER NOT NULL
    );
    CREATE INDEX visits_time ON visits(visit_time DESC);
    CREATE INDEX visits_url ON visits(url_id);

    CREATE TABLE bookmarks (
      id INTEGER PRIMARY KEY,
      url TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      created INTEGER NOT NULL,
      position INTEGER NOT NULL
    );
    CREATE INDEX bookmarks_url ON bookmarks(url);
    CREATE INDEX bookmarks_position ON bookmarks(position);

    CREATE TABLE favicons (
      host TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      updated INTEGER NOT NULL
    );

    CREATE TABLE site_settings (
      origin TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      updated INTEGER NOT NULL,
      PRIMARY KEY (origin, key)
    ) WITHOUT ROWID;

    CREATE TABLE settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) WITHOUT ROWID;

    CREATE TABLE downloads (
      id INTEGER PRIMARY KEY,
      url TEXT NOT NULL,
      filename TEXT NOT NULL,
      path TEXT NOT NULL,
      state TEXT NOT NULL,
      received INTEGER NOT NULL DEFAULT 0,
      total INTEGER NOT NULL DEFAULT 0,
      start_time INTEGER NOT NULL
    );
    CREATE INDEX downloads_start ON downloads(start_time DESC);
  `,
  // 1.3.0: what Chromium needs to resume a download after TreeBrower restarts, and why a
  // download stopped.
  2: `
    ALTER TABLE downloads ADD COLUMN etag TEXT NOT NULL DEFAULT '';
    ALTER TABLE downloads ADD COLUMN last_modified TEXT NOT NULL DEFAULT '';
    ALTER TABLE downloads ADD COLUMN mime TEXT NOT NULL DEFAULT '';
    ALTER TABLE downloads ADD COLUMN url_chain TEXT NOT NULL DEFAULT '';
    ALTER TABLE downloads ADD COLUMN problem TEXT NOT NULL DEFAULT '';
    ALTER TABLE downloads ADD COLUMN notice TEXT NOT NULL DEFAULT '';
  `,
  // 1.4.0: the download manager. Multi-part downloads keep each part's exact progress;
  // existing rows stay as Chromium downloads of kind 'file'.
  3: `
    ALTER TABLE downloads ADD COLUMN engine TEXT NOT NULL DEFAULT 'chromium';
    ALTER TABLE downloads ADD COLUMN kind TEXT NOT NULL DEFAULT 'file';
    ALTER TABLE downloads ADD COLUMN source_url TEXT NOT NULL DEFAULT '';
    ALTER TABLE downloads ADD COLUMN page_url TEXT NOT NULL DEFAULT '';
    ALTER TABLE downloads ADD COLUMN cookies INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE downloads ADD COLUMN speed_limit INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE downloads ADD COLUMN sha256 TEXT NOT NULL DEFAULT '';
    ALTER TABLE downloads ADD COLUMN expected_sha256 TEXT NOT NULL DEFAULT '';
    ALTER TABLE downloads ADD COLUMN sha_state TEXT NOT NULL DEFAULT 'none';
    ALTER TABLE downloads ADD COLUMN job TEXT NOT NULL DEFAULT '';
    CREATE TABLE download_parts (
      download_id INTEGER NOT NULL REFERENCES downloads(id) ON DELETE CASCADE,
      start INTEGER NOT NULL,
      end INTEGER NOT NULL,
      pos INTEGER NOT NULL,
      PRIMARY KEY (download_id, start)
    ) WITHOUT ROWID;
  `,
  // Torrents. The helper (rqbit) keeps the pieces it has; this is TreeBrower's list, the
  // person's choices, and the upload total across restarts.
  4: `
    CREATE TABLE torrents (
      id INTEGER PRIMARY KEY,
      info_hash TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      folder TEXT NOT NULL,
      only_files TEXT NOT NULL DEFAULT '',
      -- The chosen files, as JSON lists of path parts inside folder.
      paths TEXT NOT NULL DEFAULT '[]',
      -- TreeBrower made folder for this torrent (Remove and delete files removes it if empty).
      own_folder INTEGER NOT NULL DEFAULT 0,
      files INTEGER NOT NULL DEFAULT 0,
      size INTEGER NOT NULL DEFAULT 0,
      done INTEGER NOT NULL DEFAULT 0,
      uploaded INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL,
      problem TEXT NOT NULL DEFAULT '',
      private_flag INTEGER NOT NULL DEFAULT 0,
      source BLOB,
      source_kind TEXT NOT NULL DEFAULT '',
      added INTEGER NOT NULL
    );
  `,
};

interface QueuedWrite {
  sql: string;
  params: SQLInputValue[];
}

/**
 * Wraps one SQLite connection. Small writes (visits, titles, download progress) are
 * queued and committed together in one transaction; reads flush the queue first so
 * they always see every write.
 */
export class Database {
  readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private queue: QueuedWrite[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  private readonly flushDelayMs: number;

  constructor(path: string, flushDelayMs = 1500) {
    this.flushDelayMs = flushDelayMs;
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -2000;
    `);
    this.migrate();
  }

  private migrate(): void {
    const current = (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    for (let ver = current + 1; ver <= SCHEMA_VERSION; ver++) {
      const sql = MIGRATIONS[ver];
      if (!sql) throw new Error(`Missing migration ${ver}`);
      this.db.exec('BEGIN');
      try {
        this.db.exec(sql);
        this.db.exec(`PRAGMA user_version = ${ver}`);
        this.db.exec('COMMIT');
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
    }
  }

  stmt(sql: string): StatementSync {
    let s = this.statements.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.statements.set(sql, s);
    }
    return s;
  }

  /** Run a read; pending queued writes are committed first. */
  all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    this.flush();
    return this.stmt(sql).all(...params) as T[];
  }

  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    this.flush();
    return this.stmt(sql).get(...params) as T | undefined;
  }

  /** Immediate write (user actions such as adding a bookmark). */
  run(sql: string, ...params: SQLInputValue[]): { changes: number; lastInsertRowid: number } {
    this.flush();
    const r = this.stmt(sql).run(...params);
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }

  /** Several statements as one transaction. */
  transaction<T>(fn: () => T): T {
    this.flush();
    this.db.exec('BEGIN');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** Batched write: committed within `flushDelayMs`, together with other queued writes. */
  enqueue(sql: string, ...params: SQLInputValue[]): void {
    if (this.closed) return;
    this.queue.push({ sql, params });
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flush(), this.flushDelayMs);
      this.flushTimer.unref?.();
    }
  }

  /** Tests: drop queued writes without committing them (what a crash loses). */
  dropPending(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.queue = [];
  }

  get pendingWrites(): number {
    return this.queue.length;
  }

  flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.queue.length === 0 || this.closed) return;
    const batch = this.queue;
    this.queue = [];
    this.db.exec('BEGIN');
    try {
      for (const w of batch) this.stmt(w.sql).run(...w.params);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  close(): void {
    if (this.closed) return;
    this.flush();
    this.closed = true;
    this.statements.clear();
    this.db.close();
  }
}

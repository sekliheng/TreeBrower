// Background filter list updates: at most once a day, starting a few minutes after launch.
// Lists are downloaded over HTTPS through a separate in-memory session that has no
// cookies, cache or history, and the requests carry no user data. They are compiled in a
// utility process, checked again here, saved atomically, and only then used. Any failure
// keeps the engine that is already working.
import { app, session, utilityProcess, type Session } from 'electron';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FILTER_WORKER, UPDATER_SESSION_PARTITION } from '../env.ts';
import { DEFAULT_MIN_NETWORK_FILTERS, listUrls, loadAndCheck, resourcesUrl, type BlockMode } from './lists.ts';
import type { AdBlocker } from './adblock.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const FIRST_CHECK_MS = 5 * 60 * 1000;
const RECHECK_MS = 60 * 60 * 1000;
const MAX_LIST_BYTES = 32 * 2 ** 20;
const FETCH_TIMEOUT_MS = 60_000;
const WORKER_TIMEOUT_MS = 120_000;

export type UpdateStatus = 'idle' | 'updating' | 'failed' | 'updated';

interface UpdaterState {
  lastAttempt: number;
}

/** Test-only overrides, honoured only in an unpackaged development run. */
function testOverride(name: string): string | undefined {
  return app.isPackaged ? undefined : process.env[name];
}

export class FilterUpdater {
  status: UpdateStatus = 'idle';
  lastError: string | null = null;
  lastAttempt = 0;

  private running: Promise<boolean> | null = null;
  private timers: ReturnType<typeof setTimeout>[] = [];
  private ses: Session | null = null;
  private readonly blocker: AdBlocker;
  private readonly statePath: string;
  private readonly onChange: () => void;
  private readonly base: string | undefined;
  private readonly minFilters: number;

  constructor(blocker: AdBlocker, dir: string, onChange: () => void) {
    this.blocker = blocker;
    this.statePath = join(dir, 'update.json');
    this.onChange = onChange;
    this.base = testOverride('TB_ADBLOCK_LIST_BASE');
    this.minFilters = Number(testOverride('TB_ADBLOCK_MIN_FILTERS')) || DEFAULT_MIN_NETWORK_FILTERS;
  }

  async start(): Promise<void> {
    try {
      const s = JSON.parse(await readFile(this.statePath, 'utf8')) as UpdaterState;
      if (typeof s.lastAttempt === 'number' && s.lastAttempt <= Date.now()) this.lastAttempt = s.lastAttempt;
    } catch {
      /* first run */
    }
    const first = Number(testOverride('TB_ADBLOCK_UPDATE_DELAY_MS')) || FIRST_CHECK_MS;
    const t1 = setTimeout(() => void this.check(false), first);
    const t2 = setInterval(() => void this.check(false), RECHECK_MS);
    t1.unref?.();
    t2.unref?.();
    this.timers.push(t1, t2);
  }

  stop(): void {
    for (const t of this.timers.splice(0)) clearTimeout(t);
  }

  /** Runs an update if a day has passed since the last attempt, or always when forced. */
  check(force: boolean): Promise<boolean> {
    if (this.running) return this.running;
    if (!force && (!this.blocker.isEnabled || Date.now() - this.lastAttempt < DAY_MS)) return Promise.resolve(false);
    this.running = this.run().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private session(): Session {
    if (!this.ses) {
      const ses = session.fromPartition(UPDATER_SESSION_PARTITION, { cache: false });
      ses.setUserAgent('TreeBrower');
      ses.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
      ses.setPermissionCheckHandler(() => false);
      ses.on('will-download', (e) => e.preventDefault());
      this.ses = ses;
    }
    return this.ses;
  }

  private async download(url: string): Promise<string> {
    const u = new URL(url);
    if (u.protocol !== 'https:' && !(this.base && u.protocol === 'http:')) throw new Error('filter lists are only downloaded over HTTPS');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    try {
      const r = await this.session().fetch(url, {
        signal: ctrl.signal,
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        headers: { accept: 'text/plain, application/json' },
      });
      if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
      if (Number(r.headers.get('content-length') || 0) > MAX_LIST_BYTES) throw new Error(`${url}: too large`);
      const text = await r.text();
      if (text.length > MAX_LIST_BYTES) throw new Error(`${url}: too large`);
      return text;
    } finally {
      clearTimeout(timer);
    }
  }

  private compile(lists: string[], resources: string): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      const child = utilityProcess.fork(FILTER_WORKER, [], { serviceName: 'TreeBrower Filter Update', stdio: 'ignore' });
      let done = false;
      const finish = (err: Error | null, bytes?: Uint8Array) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.kill();
        if (err) reject(err);
        else resolve(bytes!);
      };
      const timer = setTimeout(() => finish(new Error('filter compile timed out')), WORKER_TIMEOUT_MS);
      child.once('message', (m: { ok: boolean; bytes?: Uint8Array; error?: string }) => {
        if (m?.ok && m.bytes instanceof Uint8Array) finish(null, m.bytes);
        else finish(new Error(m?.error || 'filter compile failed'));
      });
      child.once('exit', (code) => finish(new Error(`filter compiler exited (${code})`)));
      child.once('spawn', () => child.postMessage({ lists, resources, minNetworkFilters: this.minFilters }));
    });
  }

  private async run(): Promise<boolean> {
    const mode: BlockMode = this.blocker.currentMode;
    this.status = 'updating';
    this.lastError = null;
    this.lastAttempt = Date.now();
    this.onChange();
    try {
      await mkdir(join(this.statePath, '..'), { recursive: true });
      await writeFile(this.statePath, JSON.stringify({ lastAttempt: this.lastAttempt } satisfies UpdaterState));
      const [lists, resources] = await Promise.all([
        Promise.all(listUrls(mode, this.base).map((u) => this.download(u))),
        this.download(resourcesUrl(this.base)),
      ]);
      const bytes = await this.compile(lists, resources);
      // Checked again here before anything is replaced: format, checksum and known ads.
      const { engine } = loadAndCheck(bytes);
      const time = await this.blocker.saveEngine(mode, bytes);
      this.blocker.useEngine(mode, engine, time);
      this.status = 'updated';
      return true;
    } catch (e) {
      this.status = 'failed';
      this.lastError = String(e instanceof Error ? e.message : e);
      console.warn(`[adblock] filter update failed; keeping the current lists: ${this.lastError}`);
      return false;
    } finally {
      this.onChange();
    }
  }
}

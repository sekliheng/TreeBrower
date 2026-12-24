// The multi-part downloader: several HTTP range requests for one file, each written
// straight to its own place in one temporary file.
//
// - A part's progress (`pos`) moves only after its bytes are written, and it is saved only
//   after the file is synced, so a saved position never claims bytes that are not on disk.
// - Each response is paused while more than HIGH_WATER bytes wait to be written, or while
//   a speed limit asks it to wait: memory stays small whatever the network does.
// - Every part request carries If-Range with the file's ETag or Last-Modified date; a
//   response for another version of the file stops the download (it then starts over).
// - When a part finishes, the part with the most left is split in two. More parts are
//   added while that makes the download faster, up to the limit per server.
// - A server that answers 429 or 503 gets fewer parts and a pause before the next request.
import { net, type ClientRequest, type IncomingMessage, type Session } from 'electron';
import { open, rename, rm, stat, type FileHandle } from 'node:fs/promises';
import { fsyncSync } from 'node:fs';
import {
  START_PARTS, bytesDone, checkPartResponse, headerValue, ifRangeOf, referrerFor, remaining, sameSite, splitLargest,
  type Part, type PartCheck, type Validator,
} from './ranges.ts';
import { SpeedMeter, type TokenBucket } from './throttle.ts';
import { flow } from './flow.ts';

const HIGH_WATER = 1024 * 1024;
const LOW_WATER = 256 * 1024;
const TICK_MS = 1000;
const PERSIST_EVERY = 2;
/** A part that fails this many times in a row without progress fails the download. */
const MAX_PART_FAILURES = 6;

export type JobProblem = 'network' | 'expired' | 'no-space' | 'no-folder' | 'changed' | 'server';

export interface JobHost {
  /** New progress (bytes or speed); the manager throttles what it shows. */
  progress(): void;
  /** Parts as they are on disk now (after a sync). */
  persist(parts: Part[], url: string): void;
  finished(): void;
  failed(problem: JobProblem): void;
  /** How many connections this download may have to its server right now. */
  allowedParts(): number;
}

export interface JobOptions {
  session: Session;
  /** Where the file is downloaded from (the end of the redirect chain). */
  url: string;
  /** The link the user clicked, to get a fresh address if `url` has expired. */
  originUrl: string;
  /** The page the download started from, for the Referer header. */
  pageUrl: string;
  /** Send the session's cookies (only when every redirect stayed on the same site). */
  cookies: boolean;
  temp: string;
  path: string;
  total: number;
  validator: Validator;
  parts: Part[];
  bucket: TokenBucket;
  global: TokenBucket;
}

interface Run {
  part: Part;
  req: ClientRequest | null;
  res: IncomingMessage | null;
  /** Next offset to queue for writing (pos is the next offset written). */
  queuedPos: number;
  pending: number;
  writing: Promise<void>;
  pausedWrite: boolean;
  pausedLimit: boolean;
  failures: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
  meter: SpeedMeter;
}

export interface PartInfo {
  start: number;
  end: number;
  pos: number;
  active: boolean;
  speed: number;
}

export class MultipartJob {
  private readonly o: JobOptions;
  private readonly host: JobHost;
  private fh: FileHandle | null = null;
  private readonly runs = new Map<Part, Run>();
  readonly parts: Part[];
  private url: string;
  private cookies: boolean;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticks = 0;
  private dirty = false;
  private stopped = true;
  private finishing = false;
  readonly meter = new SpeedMeter(4000);
  /** Adding parts: on while each added part made the download faster. */
  private growing = true;
  private lastSpeed = 0;
  private busyUntil = 0;
  private busyLimit = Infinity;
  /** What one connection gets while the speed limit is not holding it back (bytes/s). */
  private perConnection = 0;
  private busyCount = 0;
  private refreshing: Promise<boolean> | null = null;
  private limitedUntil = 0;
  private limitTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(o: JobOptions, host: JobHost) {
    this.o = o;
    this.host = host;
    this.parts = o.parts.map((p) => ({ ...p }));
    this.url = o.url;
    this.cookies = o.cookies;
  }

  get total(): number {
    return this.o.total;
  }

  get received(): number {
    return bytesDone(this.parts, this.o.total);
  }

  get speed(): number {
    return this.stopped ? 0 : this.meter.bytesPerSecond;
  }

  get currentUrl(): string {
    return this.url;
  }

  /** Connections open now. */
  get connections(): number {
    let n = 0;
    for (const r of this.runs.values()) if (r.req) n++;
    return n;
  }

  get running(): boolean {
    return !this.stopped;
  }

  partInfo(): PartInfo[] {
    return [...this.parts].sort((a, b) => a.start - b.start).map((p) => {
      const r = this.runs.get(p);
      return { start: p.start, end: p.end, pos: p.pos, active: !!r?.req, speed: r?.req ? r.meter.bytesPerSecond : 0 };
    });
  }

  /** Starts or resumes. The temporary file must already exist with the full size. */
  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    this.growing = true;
    this.lastSpeed = 0;
    this.busyLimit = Infinity;
    this.busyCount = 0;
    try {
      this.fh = await open(this.o.temp, 'r+');
      const st = await this.fh.stat();
      if (st.size !== this.o.total) await this.fh.truncate(this.o.total);
    } catch (e) {
      this.fail(problemOf(e));
      return;
    }
    if (this.stopped) return;
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.fill();
    if (this.parts.every((p) => remaining(p) === 0)) void this.finish();
  }

  private newRun(part: Part): Run {
    const run: Run = {
      part, req: null, res: null, queuedPos: part.pos, pending: 0, writing: Promise.resolve(),
      pausedWrite: false, pausedLimit: false, failures: 0, retryTimer: null, meter: new SpeedMeter(3000),
    };
    this.runs.set(part, run);
    return run;
  }

  /** Stops every request, writes what arrived, syncs and saves the parts. */
  async pause(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.clearTimer();
    const writes: Promise<void>[] = [];
    for (const r of this.runs.values()) {
      this.abortRun(r);
      writes.push(r.writing);
    }
    await Promise.allSettled(writes);
    this.runs.clear();
    await this.syncAndPersist();
    await this.closeFile();
  }

  /** For quitting: no waiting. Positions already written are synced and saved. */
  stopNow(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.clearTimer();
    for (const r of this.runs.values()) this.abortRun(r);
    this.runs.clear();
    try {
      if (this.fh) fsyncSync(this.fh.fd);
    } catch {
      /* the positions saved before stay correct */
    }
    this.host.persist(this.snapshot(), this.url);
  }

  /** Tests: stops as a crash would, saving nothing more. */
  abandon(): void {
    this.stopped = true;
    this.clearTimer();
    for (const r of this.runs.values()) this.abortRun(r);
    this.runs.clear();
    void this.closeFile();
  }

  async cancel(): Promise<void> {
    this.stopped = true;
    this.clearTimer();
    const writes = [...this.runs.values()].map((r) => {
      this.abortRun(r);
      return r.writing;
    });
    this.runs.clear();
    await Promise.allSettled(writes);
    await this.closeFile();
    await rm(this.o.temp, { force: true });
  }

  setGrowing(on: boolean): void {
    this.growing = on;
  }

  private snapshot(): Part[] {
    return this.parts.map((p) => ({ ...p }));
  }

  private clearTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.limitTimer) clearTimeout(this.limitTimer);
    this.limitTimer = null;
    this.limitedUntil = 0;
    for (const r of this.runs.values()) if (r.retryTimer) clearTimeout(r.retryTimer);
  }

  private async closeFile(): Promise<void> {
    const fh = this.fh;
    this.fh = null;
    if (fh) await fh.close().catch(() => {});
  }

  private abortRun(r: Run): void {
    if (r.retryTimer) clearTimeout(r.retryTimer);
    r.retryTimer = null;
    const req = r.req;
    r.req = null;
    r.res = null;
    try {
      req?.abort();
    } catch {
      /* already finished */
    }
  }

  // ---------------------------------------------------------------- scheduling

  private allowed(): number {
    const now = Date.now();
    const busy = now < this.busyUntil ? 0 : this.busyLimit;
    return Math.max(0, Math.min(this.host.allowedParts(), busy, this.limitCap()));
  }

  /**
   * Connections a speed limit needs. Each paused connection still fills its network buffer
   * (about 2 MB), which arrives at once when it resumes; more connections than the limit
   * needs only make those bursts bigger. Unknown speed: one, more once it shows they help.
   */
  private limitCap(): number {
    const b = this.o.bucket.limit;
    const g = this.o.global.limit;
    const limit = b > 0 && g > 0 ? Math.min(b, g) : b || g;
    if (limit <= 0) return Infinity;
    return this.perConnection > 0 ? Math.max(1, Math.ceil(limit / this.perConnection)) : 1;
  }

  /** A limit was set or lowered: closes the newest connections; their parts keep their progress. */
  private dropOverLimit(): void {
    let extra = this.connections - this.limitCap();
    if (extra <= 0) return;
    for (const r of [...this.runs.values()].reverse()) {
      if (extra <= 0) break;
      if (!r.req) continue;
      this.abortRun(r);
      // A fresh run when the part continues: this one's buffer counts belong to its old request.
      this.runs.delete(r.part);
      extra--;
    }
  }

  /** Starts requests for unfinished parts without one, then splits parts to use free slots. */
  private fill(): void {
    if (this.stopped || this.finishing) return;
    let free = this.allowed() - this.connections;
    for (const p of this.parts) {
      if (free <= 0) break;
      const r = this.runs.get(p);
      if (remaining(p) > 0 && !r?.req && !r?.retryTimer) {
        this.request(r ?? this.newRun(p));
        free--;
      }
    }
    // Only up to the starting number of parts here; more come from tick() when they help.
    while (free > 0 && this.connections < Math.min(START_PARTS, this.allowed())) {
      if (!this.addPart()) break;
      free--;
    }
  }

  private addPart(): boolean {
    const part = splitLargest(this.parts.filter((p) => this.runs.get(p)?.req));
    if (!part) return false;
    this.parts.push(part);
    this.dirty = true;
    this.request(this.newRun(part));
    return true;
  }

  private tick(): void {
    if (this.stopped) return;
    this.ticks++;
    // While the limit does not hold the connections back, their speed is their own.
    const n = this.connections;
    const speed = this.meter.bytesPerSecond;
    if (n > 0 && speed > 0 && this.limitedUntil === 0) this.perConnection = speed / n;
    this.dropOverLimit();
    if (this.ticks % PERSIST_EVERY === 0 && this.dirty) void this.syncAndPersist();
    // Every 3 s: one more part if the last one made it faster.
    if (this.ticks % 3 === 0 && this.growing && Date.now() >= this.busyUntil) {
      const speed = this.meter.bytesPerSecond;
      const room = this.allowed() - this.connections;
      if (room <= 0) {
        // At the limit: nothing to add.
      } else if (this.lastSpeed === 0 || speed > this.lastSpeed * 1.1) {
        this.lastSpeed = speed;
        if (!this.addPart()) this.growing = false;
      } else {
        this.growing = false;
      }
    }
    this.fill();
    this.host.progress();
  }

  private async syncAndPersist(): Promise<void> {
    const fh = this.fh;
    if (!fh) return;
    const snap = this.snapshot();
    this.dirty = false;
    try {
      await fh.datasync();
    } catch {
      this.dirty = true;
      return;
    }
    this.host.persist(snap, this.url);
  }

  // ---------------------------------------------------------------- requests

  private request(run: Run): void {
    const part = run.part;
    if (this.stopped || remaining(part) === 0) return;
    run.queuedPos = part.pos;
    const req = net.request({
      url: this.url,
      session: this.o.session,
      credentials: this.cookies ? 'include' : 'omit',
      useSessionCookies: this.cookies,
      redirect: 'manual',
      cache: 'no-store',
    });
    run.req = req;
    req.setHeader('Range', `bytes=${part.pos}-${part.end}`);
    const ifRange = ifRangeOf(this.o.validator);
    if (ifRange) req.setHeader('If-Range', ifRange);
    // Ranges are of the file as stored, never of a compressed copy.
    req.setHeader('Accept-Encoding', 'identity');
    const ref = this.cookies ? referrerFor(this.o.pageUrl, this.url) : '';
    if (ref) req.setHeader('Referer', ref);
    req.on('redirect', (_status, _method, to) => {
      if (run.req !== req) return;
      // Same site: follow, with its cookies. Elsewhere: ask again there without cookies or
      // the Referer, so nothing from this site goes to another one.
      if (!/^https?:/i.test(to)) {
        this.runFailed(run, req, 'error');
        return;
      }
      if (sameSite(this.url, to)) {
        req.followRedirect();
        this.url = to;
        return;
      }
      this.url = to;
      this.cookies = false;
      this.abortRun(run);
      this.request(run);
    });
    req.on('response', (res) => {
      if (run.req !== req) return;
      const check = checkPartResponse(res.statusCode, res.headers, { start: part.pos, end: part.end, total: this.o.total, validator: this.o.validator });
      if (check !== 'ok') {
        this.runFailed(run, req, check, headerValue(res.headers, 'retry-after'));
        return;
      }
      run.res = res;
      this.attachResponse(run, res, req);
    });
    req.on('error', () => {
      if (run.req === req) this.runFailed(run, req, 'error');
    });
    req.end();
  }

  private attachResponse(run: Run, res: IncomingMessage, req: ClientRequest): void {
    const part = run.part;
    if (this.limitedUntil > performance.now()) {
      run.pausedLimit = true;
      flow(res).pause();
    }
    res.on('data', (chunk: Buffer) => {
      if (run.req !== req) return;
      const room = part.end + 1 - run.queuedPos;
      if (room <= 0) return;
      const buf = chunk.length > room ? chunk.subarray(0, room) : chunk;
      const at = run.queuedPos;
      run.queuedPos += buf.length;
      run.pending += buf.length;
      if (run.pending > HIGH_WATER && !run.pausedWrite) {
        run.pausedWrite = true;
        flow(res).pause();
      }
      run.writing = run.writing.then(async () => {
        const fh = this.fh;
        if (!fh || run.req !== req) return;
        try {
          await fh.write(buf, 0, buf.length, at);
        } catch (e) {
          this.fail(problemOf(e));
          return;
        }
        // The split point may have moved below what this response already delivered.
        const written = Math.min(at + buf.length, part.end + 1);
        if (written > part.pos) {
          const n = written - part.pos;
          part.pos = written;
          this.dirty = true;
          run.failures = 0;
          run.meter.add(n);
          this.meter.add(n);
        }
        run.pending -= buf.length;
        this.limitAndResume(run, res, buf.length);
        if (remaining(part) === 0) this.partDone(run, req);
      });
      if (run.queuedPos > part.end) {
        // Everything this part needs has arrived; the rest belongs to another part.
        res.removeAllListeners('data');
      }
    });
    res.on('end', () => {
      void run.writing.then(() => {
        if (run.req !== req) return;
        if (remaining(part) === 0) this.partDone(run, req);
        else this.runFailed(run, req, 'error');
      });
    });
    res.on('error', () => {
      if (run.req === req) this.runFailed(run, req, 'error');
    });
  }

  /**
   * Speed limit: when the buckets say wait, every connection of this download pauses
   * together until the debt is paid (a paused response still delivers what was in flight,
   * which the buckets count too).
   */
  private limitAndResume(run: Run, res: IncomingMessage, n: number): void {
    const wait = Math.max(this.o.global.take(n), this.o.bucket.take(n));
    if (wait > 0) {
      const until = performance.now() + wait;
      if (until > this.limitedUntil) {
        this.limitedUntil = until;
        if (this.limitTimer) clearTimeout(this.limitTimer);
        this.limitTimer = setTimeout(() => this.liftLimit(), Math.min(wait, 10_000));
      }
      for (const r of this.runs.values()) {
        if (!r.pausedLimit && r.res) {
          r.pausedLimit = true;
          flow(r.res).pause();
        }
      }
    }
    if (run.pausedWrite && run.pending < LOW_WATER) {
      run.pausedWrite = false;
      if (!run.pausedLimit && run.res === res) flow(res).resume();
    }
  }

  private liftLimit(): void {
    this.limitTimer = null;
    const more = Math.max(this.o.global.waitFor(1), this.o.bucket.waitFor(1));
    if (more > 0 && !this.stopped) {
      this.limitTimer = setTimeout(() => this.liftLimit(), Math.min(more, 10_000));
      return;
    }
    this.limitedUntil = 0;
    for (const r of this.runs.values()) {
      if (!r.pausedLimit) continue;
      r.pausedLimit = false;
      if (!r.pausedWrite && r.res) flow(r.res).resume();
    }
  }

  private partDone(run: Run, req: ClientRequest): void {
    if (run.req !== req) return;
    this.abortRun(run);
    this.runs.delete(run.part);
    if (this.parts.every((p) => remaining(p) === 0)) {
      void this.finish();
      return;
    }
    // A free connection: take over half of the largest part that is left.
    if (!this.parts.some((p) => remaining(p) > 0 && !this.runs.get(p)?.req)) this.addPart();
    this.fill();
  }

  private runFailed(run: Run, req: ClientRequest, why: PartCheck, retryAfter = ''): void {
    if (run.req !== req || this.stopped) return;
    this.abortRun(run);
    if (why === 'changed') {
      this.fail('changed');
      return;
    }
    if (why === 'no-ranges' || why === 'bad-range') {
      // The server stopped honouring ranges for this file: it cannot go on in parts.
      this.fail('server');
      return;
    }
    if (why === 'expired') {
      void this.refreshLink().then((ok) => {
        if (this.stopped) return;
        if (ok) this.request(run);
        else this.fail('expired');
      });
      return;
    }
    if (why === 'busy') {
      // Fewer parts, and a pause before asking again (Retry-After, at most a minute).
      this.busyCount++;
      this.busyLimit = Math.max(1, this.connections);
      this.growing = false;
      const secs = Number(retryAfter);
      const wait = Number.isFinite(secs) && secs > 0 ? Math.min(secs * 1000, 60_000) : Math.min(1000 * 2 ** this.busyCount, 30_000);
      this.busyUntil = Date.now() + wait;
      run.retryTimer = setTimeout(() => {
        run.retryTimer = null;
        this.fill();
      }, wait);
      return;
    }
    run.failures++;
    if (run.failures >= MAX_PART_FAILURES) {
      this.fail('network');
      return;
    }
    const wait = Math.min(500 * 2 ** (run.failures - 1), 8000);
    run.retryTimer = setTimeout(() => {
      run.retryTimer = null;
      if (!this.stopped && !run.req) this.request(run);
    }, wait);
  }

  /**
   * The download address stopped working (signed links expire). Ask the original link for
   * the same range again: if it leads to the same file, continue from the new address.
   */
  private refreshLink(): Promise<boolean> {
    if (this.refreshing) return this.refreshing;
    if (this.o.originUrl === this.url) return Promise.resolve(false);
    const probe = this.parts.find((p) => remaining(p) > 0);
    if (!probe) return Promise.resolve(false);
    // One byte that is still needed; fixed now, since other parts keep moving.
    const at = probe.pos;
    this.refreshing = new Promise<boolean>((resolve) => {
      let url = this.o.originUrl;
      let cookies = sameSite(this.o.originUrl, this.o.pageUrl) || this.o.cookies;
      let hops = 0;
      const attempt = () => {
        const req = net.request({ url, session: this.o.session, credentials: cookies ? 'include' : 'omit', useSessionCookies: cookies, redirect: 'manual', cache: 'no-store' });
        req.setHeader('Range', `bytes=${at}-${at}`);
        const ifRange = ifRangeOf(this.o.validator);
        if (ifRange) req.setHeader('If-Range', ifRange);
        req.setHeader('Accept-Encoding', 'identity');
        req.on('redirect', (_s, _m, to) => {
          if (!/^https?:/i.test(to) || ++hops > 10) {
            resolve(false);
            req.abort();
            return;
          }
          if (sameSite(url, to)) {
            url = to;
            req.followRedirect();
            return;
          }
          req.abort();
          url = to;
          cookies = false;
          attempt();
        });
        let settled = false;
        const settle = (ok: boolean) => {
          if (settled) return;
          settled = true;
          resolve(ok);
        };
        req.on('response', (res) => {
          const ok = checkPartResponse(res.statusCode, res.headers, { start: at, end: at, total: this.o.total, validator: this.o.validator }) === 'ok';
          if (ok) {
            this.url = url;
            this.cookies = cookies;
          }
          // Settle before aborting: aborting can report an error of its own.
          settle(ok);
          req.abort();
        });
        req.on('error', () => settle(false));
        req.end();
      };
      attempt();
    }).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private fail(problem: JobProblem): void {
    if (this.stopped && problem !== 'changed') return;
    this.stopped = true;
    this.clearTimer();
    const writes = [...this.runs.values()].map((r) => {
      this.abortRun(r);
      return r.writing;
    });
    this.runs.clear();
    void Promise.allSettled(writes)
      .then(() => this.syncAndPersist())
      .then(() => this.closeFile())
      .then(() => this.host.failed(problem));
  }

  private async finish(): Promise<void> {
    if (this.finishing) return;
    this.finishing = true;
    this.clearTimer();
    const fh = this.fh;
    try {
      if (fh) await fh.datasync();
      await this.closeFile();
      const st = await stat(this.o.temp);
      if (st.size !== this.o.total || this.received !== this.o.total) throw Object.assign(new Error('size mismatch'), { code: 'ESIZE' });
      await rename(this.o.temp, this.o.path);
    } catch (e) {
      this.finishing = false;
      this.stopped = true;
      this.host.failed((e as { code?: string }).code === 'ESIZE' ? 'server' : problemOf(e));
      return;
    }
    this.stopped = true;
    this.host.finished();
  }
}

/** Disk errors as download problems. */
export function problemOf(e: unknown): JobProblem {
  const code = (e as { code?: string })?.code;
  if (code === 'ENOSPC' || code === 'EDQUOT') return 'no-space';
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'no-folder';
  return 'network';
}

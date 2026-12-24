// A video download from an HLS playlist or a DASH manifest (unencrypted, not live).
//
// - Segments are fetched four at a time, each written straight to its own file in a
//   temporary folder next to the final file, with a small buffer and backpressure.
// - Which segments are on disk is saved every two seconds, so a download continues after a
//   pause, a lost connection, a crash or a restart. Its playlists are read again on resume;
//   if they changed, it starts over.
// - When every segment is there, each track's segments are joined in order into one file,
//   and a utility process copies the tracks into one MP4 or WebM, without re-encoding.
// - Speed limits and the download queue apply as to any other download.
import type { Session } from 'electron';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readFile, rename, rm, stat, statfs, readdir, writeFile, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { once } from 'node:events';
import { BlockedError, HttpError, openStream } from './http.ts';
import { SpeedMeter, type TokenBucket } from './throttle.ts';
import { flow } from './flow.ts';
import { resolveTracks, TrackError } from './video-tracks.ts';
import type { StreamPlan, TrackSegments, VideoJobState } from './video-plan.ts';

export const VIDEO_TEMP_SUFFIX = '.tbvideo';
const CONCURRENCY = 4;
const HIGH_WATER = 1024 * 1024;
const PERSIST_MS = 2000;
const MAX_TRIES = 5;
/** In the temporary folder: the segment counts its files belong to. */
const COUNTS_FILE = 'counts.json';

export type VideoProblem = 'network' | 'expired' | 'no-space' | 'no-folder' | 'protected' | 'live' | 'convert' | 'server';

export interface VideoHost {
  progress(): void;
  persist(state: VideoJobState): void;
  /** The playlists changed since the download started: it starts over (and says so). */
  restarted(): void;
  finished(size: number): void;
  failed(problem: VideoProblem): void;
  /** Joins the track files into `out`; rejects if they cannot be joined. */
  remux(inputs: { path: string; take: 'video' | 'audio' | 'both' }[], out: string, container: 'mp4' | 'webm'): Promise<void>;
}

export interface VideoOptions {
  session: Session;
  plan: StreamPlan;
  state: VideoJobState | null;
  /** The final file. */
  path: string;
  bucket: TokenBucket;
  global: TokenBucket;
}

interface Task {
  track: number;
  /** Index in the track's list, init first when there is one. */
  index: number;
  ref: { url: string; range: { offset: number; length: number } | null };
}

class Stop extends Error {}

export class VideoJob {
  running = false;
  currentUrl = '';
  private ctl: AbortController | null = null;
  private tracks: TrackSegments[] | null = null;
  private state: VideoJobState | null;
  private readonly temp: string;
  private doneBytes = 0;
  private readonly inflight = new Map<string, number>();
  private readonly meter = new SpeedMeter(3000);
  private active = 0;
  private limit = CONCURRENCY;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private runPromise: Promise<void> | null = null;

  private readonly o: VideoOptions;
  private readonly host: VideoHost;

  constructor(o: VideoOptions, host: VideoHost) {
    this.o = o;
    this.host = host;
    this.state = o.state;
    this.temp = o.path + VIDEO_TEMP_SUFFIX;
  }

  get received(): number {
    let n = this.doneBytes;
    for (const b of this.inflight.values()) n += b;
    return n;
  }

  get total(): number {
    return this.o.plan.estimate;
  }

  get speed(): number {
    return this.running ? Math.round(this.meter.bytesPerSecond) : 0;
  }

  get connections(): number {
    return this.running ? this.active : 0;
  }

  partInfo(): [] {
    return [];
  }

  segments(): { done: number; total: number } | null {
    if (!this.state) return null;
    let done = 0;
    let total = 0;
    for (const d of this.state.done) {
      total += d.length;
      for (const c of d) if (c === '1') done++;
    }
    return { done, total };
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const ctl = new AbortController();
    this.ctl = ctl;
    this.runPromise = this.main(ctl.signal);
    await this.runPromise;
  }

  async pause(): Promise<void> {
    if (!this.running) return;
    this.ctl?.abort();
    await this.runPromise?.catch(() => {});
    this.flush();
  }

  /** Stops at once (quitting): what is on disk is saved. */
  stopNow(): void {
    this.ctl?.abort();
    this.running = false;
    this.flush();
  }

  /** Tests: stops as a crash would, without saving anything more. */
  abandon(): void {
    this.ctl?.abort();
    this.running = false;
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = null;
  }

  async cancel(): Promise<void> {
    this.ctl?.abort();
    await this.runPromise?.catch(() => {});
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = null;
    await rm(this.temp, { recursive: true, force: true });
  }

  // ---------------------------------------------------------------- the download

  private async main(signal: AbortSignal): Promise<void> {
    try {
      const { tracks } = await resolveTracks(this.o.session, this.o.plan, signal);
      this.tracks = tracks;
      const counts = tracks.map((t) => t.segments.length + (t.init ? 1 : 0));
      const same = (c: readonly number[] | undefined) => !!c && c.length === counts.length && c.every((n, i) => n === counts[i]);
      const s = this.state;
      if (!s || !same(s.counts)) {
        // No saved progress (it may not have reached the database before a crash): the
        // temporary folder says which playlists its segments came from.
        const onDisk = await readFile(join(this.temp, COUNTS_FILE), 'utf8').then((t) => JSON.parse(t) as number[], () => undefined);
        if (s || !same(onDisk)) {
          if (s) this.host.restarted();
          await rm(this.temp, { recursive: true, force: true });
        }
        this.state = { plan: this.o.plan, counts, done: counts.map((c) => '0'.repeat(c)), phase: 'segments' };
      }
      await mkdir(this.temp, { recursive: true });
      await writeFile(join(this.temp, COUNTS_FILE), JSON.stringify(counts));
      if (this.state!.phase === 'segments') {
        await this.countDone();
        await this.checkSpace();
        this.host.persist(this.state!);
        await this.downloadAll(signal);
        if (signal.aborted) throw new Stop();
        await this.joinTracks(signal);
        this.state!.phase = 'joined';
        this.flush();
      }
      if (signal.aborted) throw new Stop();
      const out = join(this.temp, `joined.${this.o.plan.container}`);
      const inputs = this.inputs();
      this.active = 0;
      try {
        await this.host.remux(inputs, out, this.o.plan.container);
      } catch {
        if (signal.aborted) throw new Stop();
        throw new ConvertError();
      }
      if (signal.aborted) throw new Stop();
      const size = (await stat(out)).size;
      await rename(out, this.o.path);
      await rm(this.temp, { recursive: true, force: true });
      this.running = false;
      this.host.finished(size);
    } catch (e) {
      this.running = false;
      this.active = 0;
      this.inflight.clear();
      if (e instanceof Stop || signal.aborted) return;
      this.flush();
      this.host.failed(problemOf(e));
    }
  }

  private inputs(): { path: string; take: 'video' | 'audio' | 'both' }[] {
    const t = this.tracks!;
    if (t.length === 1) return [{ path: this.trackFile(0), take: t[0]!.name === 'audio' ? 'audio' : 'both' }];
    return t.map((x, i) => ({ path: this.trackFile(i), take: x.name }));
  }

  private segFile(track: number, index: number): string {
    return join(this.temp, `${track}-${index}.seg`);
  }

  private trackFile(track: number): string {
    return join(this.temp, `track-${track}.media`);
  }

  private refOf(track: number, index: number): Task['ref'] {
    const t = this.tracks![track]!;
    if (t.init) return index === 0 ? t.init : t.segments[index - 1]!;
    return t.segments[index]!;
  }

  /**
   * What is on disk decides: a segment file exists only once it was complete (each is
   * written under a .part name and renamed), so marks the database lost are found again,
   * and a mark whose file is gone is fetched again.
   */
  private async countDone(): Promise<void> {
    this.doneBytes = 0;
    const s = this.state!;
    for (let t = 0; t < s.done.length; t++) {
      const marks = s.done[t]!.split('');
      for (let i = 0; i < marks.length; i++) {
        try {
          this.doneBytes += (await stat(this.segFile(t, i))).size;
          marks[i] = '1';
        } catch {
          marks[i] = '0';
        }
      }
      s.done[t] = marks.join('');
    }
    // Partial segments from an earlier run are started again.
    for (const f of await readdir(this.temp)) if (f.endsWith('.part')) await rm(join(this.temp, f), { force: true });
  }

  /** The segments, then the joined copy, then the final file: about twice the video. */
  private async checkSpace(): Promise<void> {
    const left = this.o.plan.estimate - this.doneBytes;
    if (left <= 0) return;
    try {
      const st = await statfs(dirname(this.o.path));
      if (Number(st.bavail) * Number(st.bsize) < left + this.o.plan.estimate * 1.2) throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOSPC') throw e;
    }
  }

  private async downloadAll(signal: AbortSignal): Promise<void> {
    const s = this.state!;
    const queue: Task[] = [];
    for (let t = 0; t < s.done.length; t++) {
      for (let i = 0; i < s.done[t]!.length; i++) if (s.done[t]![i] !== '1') queue.push({ track: t, index: i, ref: this.refOf(t, i) });
    }
    let failure: unknown = null;
    let waitUntil = 0;
    const worker = async (): Promise<void> => {
      while (queue.length > 0 && !signal.aborted && !failure) {
        if (this.active >= this.limit) {
          await sleep(100, signal);
          continue;
        }
        const now = Date.now();
        if (waitUntil > now) {
          await sleep(waitUntil - now, signal);
          continue;
        }
        const task = queue.shift()!;
        this.active++;
        try {
          await this.fetchWithRetry(task, signal, (ms) => {
            // Too busy: fewer connections, and a pause for everyone.
            this.limit = Math.max(1, this.limit - 1);
            waitUntil = Math.max(waitUntil, Date.now() + ms);
          });
          this.mark(task);
        } catch (e) {
          if (!signal.aborted) failure = e;
        } finally {
          this.active--;
        }
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
    if (failure) throw failure;
  }

  private mark(task: Task): void {
    const d = this.state!.done[task.track]!;
    this.state!.done[task.track] = `${d.slice(0, task.index)}1${d.slice(task.index + 1)}`;
    this.host.progress();
    if (!this.persistTimer) {
      this.persistTimer = setTimeout(() => {
        this.persistTimer = null;
        this.flush();
      }, PERSIST_MS);
    }
  }

  private flush(): void {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = null;
    if (this.state) this.host.persist(this.state);
  }

  private async fetchWithRetry(task: Task, signal: AbortSignal, busy: (ms: number) => void): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.fetchSegment(task, signal);
        return;
      } catch (e) {
        if (signal.aborted) throw new Stop();
        if (e instanceof HttpError && (e.status === 429 || e.status === 503)) {
          const ra = Number(e.retryAfter);
          busy(Number.isFinite(ra) && ra > 0 ? Math.min(60, ra) * 1000 : 2000 * attempt);
        } else if (e instanceof HttpError && e.status >= 400 && e.status < 500) throw e;
        else if (e instanceof BlockedError || isDiskError(e)) throw e;
        if (attempt >= MAX_TRIES) throw e;
        await sleep(Math.min(16_000, 1000 * 2 ** (attempt - 1)), signal);
      }
    }
  }

  private async fetchSegment(task: Task, signal: AbortSignal): Promise<void> {
    const key = `${task.track}-${task.index}`;
    const part = join(this.temp, `${key}.part`);
    const { req, res, url } = await openStream({ session: this.o.session, url: task.ref.url, pageUrl: this.o.plan.pageUrl, range: task.ref.range, signal });
    this.currentUrl = url;
    if (task.ref.range) {
      const cr = /^bytes (\d+)-(\d+)\//.exec(String(res.headers['content-range'] ?? ''));
      if (res.statusCode !== 206 || !cr || Number(cr[1]) !== task.ref.range.offset || Number(cr[2]) !== task.ref.range.offset + task.ref.range.length - 1) {
        req.abort();
        throw new HttpError(416);
      }
    }
    let fh: FileHandle | null = null;
    try {
      fh = await open(part, 'w');
      const file = fh;
      let bytes = 0;
      this.inflight.set(key, 0);
      await new Promise<void>((resolve, reject) => {
        let pending = 0;
        let chain = Promise.resolve();
        let ended = false;
        let failed = false;
        let limitedUntil = 0;
        const fail = (e: unknown) => {
          if (failed) return;
          failed = true;
          req.abort();
          reject(e);
        };
        const onAbort = () => fail(new Stop());
        signal.addEventListener('abort', onAbort, { once: true });
        const maybeResume = () => {
          if (pending < HIGH_WATER / 4 && Date.now() >= limitedUntil) flow(res).resume();
        };
        res.on('data', (d: Buffer) => {
          if (failed) return;
          pending += d.length;
          if (pending > HIGH_WATER) flow(res).pause();
          const wait = Math.max(this.o.global.take(d.length), this.o.bucket.take(d.length));
          if (wait > 0) {
            limitedUntil = Date.now() + wait;
            flow(res).pause();
            setTimeout(maybeResume, wait);
          }
          chain = chain.then(async () => {
            if (failed) return;
            await file.write(d, 0, d.length, null);
            pending -= d.length;
            bytes += d.length;
            this.inflight.set(key, bytes);
            this.meter.add(d.length);
            this.host.progress();
            maybeResume();
            if (ended && pending === 0) finish();
          }).catch(fail);
        });
        const finish = () => {
          signal.removeEventListener('abort', onAbort);
          if (!failed) resolve();
        };
        res.on('end', () => {
          ended = true;
          void chain.then(() => {
            if (pending === 0) finish();
          });
        });
        res.on('error', (e: Error) => fail(e));
        res.on('aborted', () => fail(new Error('connection lost')));
      });
      await fh.close();
      fh = null;
      if (task.ref.range && bytes !== task.ref.range.length) throw new Error('short segment');
      await rename(part, this.segFile(task.track, task.index));
      this.inflight.delete(key);
      this.doneBytes += bytes;
    } catch (e) {
      this.inflight.delete(key);
      await fh?.close().catch(() => {});
      await rm(part, { force: true });
      throw e;
    }
  }

  /** Each track's segments, in order, into one file. */
  private async joinTracks(signal: AbortSignal): Promise<void> {
    const s = this.state!;
    for (let t = 0; t < s.done.length; t++) {
      const out = createWriteStream(this.trackFile(t));
      let failure: Error | null = null;
      out.on('error', (e) => { failure = e; });
      try {
        for (let i = 0; i < s.done[t]!.length; i++) {
          if (signal.aborted) throw new Stop();
          for await (const chunk of createReadStream(this.segFile(t, i))) {
            if (failure) throw failure;
            if (!out.write(chunk)) await once(out, 'drain');
          }
        }
        if (failure) throw failure;
      } finally {
        await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
      }
    }
    // The joined files are complete: the segments are no longer needed.
    for (const f of await readdir(this.temp)) if (f.endsWith('.seg')) await rm(join(this.temp, f), { force: true });
  }
}

class ConvertError extends Error {}

function isDiskError(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException)?.code;
  return code === 'ENOSPC' || code === 'ENOENT' || code === 'EACCES' || code === 'EROFS' || code === 'EDQUOT';
}

function problemOf(e: unknown): VideoProblem {
  if (e instanceof ConvertError) return 'convert';
  if (e instanceof TrackError) return e.problem === 'unsupported' ? 'server' : e.problem;
  if (e instanceof BlockedError) return 'server';
  if (e instanceof HttpError) return [401, 403, 404, 410].includes(e.status) ? 'expired' : e.status === 0 || e.status === 416 ? 'server' : 'network';
  const code = (e as NodeJS.ErrnoException)?.code;
  if (code === 'ENOSPC' || code === 'EDQUOT') return 'no-space';
  if (code === 'ENOENT' || code === 'EACCES' || code === 'EROFS') return 'no-folder';
  return 'network';
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

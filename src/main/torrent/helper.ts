// The torrent helper: rqbit, a separate program, run only while a torrent needs it.
//
// Its HTTP API listens on 127.0.0.1 only, on a free port picked for each launch, and needs
// a password made for each launch. The password goes to the helper in its environment,
// never on the command line, and never leaves the main process. rqbit is built without
// its web UI; its other network services that TreeBrower does not use are turned off.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { join } from 'node:path';

/** Largest answer read from the helper (a torrent's file list can be long). */
const MAX_RESPONSE = 32 * 1024 * 1024;
/** Restarts allowed in RESTART_WINDOW_MS before the helper counts as failed. */
const MAX_RESTARTS = 3;
const RESTART_WINDOW_MS = 120_000;
const START_TIMEOUT_MS = 15_000;

export interface HelperOptions {
  binary: string;
  /** Where rqbit keeps what it needs for fast resume; null keeps nothing on disk (private). */
  persistence: string | null;
  /** Folder holding the pid file used to stop a helper left behind by a crash. */
  stateDir: string;
  name: string;
  defaultFolder: string;
  upnp: boolean;
  peerLimit: number;
  /** Tests run without DHT and local discovery, against a local tracker. */
  offline: boolean;
  onExit(unexpected: boolean): void;
}

export class HelperError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      const port = typeof a === 'object' && a ? a.port : 0;
      s.close(() => (port ? resolve(port) : reject(new Error('no free port'))));
    });
  });
}

interface PidFile {
  pid: number;
  port: number;
  auth: string;
}

/** Calls the helper's API. Used for the helper started here and for a left-behind one. */
function call(port: number, auth: string, method: string, path: string, body: Uint8Array | string | null, timeoutMs: number): Promise<{ status: number; data: Buffer }> {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : typeof body === 'string' ? Buffer.from(body) : Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          Authorization: `Basic ${Buffer.from(auth).toString('base64')}`,
          // Text bodies are JSON (limits); bytes are a magnet link or a .torrent file.
          ...(payload ? { 'Content-Type': typeof body === 'string' ? 'application/json' : 'application/octet-stream', 'Content-Length': payload.length } : {}),
        },
        timeout: timeoutMs,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > MAX_RESPONSE) req.destroy(new Error('answer too large'));
          else chunks.push(c);
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, data: Buffer.concat(chunks) }));
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('the torrent helper did not answer in time')));
    req.on('error', reject);
    req.end(payload ?? undefined);
  });
}

export class Helper {
  private child: ChildProcess | null = null;
  private port = 0;
  private auth = '';
  private starting: Promise<void> | null = null;
  private stopping = false;
  private readonly restarts: number[] = [];
  readonly opts: HelperOptions;
  failed = false;

  constructor(opts: HelperOptions) {
    this.opts = opts;
  }

  get running(): boolean {
    return !!this.child && !this.starting;
  }

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  /** The port, for the web session filter that keeps websites away from it. */
  get apiPort(): number {
    return this.child ? this.port : 0;
  }

  private get pidPath(): string {
    return join(this.opts.stateDir, `${this.opts.name}.pid.json`);
  }

  /**
   * Stops a helper left running by a TreeBrower that crashed. It is only stopped if it
   * answers on its recorded port with its recorded password, so no other program with a
   * reused process id is touched.
   */
  static async stopLeftBehind(stateDir: string, name: string): Promise<void> {
    const path = join(stateDir, `${name}.pid.json`);
    let p: PidFile;
    try {
      p = JSON.parse(readFileSync(path, 'utf8')) as PidFile;
    } catch {
      return;
    }
    rmSync(path, { force: true });
    if (!Number.isSafeInteger(p.pid) || !Number.isSafeInteger(p.port) || typeof p.auth !== 'string') return;
    try {
      const r = await call(p.port, p.auth, 'GET', '/', null, 2000);
      if (r.status === 200) process.kill(p.pid);
    } catch {
      /* nothing answers: nothing left running */
    }
  }

  start(): Promise<void> {
    if (this.child && !this.starting) return Promise.resolve();
    this.starting ??= this.launch().finally(() => (this.starting = null));
    return this.starting;
  }

  private async launch(): Promise<void> {
    const o = this.opts;
    this.stopping = false;
    this.port = await freePort();
    this.auth = `tb:${randomBytes(24).toString('base64url')}`;
    // The peer port is free when chosen, so two helpers (normal and private) never clash.
    const peerPort = await freePort();
    const args = [
      '-v', 'error', '--http-api-listen-addr', `127.0.0.1:${this.port}`, '--listen-port', String(peerPort),
      '--peer-limit', String(o.peerLimit), '--disable-dht-persistence',
    ];
    if (!o.upnp || o.offline) args.push('--disable-upnp-port-forward');
    if (o.offline) args.push('--disable-dht', '--disable-lsd');
    args.push('server', 'start');
    if (o.persistence) {
      mkdirSync(o.persistence, { recursive: true });
      args.push('--persistence-location', o.persistence);
      // Fast resume trusts rqbit's record of the pieces it has, which it writes every
      // 16 MiB and when it stops cleanly. On Windows it cannot be stopped cleanly (there are
      // no signals; stopping it ends it at once), so the record can be behind and pieces
      // would be downloaded again. There rqbit checks the files on disk at start instead.
      if (process.platform !== 'win32') args.push('--fastresume');
    } else {
      args.push('--disable-persistence');
    }
    args.push(o.defaultFolder);
    const env: NodeJS.ProcessEnv = { ...process.env, RQBIT_HTTP_BASIC_AUTH_USERPASS: this.auth };
    // Nothing from TreeBrower's own environment that could change how rqbit behaves.
    for (const k of Object.keys(env)) if (k.startsWith('RQBIT_') && k !== 'RQBIT_HTTP_BASIC_AUTH_USERPASS') delete env[k];
    delete env.RUST_LOG;
    const child = spawn(o.binary, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    // rqbit logs to both; only the end is kept, for the error message.
    let stderr = '';
    const keep = (c: Buffer) => {
      stderr = (stderr + c.toString()).slice(-4000);
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    const exited = new Promise<never>((_r, reject) => {
      child.once('error', (e) => reject(e));
      child.once('exit', (code) => reject(new Error(`the torrent helper stopped (code ${code}) ${stderr.replace(/\x1b\[[0-9;]*m/g, '').trim().slice(-300)}`)));
    });
    exited.catch(() => {});
    child.once('exit', () => {
      if (this.child !== child) return;
      this.child = null;
      rmSync(this.pidPath, { force: true });
      const unexpected = !this.stopping;
      this.opts.onExit(unexpected);
    });
    try {
      mkdirSync(o.stateDir, { recursive: true });
      writeFileSync(this.pidPath, JSON.stringify({ pid: child.pid ?? 0, port: this.port, auth: this.auth } satisfies PidFile), { mode: 0o600 });
    } catch {
      /* the next start cannot clean up after a crash; nothing else depends on it */
    }
    const deadline = Date.now() + START_TIMEOUT_MS;
    for (;;) {
      try {
        const r = await Promise.race([call(this.port, this.auth, 'GET', '/', null, 1000), exited]);
        if (r.status === 200) return;
        if (r.status === 401) throw new Error('the torrent helper refused its password');
      } catch (e) {
        if (!this.child || this.child !== child) throw e;
        if (e instanceof Error && /refused its password|stopped/.test(e.message)) {
          this.kill();
          throw e;
        }
      }
      if (Date.now() > deadline) {
        this.kill();
        throw new Error('the torrent helper did not start');
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /** Records a crash; false once it crashed too often to try again on its own. */
  mayRestart(): boolean {
    const now = Date.now();
    while (this.restarts.length && now - this.restarts[0]! > RESTART_WINDOW_MS) this.restarts.shift();
    if (this.restarts.length >= MAX_RESTARTS) {
      this.failed = true;
      return false;
    }
    this.restarts.push(now);
    return true;
  }

  /** The delay before the next restart: 1, 3, then 9 seconds. */
  restartDelay(): number {
    return 1000 * 3 ** Math.max(0, this.restarts.length - 1);
  }

  resetFailures(): void {
    this.restarts.length = 0;
    this.failed = false;
  }

  /** Stops the helper now. Synchronous, so it also works while TreeBrower quits. */
  kill(): void {
    const c = this.child;
    if (!c) return;
    this.stopping = true;
    try {
      c.kill();
    } catch {
      /* already gone */
    }
    this.child = null;
    rmSync(this.pidPath, { force: true });
  }

  async request(method: string, path: string, body: Uint8Array | string | null = null, timeoutMs = 15_000): Promise<Buffer> {
    await this.start();
    const r = await call(this.port, this.auth, method, path, body, timeoutMs);
    if (r.status < 200 || r.status >= 300) {
      let msg = r.data.toString('utf8').slice(0, 500);
      try {
        const j = JSON.parse(msg) as { human_readable?: string; error_kind?: string };
        msg = j.human_readable ?? msg;
      } catch {
        /* plain text */
      }
      throw new HelperError(msg || `HTTP ${r.status}`, r.status);
    }
    return r.data;
  }

  async json<T>(method: string, path: string, body: Uint8Array | string | null = null, timeoutMs?: number): Promise<T> {
    const data = await this.request(method, path, body, timeoutMs);
    return JSON.parse(data.toString('utf8')) as T;
  }
}

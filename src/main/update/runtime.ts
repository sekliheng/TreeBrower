// App update network code: the release check, the installer download and its verification.
// Built as its own file (dist/main/app-update.js) and loaded by the update controller only
// when a check runs, so it costs nothing at startup.
//
// Requests go through a separate in-memory session with no cookies, cache or website data,
// and carry no user data and no token: the GitHub API is called anonymously.
import { net, type Session } from 'electron';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, type WriteStream } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import {
  UpdateError, chooseInstaller, isOfferable, parseRelease, RELEASES_PAGE_URL,
  type Choice, type Release, type SystemInfo, type UrlPolicy,
} from '../../shared/update.ts';

export interface RuntimeConfig {
  session: Session;
  apiUrl: string;
  policy: UrlPolicy;
  current: string;
  system: SystemInfo;
}

const CHECK_TIMEOUT_MS = 15_000;
const MAX_API_BYTES = 2 * 1024 * 1024;
/** A download that receives nothing for this long has failed. */
const STALL_TIMEOUT_MS = 60_000;
const MAX_REDIRECTS = 5;

export interface CheckResult {
  release: Release;
  /** Set when the release is newer than the running version. */
  offer: Choice | null;
}

function offline(detail: string): UpdateError {
  return new UpdateError('offline', `TreeBrower could not reach GitHub. Check your internet connection. (${detail})`);
}

/** Asks the GitHub API for the latest release. */
export async function checkLatest(cfg: RuntimeConfig): Promise<CheckResult> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CHECK_TIMEOUT_MS);
  let res: Response;
  try {
    res = await cfg.session.fetch(cfg.apiUrl, {
      signal: ctrl.signal,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
    });
  } catch (e) {
    clearTimeout(timer);
    throw offline(ctrl.signal.aborted ? 'no answer within 15 seconds' : String(e instanceof Error ? e.message : e));
  }
  try {
    if (res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')) {
      const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000;
      const when = Number.isFinite(reset) && reset > Date.now()
        ? ` Try again after ${new Date(reset).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}.`
        : ' Try again in an hour.';
      throw new UpdateError('rate-limit', `GitHub limits how often it can be asked for updates, and that limit has been reached for now.${when}`);
    }
    if (res.status === 404) throw new UpdateError('bad-response', 'GitHub has no published TreeBrower release.');
    if (!res.ok) throw new UpdateError('bad-response', `GitHub answered with an error (HTTP ${res.status}).`);
    if (Number(res.headers.get('content-length') || 0) > MAX_API_BYTES) throw new UpdateError('bad-response', 'GitHub sent an answer that is too large.');
    let text: string;
    try {
      text = await res.text();
    } catch (e) {
      throw offline(ctrl.signal.aborted ? 'no answer within 15 seconds' : String(e instanceof Error ? e.message : e));
    }
    if (text.length > MAX_API_BYTES) throw new UpdateError('bad-response', 'GitHub sent an answer that is too large.');
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new UpdateError('bad-response', 'GitHub sent an answer that is not valid JSON.');
    }
    const release = parseRelease(json);
    if (!isOfferable(release, cfg.current)) return { release, offer: null };
    return { release, offer: chooseInstaller(release, cfg.system, cfg.policy) };
  } finally {
    clearTimeout(timer);
  }
}

export interface DownloadProgress {
  received: number;
  total: number;
}

/**
 * Streams the installer to dir, hashing as it goes, and only then renames it into place.
 * Rejects with an UpdateError; a partial or wrong file is always deleted.
 */
export function downloadInstaller(
  cfg: RuntimeConfig,
  choice: Choice,
  dir: string,
  onProgress: (p: DownloadProgress) => void,
  signal: AbortSignal,
): Promise<string> {
  const { asset, sha256 } = choice;
  const final = join(dir, asset.name);
  const part = `${final}.part`;
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let out: WriteStream | null = null;
    let received = 0;
    let redirects = 0;
    let stall: ReturnType<typeof setTimeout> | null = null;
    const hash = createHash('sha256');
    const req = net.request({
      url: asset.url,
      session: cfg.session,
      redirect: 'manual',
      credentials: 'omit',
      useSessionCookies: false,
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    });
    req.setHeader('accept', 'application/octet-stream');

    const fail = (err: UpdateError) => {
      if (settled) return;
      settled = true;
      if (stall) clearTimeout(stall);
      signal.removeEventListener('abort', onAbort);
      try {
        req.abort();
      } catch {
        /* already finished */
      }
      const cleanup = () => void rm(part, { force: true }).finally(() => reject(err));
      if (out && !out.closed) {
        out.once('close', cleanup);
        out.destroy();
      } else {
        cleanup();
      }
    };
    const armStall = () => {
      if (stall) clearTimeout(stall);
      stall = setTimeout(() => fail(new UpdateError('download', 'The download stopped: no data arrived for a minute.')), STALL_TIMEOUT_MS);
    };
    const onAbort = () => fail(new UpdateError('cancelled', 'Download cancelled.'));
    signal.addEventListener('abort', onAbort);
    if (signal.aborted) return onAbort();

    req.on('redirect', (_status, _method, redirectUrl) => {
      let ok = false;
      try {
        ok = ++redirects <= MAX_REDIRECTS && cfg.policy.redirectOk(new URL(redirectUrl));
      } catch {
        ok = false;
      }
      if (!ok) return fail(new UpdateError('download', 'The download was sent to a server that is not GitHub, so it was stopped.'));
      req.followRedirect();
    });
    req.on('response', (res) => {
      if (res.statusCode !== 200) return fail(new UpdateError('download', `The download failed (HTTP ${res.statusCode}).`));
      const len = Number(res.headers['content-length'] ?? NaN);
      if (Number.isFinite(len) && len !== asset.size) {
        return fail(new UpdateError('verify', `The file on GitHub is ${len} bytes, but the release says ${asset.size}. It was deleted and not opened.`));
      }
      out = createWriteStream(part, { flags: 'w', mode: 0o600 });
      out.on('error', (e) => fail(new UpdateError('download', `The update could not be saved: ${e.message}`)));
      // Electron's IncomingMessage is a Node readable stream at run time; its types omit pause/resume.
      const stream = res as unknown as NodeJS.ReadableStream;
      let lastReport = 0;
      armStall();
      res.on('data', (chunk: Buffer) => {
        if (settled) return;
        armStall();
        received += chunk.length;
        if (received > asset.size) {
          return fail(new UpdateError('verify', `The download is larger than the ${asset.size} bytes the release lists. It was deleted and not opened.`));
        }
        hash.update(chunk);
        if (!out!.write(chunk)) {
          stream.pause();
          out!.once('drain', () => stream.resume());
        }
        const now = Date.now();
        if (now - lastReport >= 250) {
          lastReport = now;
          onProgress({ received, total: asset.size });
        }
      });
      res.on('aborted', () => fail(new UpdateError('download', 'The connection to GitHub was lost during the download.')));
      res.on('error', (e: Error) => fail(new UpdateError('download', `The download failed: ${e.message}`)));
      res.on('end', () => {
        if (settled) return;
        if (stall) clearTimeout(stall);
        out!.end(async () => {
          if (settled) return;
          if (received !== asset.size) {
            return fail(new UpdateError('verify', `The download has ${received} bytes, but the release lists ${asset.size}. It was deleted and not opened.`));
          }
          if (hash.digest('hex') !== sha256) {
            return fail(new UpdateError('verify', 'The download does not match the SHA-256 checksum GitHub lists for it. It was deleted and not opened.'));
          }
          try {
            await rename(part, final);
            await markDownloaded(final, asset.url);
          } catch (e) {
            await rm(final, { force: true });
            return fail(new UpdateError('download', `The update could not be saved: ${e instanceof Error ? e.message : e}`));
          }
          settled = true;
          signal.removeEventListener('abort', onAbort);
          onProgress({ received, total: asset.size });
          resolve(final);
        });
      });
    });
    req.on('error', (e) => fail(new UpdateError('download', `The download failed: ${e.message}`)));
    req.end();
  });
}

/** Hashes a saved installer again, right before it is opened. Deletes it if it changed. */
export async function verifyFile(path: string, size: number, sha256: string): Promise<void> {
  const hash = createHash('sha256');
  let n = 0;
  try {
    for await (const chunk of createReadStream(path)) {
      n += (chunk as Buffer).length;
      if (n > size) break;
      hash.update(chunk as Buffer);
    }
  } catch {
    throw new UpdateError('verify', 'The downloaded update is missing. Download it again.');
  }
  if (n !== size || hash.digest('hex') !== sha256) {
    await rm(path, { force: true });
    throw new UpdateError('verify', 'The downloaded update changed after it was verified. It was deleted and not opened.');
  }
}

/**
 * Marks the file as downloaded from the internet, the way browsers do, so macOS Gatekeeper
 * and Windows SmartScreen check it when it is opened. Never removes such a mark.
 */
function markDownloaded(path: string, url: string): Promise<void> {
  if (process.platform === 'darwin') {
    const value = `0081;${Math.floor(Date.now() / 1000).toString(16)};TreeBrower;`;
    return new Promise((resolve, reject) => {
      execFile('/usr/bin/xattr', ['-w', 'com.apple.quarantine', value, path], (err) => (err ? reject(err) : resolve()));
    });
  }
  if (process.platform === 'win32') {
    const zone = `[ZoneTransfer]\r\nZoneId=3\r\nReferrerUrl=${RELEASES_PAGE_URL}\r\nHostUrl=${url}\r\n`;
    return writeFile(`${path}:Zone.Identifier`, zone);
  }
  return Promise.resolve();
}

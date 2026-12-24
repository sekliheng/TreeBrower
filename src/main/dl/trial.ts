// The trial request: one range request run next to Chromium's own download, to see whether
// a second connection makes this download faster before switching it to parts.
// Its bytes go to a scratch file, so they are not wasted if the switch happens.
import { net, type Session } from 'electron';
import { open } from 'node:fs/promises';
import { checkPartResponse, ifRangeOf, referrerFor, type PartCheck, type Validator } from './ranges.ts';
import { flow } from './flow.ts';

export interface TrialResult {
  check: PartCheck;
  /** Bytes written to `file`, which hold the file from `start` on. */
  bytes: number;
  /** What went wrong when `check` is not 'ok' (for the tests and for debugging). */
  reason: string;
}

export interface TrialOptions {
  session: Session;
  url: string;
  pageUrl: string;
  cookies: boolean;
  start: number;
  total: number;
  validator: Validator;
  file: string;
  /** How long the trial measures, from the moment its response arrives. */
  ms: number;
  /**
   * How long to wait for the response. It can be late when the server is slow to answer
   * or when the browser already uses all its connections to that server; that wait is not
   * part of the measurement.
   */
  headerMs: number;
  /** Called when the measurement starts (a good response arrived). */
  onStart: () => void;
  /** Ends the trial early (the Chromium download finished, or the user acted). */
  signal: AbortSignal;
}

export async function runTrial(o: TrialOptions): Promise<TrialResult> {
  const fh = await open(o.file, 'w');
  let bytes = 0;
  let writing = Promise.resolve();
  let check: PartCheck = 'error';
  let reason = 'no response in time';
  try {
    await new Promise<void>((resolve) => {
      const req = net.request({
        url: o.url, session: o.session, credentials: o.cookies ? 'include' : 'omit', useSessionCookies: o.cookies, redirect: 'manual', cache: 'no-store',
      });
      let done = false;
      const end = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        o.signal.removeEventListener('abort', end);
        try {
          req.abort();
        } catch {
          /* finished */
        }
        resolve();
      };
      let timer = setTimeout(end, o.headerMs);
      o.signal.addEventListener('abort', end);
      req.setHeader('Range', `bytes=${o.start}-${o.total - 1}`);
      const ifRange = ifRangeOf(o.validator);
      if (ifRange) req.setHeader('If-Range', ifRange);
      req.setHeader('Accept-Encoding', 'identity');
      const ref = o.cookies ? referrerFor(o.pageUrl, o.url) : '';
      if (ref) req.setHeader('Referer', ref);
      // A redirect here means the address is not the file itself: no trial.
      req.on('redirect', () => {
        check = 'error';
        reason = 'redirected';
        end();
      });
      req.on('response', (res) => {
        check = checkPartResponse(res.statusCode, res.headers, { start: o.start, end: o.total - 1, total: o.total, validator: o.validator });
        reason = check === 'ok' ? '' : `status ${res.statusCode}`;
        if (check !== 'ok') {
          end();
          return;
        }
        clearTimeout(timer);
        timer = setTimeout(end, o.ms);
        o.onStart();
        let pending = 0;
        res.on('data', (chunk: Buffer) => {
          if (done) return;
          const at = bytes + pending;
          pending += chunk.length;
          if (pending > 1024 * 1024) flow(res).pause();
          writing = writing.then(async () => {
            await fh.write(chunk, 0, chunk.length, at);
            bytes += chunk.length;
            pending -= chunk.length;
            if (pending < 256 * 1024 && !done) flow(res).resume();
          });
        });
        res.on('end', end);
        res.on('error', end);
      });
      req.on('error', (e) => {
        if (check !== 'ok') reason = `request failed: ${e.message}`;
        end();
      });
      req.end();
    });
    await writing;
  } catch (e) {
    check = 'error';
    reason = `writing: ${e instanceof Error ? e.message : String(e)}`;
  } finally {
    await fh.close().catch(() => {});
  }
  return { check, bytes, reason };
}

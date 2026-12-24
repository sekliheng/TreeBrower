// HTTP for video downloads: playlists and segments, in the page's own session.
// - Cookies go only to the page's own site; after a redirect to another site the request
//   is sent again there without cookies or Referer.
// - A public page can never make TreeBrower fetch from the local network (mayFetchFor).
// - Only http and https, at most 10 redirects.
import { net, type ClientRequest, type IncomingMessage, type Session } from 'electron';
import { referrerFor, sameSite } from './ranges.ts';
import { mayFetchFor } from '../../shared/video.ts';

export class HttpError extends Error {
  readonly status: number;
  readonly retryAfter: string;
  constructor(status: number, retryAfter = '') {
    super(`HTTP ${status}`);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export class BlockedError extends Error {}

export interface OpenOptions {
  session: Session;
  url: string;
  pageUrl: string;
  range?: { offset: number; length: number } | null;
  signal?: AbortSignal;
}

export interface Opened {
  req: ClientRequest;
  res: IncomingMessage;
  url: string;
}

/** Sends a GET and resolves with the response once its headers arrive (2xx only). */
export function openStream(o: OpenOptions): Promise<Opened> {
  return new Promise((resolve, reject) => {
    let url = o.url;
    let hops = 0;
    let current: ClientRequest | null = null;
    let done = false;
    const fail = (e: Error) => {
      if (done) return;
      done = true;
      current?.abort();
      reject(e);
    };
    const onAbort = () => fail(new Error('aborted'));
    if (o.signal?.aborted) return onAbort();
    o.signal?.addEventListener('abort', onAbort, { once: true });
    const attempt = () => {
      if (!mayFetchFor(o.pageUrl, url)) return fail(new BlockedError('local address'));
      const cookies = sameSite(url, o.pageUrl);
      const req = net.request({ url, session: o.session, credentials: cookies ? 'include' : 'omit', useSessionCookies: cookies, redirect: 'manual', cache: 'no-store' });
      current = req;
      if (o.range) req.setHeader('Range', `bytes=${o.range.offset}-${o.range.offset + o.range.length - 1}`);
      const ref = cookies ? referrerFor(o.pageUrl, url) : '';
      if (ref) req.setHeader('Referer', ref);
      req.on('redirect', (_s, _m, to) => {
        if (done || current !== req) return;
        if (!/^https?:/i.test(to) || ++hops > 10) return fail(new HttpError(0));
        if (sameSite(url, to) && mayFetchFor(o.pageUrl, to)) {
          url = to;
          req.followRedirect();
          return;
        }
        req.abort();
        url = to;
        attempt();
      });
      req.on('response', (res) => {
        if (done || current !== req) return;
        if (res.statusCode < 200 || res.statusCode > 299) {
          const ra = res.headers['retry-after'];
          fail(new HttpError(res.statusCode, Array.isArray(ra) ? ra[0] ?? '' : ra ?? ''));
          return;
        }
        done = true;
        o.signal?.removeEventListener('abort', onAbort);
        resolve({ req, res, url });
      });
      req.on('error', (e) => fail(e));
      req.end();
    };
    attempt();
  });
}

/** A playlist or manifest as text, at most `limit` bytes, within `timeoutMs`. */
export async function fetchText(session: Session, url: string, pageUrl: string, limit: number, timeoutMs = 15_000, signal?: AbortSignal): Promise<{ text: string; url: string }> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  const relay = () => ctl.abort();
  signal?.addEventListener('abort', relay, { once: true });
  try {
    const { res, req, url: finalUrl } = await openStream({ session, url, pageUrl, signal: ctl.signal });
    const chunks: Buffer[] = [];
    let size = 0;
    await new Promise<void>((resolve, reject) => {
      ctl.signal.addEventListener('abort', () => {
        req.abort();
        reject(new Error('timeout'));
      }, { once: true });
      res.on('data', (d: Buffer) => {
        size += d.length;
        if (size > limit) {
          req.abort();
          reject(new Error('too large'));
          return;
        }
        chunks.push(d);
      });
      res.on('end', () => resolve());
      res.on('error', (e: Error) => reject(e));
    });
    return { text: Buffer.concat(chunks).toString('utf8'), url: finalUrl };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', relay);
  }
}

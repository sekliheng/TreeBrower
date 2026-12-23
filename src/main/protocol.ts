// The treebrower:// scheme for the browser UI and internal pages. It exists only in the
// internal session, so websites cannot load or navigate to it.
import { protocol, type Session } from 'electron';
import { readFile } from 'node:fs/promises';
import { join, normalize, sep } from 'node:path';
import { RENDERER_DIR } from './env.ts';

export const SCHEME = 'treebrower';

/** Hosts and the HTML file each serves. */
const PAGES: Record<string, string> = {
  ui: 'ui/index.html',
  overlay: 'overlay/overlay.html',
  newtab: 'pages/newtab.html',
  history: 'pages/history.html',
  bookmarks: 'pages/bookmarks.html',
  downloads: 'pages/downloads.html',
  settings: 'pages/settings.html',
  error: 'pages/error.html',
};

/** Assets each host may load: its own folder plus the shared folder. */
const ASSET_DIRS: Record<string, string[]> = {
  ui: ['ui', 'shared'],
  overlay: ['overlay', 'shared'],
  newtab: ['pages', 'shared'],
  history: ['pages', 'shared'],
  bookmarks: ['pages', 'shared'],
  downloads: ['pages', 'shared'],
  settings: ['pages', 'shared'],
  error: ['pages', 'shared'],
};

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

export const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'none'",
  "connect-src 'none'",
  "media-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

const SECURITY_HEADERS = {
  'Content-Security-Policy': CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), notifications=()',
  'Cache-Control': 'no-store',
};

/** Must run before app `ready`. */
export function registerSchemePrivileges(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false, stream: false } },
  ]);
}

const cache = new Map<string, Buffer>();

function notFound(): Response {
  return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
}

/** Map a request URL to a file inside the renderer folder, or null. */
export function resolveInternalPath(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== `${SCHEME}:`) return null;
  const host = u.hostname;
  const page = PAGES[host];
  if (!page) return null;
  if (u.pathname === '/' || u.pathname === '') return join(RENDERER_DIR, page);
  const rel = normalize(decodeURIComponent(u.pathname).replace(/^\/+/, ''));
  if (rel.startsWith('..') || rel.includes(`..${sep}`) || rel.includes('\0')) return null;
  const top = rel.split(/[\\/]/)[0]!;
  if (!ASSET_DIRS[host]!.includes(top)) return null;
  const full = join(RENDERER_DIR, rel);
  if (!full.startsWith(RENDERER_DIR + sep)) return null;
  return full;
}

export function installInternalProtocol(ses: Session): void {
  ses.protocol.handle(SCHEME, async (request) => {
    if (request.method !== 'GET') return notFound();
    const file = resolveInternalPath(request.url);
    if (!file) return notFound();
    const ext = file.slice(file.lastIndexOf('.'));
    const type = MIME[ext];
    if (!type) return notFound();
    let body = cache.get(file);
    if (!body) {
      try {
        body = await readFile(file);
      } catch {
        return notFound();
      }
      if (body.length < 512 * 1024) cache.set(file, body);
    }
    return new Response(new Uint8Array(body), { status: 200, headers: { 'Content-Type': type, ...SECURITY_HEADERS } });
  });
}

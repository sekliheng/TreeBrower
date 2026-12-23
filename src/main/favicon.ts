// Favicons are turned into small data: URLs, so the browser UI and the new tab page never
// make network requests of their own to show them.
import type { Session } from 'electron';

const MAX_BYTES = 48 * 1024;
const OK_TYPES = /^image\/(png|x-icon|vnd\.microsoft\.icon|gif|jpeg|webp|svg\+xml|avif|bmp)$/i;

export async function fetchFavicon(ses: Session, candidates: string[]): Promise<string | null> {
  for (const url of candidates.slice(0, 3)) {
    if (url.startsWith('data:image/')) {
      if (url.length <= MAX_BYTES * 1.4) return url;
      continue;
    }
    if (!/^https?:\/\//i.test(url)) continue;
    try {
      const res = await ses.fetch(url, {
        signal: AbortSignal.timeout(5000),
        credentials: 'omit',
        redirect: 'follow',
        cache: 'force-cache',
        referrerPolicy: 'no-referrer',
      } as RequestInit);
      if (!res.ok) continue;
      const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim();
      if (!OK_TYPES.test(type)) continue;
      const len = Number(res.headers.get('content-length') ?? 0);
      if (len > MAX_BYTES) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0 || buf.length > MAX_BYTES) continue;
      return `data:${type.toLowerCase()};base64,${buf.toString('base64')}`;
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

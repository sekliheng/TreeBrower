// Video downloads: what counts as a downloadable video, the sites that forbid downloading,
// and parsers for HLS playlists and DASH manifests. Pure functions, no Electron.
import { siteOfUrl } from './site.ts';

export type MediaKind = 'file' | 'hls' | 'dash';

const FILE_TYPES = ['video/mp4', 'video/webm', 'video/quicktime', 'video/x-matroska', 'video/x-m4v', 'video/ogg'];
const HLS_TYPES = ['application/vnd.apple.mpegurl', 'application/x-mpegurl', 'audio/mpegurl', 'audio/x-mpegurl'];
const DASH_TYPES = ['application/dash+xml'];

/** What a response is, from its content type and address: a video file, a playlist, or neither. */
export function mediaKindOf(url: string, contentType: string): MediaKind | null {
  const type = contentType.split(';')[0]!.trim().toLowerCase();
  let path = '';
  try {
    path = new URL(url).pathname.toLowerCase();
  } catch {
    return null;
  }
  if (HLS_TYPES.includes(type) || path.endsWith('.m3u8')) return 'hls';
  if (DASH_TYPES.includes(type) || path.endsWith('.mpd')) return 'dash';
  // Segments of a stream are not videos of their own.
  if (/\.(ts|m4s|m4v?f|cmfv|cmfa|aac)$/.test(path) || type === 'video/mp2t' || type === 'video/iso.segment') return null;
  if (FILE_TYPES.includes(type) || (type === '' || type === 'application/octet-stream' || type === 'binary/octet-stream') && /\.(mp4|webm|mov|mkv|m4v|ogv)$/.test(path)) return 'file';
  return null;
}

/**
 * Services whose terms forbid downloading their videos, with the hosts of their players and
 * video servers (so their embedded players are covered too). One list, kept small and clear.
 */
export const VIDEO_DOWNLOAD_BLOCKED: readonly { name: string; sites: readonly string[] }[] = [
  { name: 'YouTube', sites: ['youtube.com', 'youtu.be', 'youtube-nocookie.com', 'googlevideo.com', 'ytimg.com'] },
  { name: 'Netflix', sites: ['netflix.com', 'nflxvideo.net', 'nflxso.net', 'nflximg.net'] },
  { name: 'Spotify', sites: ['spotify.com', 'scdn.co', 'spotifycdn.com'] },
  { name: 'Disney+', sites: ['disneyplus.com', 'dssott.com', 'bamgrid.com'] },
  { name: 'Prime Video', sites: ['primevideo.com', 'aiv-cdn.net', 'aiv-delivery.net'] },
  { name: 'Hulu', sites: ['hulu.com', 'hulustream.com'] },
  { name: 'Max', sites: ['max.com', 'hbomax.com'] },
  { name: 'Apple TV+', sites: ['tv.apple.com'] },
  { name: 'Twitch', sites: ['twitch.tv', 'ttvnw.net', 'jtvnw.net'] },
  { name: 'TikTok', sites: ['tiktok.com', 'tiktokcdn.com', 'tiktokv.com'] },
];

/** The blocked service any of these addresses belongs to, or null. */
export function blockedServiceOf(urls: readonly string[]): string | null {
  for (const url of urls) {
    let host = '';
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      continue;
    }
    const site = siteOfUrl(url);
    for (const s of VIDEO_DOWNLOAD_BLOCKED) {
      if (s.sites.some((d) => d === site || host === d || host.endsWith(`.${d}`))) return s.name;
    }
  }
  return null;
}

/** localhost, private, link-local and loopback addresses: not reachable for public pages. */
export function isLocalHost(hostname: string): boolean {
  let h = hostname.toLowerCase().replace(/\.$/, '');
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h === '0.0.0.0') return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 127 || a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  if (h.includes(':')) {
    if (h === '::1' || h === '::') return true;
    if (/^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h)) return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
    if (mapped) return isLocalHost(mapped[1]!);
  }
  return false;
}

/** A public page may not make TreeBrower fetch from the local network. */
export function mayFetchFor(pageUrl: string, url: string): boolean {
  let target: URL;
  let page: URL;
  try {
    target = new URL(url);
    page = new URL(pageUrl);
  } catch {
    return false;
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return false;
  return isLocalHost(page.hostname) || !isLocalHost(target.hostname);
}

// ------------------------------------------------------------------ HLS

export interface ByteRange {
  offset: number;
  length: number;
}

export interface SegmentRef {
  url: string;
  range: ByteRange | null;
}

export interface HlsVariant {
  url: string;
  bandwidth: number;
  width: number;
  height: number;
  codecs: string;
  audioGroup: string;
}

export interface HlsRendition {
  group: string;
  name: string;
  language: string;
  url: string;
  isDefault: boolean;
}

export interface HlsMaster {
  variants: HlsVariant[];
  audio: HlsRendition[];
  /** #EXT-X-SESSION-KEY: the media is encrypted. */
  encrypted: boolean;
}

export interface HlsMedia {
  init: SegmentRef | null;
  segments: (SegmentRef & { duration: number })[];
  duration: number;
  /** AES or DRM keys (any #EXT-X-KEY other than METHOD=NONE). */
  encrypted: boolean;
  /** Still growing: no #EXT-X-ENDLIST and not a VOD playlist. */
  live: boolean;
  /** Different encodings joined (#EXT-X-DISCONTINUITY), such as inserted ads. */
  discontinuous: boolean;
}

export const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;
export const MAX_SEGMENTS = 20_000;

/** Attributes of an HLS tag: KEY=VALUE,KEY="quoted, value". */
export function hlsAttributes(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out[m[1]!] = m[3] ?? m[2]!;
  return out;
}

function resolve(ref: string, base: string): string | null {
  try {
    const u = new URL(ref, base);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

function parseRange(v: string, nextOffset: number): ByteRange | null {
  const m = /^(\d+)(?:@(\d+))?$/.exec(v.trim());
  if (!m) return null;
  return { length: Number(m[1]), offset: m[2] !== undefined ? Number(m[2]) : nextOffset };
}

export type HlsPlaylist = { type: 'master'; master: HlsMaster } | { type: 'media'; media: HlsMedia };

/** Parses an HLS playlist; throws if it is not one or is too large. */
export function parseHls(text: string, baseUrl: string): HlsPlaylist {
  if (text.length > MAX_PLAYLIST_BYTES) throw new Error('playlist too large');
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  if (lines[0]?.replace(/^\uFEFF/, '') !== '#EXTM3U') throw new Error('not an HLS playlist');
  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) {
    const variants: HlsVariant[] = [];
    const audio: HlsRendition[] = [];
    let encrypted = false;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i]!;
      if (l.startsWith('#EXT-X-SESSION-KEY')) {
        if ((hlsAttributes(l.slice(l.indexOf(':') + 1)).METHOD ?? 'NONE') !== 'NONE') encrypted = true;
      } else if (l.startsWith('#EXT-X-MEDIA:')) {
        const a = hlsAttributes(l.slice(13));
        if (a.TYPE === 'AUDIO' && a.URI) {
          const url = resolve(a.URI, baseUrl);
          if (url) audio.push({ group: a['GROUP-ID'] ?? '', name: a.NAME ?? '', language: a.LANGUAGE ?? '', url, isDefault: a.DEFAULT === 'YES' });
        }
      } else if (l.startsWith('#EXT-X-STREAM-INF:')) {
        const a = hlsAttributes(l.slice(18));
        let j = i + 1;
        while (j < lines.length && (lines[j] === '' || lines[j]!.startsWith('#'))) j++;
        const url = lines[j] ? resolve(lines[j]!, baseUrl) : null;
        if (!url) continue;
        const [w, h] = (a.RESOLUTION ?? '').split('x').map(Number);
        variants.push({
          url, bandwidth: Number(a['AVERAGE-BANDWIDTH'] ?? a.BANDWIDTH) || 0, width: w || 0, height: h || 0, codecs: a.CODECS ?? '', audioGroup: a.AUDIO ?? '',
        });
        i = j;
      }
    }
    return { type: 'master', master: { variants, audio, encrypted } };
  }
  const segments: (SegmentRef & { duration: number })[] = [];
  let init: SegmentRef | null = null;
  let encrypted = false;
  let ended = false;
  let vod = false;
  let discontinuous = false;
  let duration = 0;
  let pendingDuration = -1;
  let pendingRange: ByteRange | null = null;
  const nextOffset = new Map<string, number>();
  for (const l of lines) {
    if (l.startsWith('#EXTINF:')) pendingDuration = Number.parseFloat(l.slice(8)) || 0;
    else if (l.startsWith('#EXT-X-BYTERANGE:')) pendingRange = parseRange(l.slice(17), -1);
    else if (l.startsWith('#EXT-X-KEY:')) {
      if ((hlsAttributes(l.slice(11)).METHOD ?? 'NONE') !== 'NONE') encrypted = true;
    } else if (l.startsWith('#EXT-X-MAP:')) {
      const a = hlsAttributes(l.slice(11));
      const url = a.URI ? resolve(a.URI, baseUrl) : null;
      if (url) init = { url, range: a.BYTERANGE ? parseRange(a.BYTERANGE, 0) : null };
    } else if (l === '#EXT-X-ENDLIST') ended = true;
    else if (l.startsWith('#EXT-X-PLAYLIST-TYPE:')) vod = l.slice(21).trim() === 'VOD';
    else if (l === '#EXT-X-DISCONTINUITY') discontinuous = discontinuous || segments.length > 0;
    else if (l && !l.startsWith('#')) {
      const url = resolve(l, baseUrl);
      if (!url || pendingDuration < 0) continue;
      let range: ByteRange | null = null;
      if (pendingRange) {
        const off = pendingRange.offset >= 0 ? pendingRange.offset : nextOffset.get(url) ?? 0;
        range = { offset: off, length: pendingRange.length };
        nextOffset.set(url, off + pendingRange.length);
      }
      segments.push({ url, range, duration: pendingDuration });
      duration += pendingDuration;
      if (segments.length > MAX_SEGMENTS) throw new Error('too many segments');
      pendingDuration = -1;
      pendingRange = null;
    }
  }
  return { type: 'media', media: { init, segments, duration, encrypted, live: !ended && !vod, discontinuous } };
}

// ------------------------------------------------------------------ DASH

interface XNode {
  name: string;
  attrs: Record<string, string>;
  children: XNode[];
  text: string;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** A small XML reader for manifests: elements, attributes and text. Namespace prefixes are dropped. */
export function parseXml(src: string): XNode {
  const root: XNode = { name: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  let i = 0;
  const local = (n: string) => n.slice(n.indexOf(':') + 1);
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt < 0) break;
    if (lt > i) stack.at(-1)!.text += decodeXml(src.slice(i, lt));
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      i = end < 0 ? src.length : end + 3;
      continue;
    }
    if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9);
      stack.at(-1)!.text += src.slice(lt + 9, end < 0 ? src.length : end);
      i = end < 0 ? src.length : end + 3;
      continue;
    }
    if (src.startsWith('<?', lt) || src.startsWith('<!', lt)) {
      const end = src.indexOf('>', lt);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    const gt = src.indexOf('>', lt);
    if (gt < 0) throw new Error('bad XML');
    const body = src.slice(lt + 1, gt);
    i = gt + 1;
    if (body.startsWith('/')) {
      const name = local(body.slice(1).trim());
      while (stack.length > 1 && stack.at(-1)!.name !== name) stack.pop();
      if (stack.length > 1) stack.pop();
      continue;
    }
    const selfClosing = body.endsWith('/');
    const inner = selfClosing ? body.slice(0, -1) : body;
    const nm = /^\s*([^\s/>]+)/.exec(inner);
    if (!nm) throw new Error('bad XML');
    const node: XNode = { name: local(nm[1]!), attrs: {}, children: [], text: '' };
    const re = /([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
    let a: RegExpExecArray | null;
    re.lastIndex = nm[0].length;
    while ((a = re.exec(inner))) node.attrs[local(a[1]!)] = decodeXml(a[3] ?? a[4] ?? '');
    stack.at(-1)!.children.push(node);
    if (!selfClosing) stack.push(node);
    if (stack.length > 64) throw new Error('XML too deep');
  }
  return root;
}

/** ISO 8601 durations as used in manifests (PT1H2M3.5S), in seconds. */
export function isoDuration(s: string | undefined): number {
  if (!s) return 0;
  const m = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(s.trim());
  if (!m) return 0;
  return (Number(m[1] ?? 0) * 86400) + (Number(m[2] ?? 0) * 3600) + (Number(m[3] ?? 0) * 60) + Number(m[4] ?? 0);
}

export interface DashRepresentation {
  id: string;
  type: 'video' | 'audio';
  bandwidth: number;
  width: number;
  height: number;
  codecs: string;
  mimeType: string;
  language: string;
  init: SegmentRef | null;
  segments: SegmentRef[];
}

export interface DashManifest {
  live: boolean;
  /** ContentProtection: DRM. */
  protected: boolean;
  duration: number;
  /** More than one period (for example inserted ads): not joined into one file. */
  multiPeriod: boolean;
  videos: DashRepresentation[];
  audios: DashRepresentation[];
}

const child = (n: XNode, name: string) => n.children.find((c) => c.name === name);
const kids = (n: XNode, name: string) => n.children.filter((c) => c.name === name);

function baseOf(n: XNode, base: string): string {
  const b = child(n, 'BaseURL')?.text.trim();
  return b ? resolve(b, base) ?? base : base;
}

function fillTemplate(t: string, rep: { id: string; bandwidth: number }, number: number, time: number): string {
  return t.replace(/\$(RepresentationID|Number|Bandwidth|Time)(?:%0(\d+)d)?\$|\$\$/g, (_m, key: string | undefined, width: string | undefined) => {
    if (!key) return '$';
    let v = '';
    if (key === 'RepresentationID') return rep.id;
    if (key === 'Number') v = String(number);
    else if (key === 'Bandwidth') v = String(rep.bandwidth);
    else v = String(time);
    return width ? v.padStart(Number(width), '0') : v;
  });
}

function rangeOf(s: string | undefined): ByteRange | null {
  const m = s ? /^(\d+)-(\d+)$/.exec(s.trim()) : null;
  return m ? { offset: Number(m[1]), length: Number(m[2]) - Number(m[1]) + 1 } : null;
}

/** Merged SegmentTemplate attributes from the adaptation set and the representation. */
function templateOf(set: XNode, rep: XNode): { attrs: Record<string, string>; timeline: XNode | undefined } | null {
  const a = child(set, 'SegmentTemplate');
  const r = child(rep, 'SegmentTemplate');
  if (!a && !r) return null;
  return { attrs: { ...a?.attrs, ...r?.attrs }, timeline: child(r ?? a!, 'SegmentTimeline') ?? (a ? child(a, 'SegmentTimeline') : undefined) };
}

/** Parses a DASH manifest; throws if it is not one or is too large. */
export function parseDash(text: string, manifestUrl: string): DashManifest {
  if (text.length > MAX_PLAYLIST_BYTES) throw new Error('manifest too large');
  const mpd = child(parseXml(text), 'MPD');
  if (!mpd) throw new Error('not a DASH manifest');
  const live = mpd.attrs.type === 'dynamic';
  const periods = kids(mpd, 'Period');
  const duration = isoDuration(mpd.attrs.mediaPresentationDuration) || isoDuration(periods[0]?.attrs.duration);
  const out: DashManifest = { live, protected: false, duration, multiPeriod: periods.length > 1, videos: [], audios: [] };
  const period = periods[0];
  if (!period) return out;
  const periodBase = baseOf(period, baseOf(mpd, manifestUrl));
  const periodDuration = isoDuration(period.attrs.duration) || duration;
  for (const set of kids(period, 'AdaptationSet')) {
    const setBase = baseOf(set, periodBase);
    if (kids(set, 'ContentProtection').length > 0) out.protected = true;
    for (const rep of kids(set, 'Representation')) {
      if (kids(rep, 'ContentProtection').length > 0) out.protected = true;
      const mimeType = rep.attrs.mimeType ?? set.attrs.mimeType ?? '';
      const contentType = set.attrs.contentType ?? mimeType.split('/')[0] ?? '';
      const type = contentType === 'video' ? 'video' : contentType === 'audio' ? 'audio' : null;
      if (!type) continue;
      const repBase = baseOf(rep, setBase);
      const r: DashRepresentation = {
        id: rep.attrs.id ?? '', type, bandwidth: Number(rep.attrs.bandwidth) || 0,
        width: Number(rep.attrs.width ?? set.attrs.width) || 0, height: Number(rep.attrs.height ?? set.attrs.height) || 0,
        codecs: rep.attrs.codecs ?? set.attrs.codecs ?? '', mimeType, language: set.attrs.lang ?? '', init: null, segments: [],
      };
      const tpl = templateOf(set, rep);
      const list = child(rep, 'SegmentList') ?? child(set, 'SegmentList');
      if (tpl) {
        const t = tpl.attrs;
        const timescale = Number(t.timescale) || 1;
        const start = t.startNumber !== undefined ? Number(t.startNumber) : 1;
        if (t.initialization) {
          const u = resolve(fillTemplate(t.initialization, r, start, 0), repBase);
          if (u) r.init = { url: u, range: null };
        }
        if (!t.media) continue;
        if (tpl.timeline) {
          let time = 0;
          let n = start;
          const end = periodDuration * timescale;
          for (const s of kids(tpl.timeline, 'S')) {
            if (s.attrs.t !== undefined) time = Number(s.attrs.t);
            const d = Number(s.attrs.d) || 0;
            let repeat = Number(s.attrs.r ?? 0);
            if (repeat < 0) repeat = d > 0 ? Math.ceil((end - time) / d) - 1 : 0;
            for (let k = 0; k <= repeat; k++) {
              const u = resolve(fillTemplate(t.media, r, n, time), repBase);
              if (u) r.segments.push({ url: u, range: null });
              n++;
              time += d;
              if (r.segments.length > MAX_SEGMENTS) throw new Error('too many segments');
            }
          }
        } else {
          const d = Number(t.duration) || 0;
          if (d <= 0 || periodDuration <= 0) continue;
          const count = Math.ceil((periodDuration * timescale) / d - 1e-9);
          if (count > MAX_SEGMENTS) throw new Error('too many segments');
          for (let k = 0; k < count; k++) {
            const u = resolve(fillTemplate(t.media, r, start + k, k * d), repBase);
            if (u) r.segments.push({ url: u, range: null });
          }
        }
      } else if (list) {
        const initNode = child(list, 'Initialization');
        if (initNode) {
          const u = resolve(initNode.attrs.sourceURL ?? '', repBase) ?? repBase;
          r.init = { url: u, range: rangeOf(initNode.attrs.range) };
        }
        for (const s of kids(list, 'SegmentURL')) {
          const u = s.attrs.media ? resolve(s.attrs.media, repBase) : repBase;
          if (u) r.segments.push({ url: u, range: rangeOf(s.attrs.mediaRange) });
          if (r.segments.length > MAX_SEGMENTS) throw new Error('too many segments');
        }
      } else {
        // SegmentBase or just a BaseURL: the representation is one whole file.
        r.segments.push({ url: repBase, range: null });
      }
      (type === 'video' ? out.videos : out.audios).push(r);
    }
  }
  return out;
}

// ------------------------------------------------------------------ names and labels

/** A file name for a video from the page title, with unsafe characters removed. */
export function videoFileName(title: string, ext: string, fallback = 'video'): string {
  let name = title
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name)) name = `${name} video`;
  if (!name) name = fallback;
  // Leave room for " (2)" and the extension within common 255-byte limits.
  while (new TextEncoder().encode(name).length > 180) name = name.slice(0, -1);
  return `${name.trim()}.${ext}`;
}

export function qualityLabel(height: number, width = 0): string {
  const h = Math.min(height || 0, width || Number.POSITIVE_INFINITY) || height;
  if (!h) return 'Video';
  return `${h}p`;
}

/** Container for the joined file: WebM when every codec is a WebM codec, otherwise MP4. */
export function containerFor(codecs: readonly string[], mimeTypes: readonly string[] = []): 'mp4' | 'webm' {
  const list = codecs.flatMap((c) => c.split(',')).map((c) => c.trim().toLowerCase()).filter(Boolean);
  const webmCodec = (c: string) => /^(vp8|vp9|vp09|av01|opus|vorbis)/.test(c);
  if (mimeTypes.length > 0 && mimeTypes.every((m) => /webm/i.test(m))) return 'webm';
  if (list.length > 0 && list.every(webmCodec) && list.some((c) => /^(vp8|vorbis)/.test(c))) return 'webm';
  return 'mp4';
}

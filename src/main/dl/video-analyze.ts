// Works out what can be downloaded for a video on a page: reads its playlist or manifest
// and lists the qualities, with sizes. Part of the download engine bundle, so it is loaded
// only when a page plays a video. Never reads the video data itself.
import type { Session } from 'electron';
import { fetchText } from './http.ts';
import {
  MAX_PLAYLIST_BYTES, containerFor, parseDash, parseHls, qualityLabel,
  type DashRepresentation, type HlsMaster, type HlsVariant, type MediaKind,
} from '../../shared/video.ts';
import type { StreamPlan } from './video-plan.ts';

export interface AnalyzeSource {
  url: string;
  kind: MediaKind;
  /** From the response the page got; 0 if unknown. */
  size: number;
  contentType: string;
}

export interface AnalyzeHints {
  pageUrl: string;
  /** From the video element: its length in seconds and its picture size. */
  duration: number;
  width: number;
  height: number;
}

/** What starts the download when the person picks it. */
export type VideoChoice =
  | { type: 'file'; url: string; ext: string }
  | { type: 'stream'; plan: StreamPlan; ext: string };

export interface VideoOption {
  label: string;
  format: string;
  size: number;
  estimated: boolean;
  audioOnly: boolean;
  /** Sorts better pictures first. */
  height: number;
  choice: VideoChoice;
}

export interface SourceAnalysis {
  options: VideoOption[];
  problem: 'protected' | 'live' | 'unsupported' | 'error' | null;
  /** Media playlists this one lists (a master playlist), so they are not offered twice. */
  children: string[];
}

const FETCH_TIMEOUT_MS = 10_000;
const FILE_EXT: Record<string, string> = {
  'video/webm': 'webm', 'video/quicktime': 'mov', 'video/x-matroska': 'mkv', 'video/ogg': 'ogv', 'video/x-m4v': 'm4v',
};

function fileExt(url: string, contentType: string): string {
  const type = contentType.split(';')[0]!.trim().toLowerCase();
  if (FILE_EXT[type]) return FILE_EXT[type]!;
  if (type === 'video/mp4') return 'mp4';
  try {
    const m = /\.(mp4|webm|mov|mkv|m4v|ogv)$/i.exec(new URL(url).pathname);
    if (m) return m[1]!.toLowerCase();
  } catch {
    /* fall through */
  }
  return 'mp4';
}

function streamExt(container: 'mp4' | 'webm', audioOnly: boolean): string {
  if (container === 'webm') return 'webm';
  return audioOnly ? 'm4a' : 'mp4';
}

/** Keeps the best-bit-rate entry of each picture height, best first. */
function byHeight<T extends { height: number; bandwidth: number }>(list: readonly T[]): T[] {
  const best = new Map<number, T>();
  for (const x of list) {
    const old = best.get(x.height);
    if (!old || x.bandwidth > old.bandwidth) best.set(x.height, x);
  }
  return [...best.values()].sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
}

const estimate = (bitsPerSecond: number, seconds: number) =>
  bitsPerSecond > 0 && seconds > 0 && Number.isFinite(seconds) ? Math.round((bitsPerSecond / 8) * seconds) : 0;

function analyzeFile(src: AnalyzeSource, hints: AnalyzeHints): SourceAnalysis {
  const ext = fileExt(src.url, src.contentType);
  return {
    options: [{
      label: qualityLabel(hints.height, hints.width), format: ext.toUpperCase(), size: src.size, estimated: false,
      audioOnly: false, height: hints.height, choice: { type: 'file', url: src.url, ext },
    }],
    problem: null,
    children: [],
  };
}

async function analyzeHlsMaster(session: Session, master: HlsMaster, hints: AnalyzeHints): Promise<SourceAnalysis> {
  const children = [...master.variants.map((x) => x.url), ...master.audio.map((a) => a.url).filter(Boolean)];
  if (master.encrypted) return { options: [], problem: 'protected', children };
  const variants = byHeight(master.variants.filter((x) => x.url));
  if (variants.length === 0) return { options: [], problem: 'unsupported', children };
  // One media playlist tells the length, whether it is live and whether it is encrypted;
  // every quality of one video shares those.
  const probe = await fetchText(session, variants[0]!.url, hints.pageUrl, MAX_PLAYLIST_BYTES, FETCH_TIMEOUT_MS);
  const media = parseHls(probe.text, probe.url);
  if (media.type !== 'media') return { options: [], problem: 'unsupported', children };
  if (media.media.encrypted) return { options: [], problem: 'protected', children };
  if (media.media.live) return { options: [], problem: 'live', children };
  const duration = media.media.duration || hints.duration;
  const audioFor = (x: HlsVariant) => {
    const group = master.audio.filter((a) => a.group === x.audioGroup && a.url);
    return group.find((a) => a.isDefault) ?? group[0] ?? null;
  };
  const options: VideoOption[] = variants.map((x) => {
    const audio = audioFor(x);
    const container = containerFor([x.codecs]);
    return {
      label: qualityLabel(x.height, x.width), format: container.toUpperCase(), size: estimate(x.bandwidth, duration), estimated: true,
      audioOnly: false, height: x.height,
      choice: { type: 'stream', ext: streamExt(container, false), plan: { kind: 'hls', video: x.url, audio: audio?.url ?? null, pageUrl: hints.pageUrl, container, estimate: estimate(x.bandwidth, duration) } },
    };
  });
  const audio = master.audio.find((a) => a.isDefault && a.url) ?? master.audio.find((a) => a.url);
  if (audio) {
    // Audio bit rate is not listed separately; the lowest variant's codecs tell the format.
    const codec = variants.at(-1)!.codecs.split(',').map((c) => c.trim()).filter((c) => /^(mp4a|opus|vorbis|ac-3|ec-3|flac)/i.test(c));
    const container = containerFor(codec);
    options.push({
      label: 'Audio only', format: container === 'webm' ? 'WebM' : 'M4A', size: 0, estimated: true, audioOnly: true, height: 0,
      choice: { type: 'stream', ext: streamExt(container, true), plan: { kind: 'hls', video: null, audio: audio.url, pageUrl: hints.pageUrl, container, estimate: 0 } },
    });
  }
  return { options, problem: null, children };
}

async function analyzeHls(session: Session, src: AnalyzeSource, hints: AnalyzeHints): Promise<SourceAnalysis> {
  const { text, url } = await fetchText(session, src.url, hints.pageUrl, MAX_PLAYLIST_BYTES, FETCH_TIMEOUT_MS);
  const p = parseHls(text, url);
  if (p.type === 'master') return analyzeHlsMaster(session, p.master, hints);
  const m = p.media;
  if (m.encrypted) return { options: [], problem: 'protected', children: [] };
  if (m.live) return { options: [], problem: 'live', children: [] };
  if (m.segments.length === 0) return { options: [], problem: 'unsupported', children: [] };
  const duration = m.duration || hints.duration;
  return {
    options: [{
      label: qualityLabel(hints.height, hints.width), format: 'MP4', size: 0, estimated: true, audioOnly: false, height: hints.height,
      choice: { type: 'stream', ext: 'mp4', plan: { kind: 'hls', video: src.url, audio: null, pageUrl: hints.pageUrl, container: 'mp4', estimate: 0 } },
    }],
    problem: duration > 0 ? null : 'unsupported',
    children: [],
  };
}

async function analyzeDash(session: Session, src: AnalyzeSource, hints: AnalyzeHints): Promise<SourceAnalysis> {
  const { text, url } = await fetchText(session, src.url, hints.pageUrl, MAX_PLAYLIST_BYTES, FETCH_TIMEOUT_MS);
  const m = parseDash(text, url);
  if (m.protected) return { options: [], problem: 'protected', children: [] };
  if (m.live) return { options: [], problem: 'live', children: [] };
  if (m.multiPeriod) return { options: [], problem: 'unsupported', children: [] };
  const usable = (r: DashRepresentation) => r.segments.length > 0;
  const duration = m.duration || hints.duration;
  const audios = m.audios.filter(usable).sort((a, b) => b.bandwidth - a.bandwidth);
  // Video and sound must go into one container: WebM pictures with WebM sound if there is any.
  const audioFor = (v: DashRepresentation) => {
    const webm = /webm/i.test(v.mimeType);
    return audios.find((a) => /webm/i.test(a.mimeType) === webm) ?? audios[0] ?? null;
  };
  const options: VideoOption[] = byHeight(m.videos.filter(usable)).map((v) => {
    const a = audioFor(v);
    const container = containerFor([v.codecs, a?.codecs ?? ''], a ? [v.mimeType, a.mimeType] : [v.mimeType]);
    const size = estimate(v.bandwidth + (a?.bandwidth ?? 0), duration);
    return {
      label: qualityLabel(v.height, v.width), format: container.toUpperCase(), size, estimated: true, audioOnly: false, height: v.height,
      choice: { type: 'stream', ext: streamExt(container, false), plan: { kind: 'dash', manifest: src.url, videoRep: v.id, audioRep: a?.id ?? null, pageUrl: hints.pageUrl, container, estimate: size } },
    };
  });
  const a = audios[0];
  if (a && options.length > 0) {
    const container = containerFor([a.codecs], [a.mimeType]);
    const size = estimate(a.bandwidth, duration);
    options.push({
      label: 'Audio only', format: container === 'webm' ? 'WebM' : 'M4A', size, estimated: true, audioOnly: true, height: 0,
      choice: { type: 'stream', ext: streamExt(container, true), plan: { kind: 'dash', manifest: src.url, videoRep: null, audioRep: a.id, pageUrl: hints.pageUrl, container, estimate: size } },
    });
  }
  return { options, problem: options.length ? null : 'unsupported', children: [] };
}

/** The choices one source offers. Network and parse failures become `problem: 'error'`. */
export async function analyzeSource(session: Session, src: AnalyzeSource, hints: AnalyzeHints): Promise<SourceAnalysis> {
  try {
    if (src.kind === 'file') return analyzeFile(src, hints);
    if (src.kind === 'hls') return await analyzeHls(session, src, hints);
    return await analyzeDash(session, src, hints);
  } catch {
    return { options: [], problem: 'error', children: [] };
  }
}

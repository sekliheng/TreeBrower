// Reads a plan's playlists and lists the segments of each track to download.
import type { Session } from 'electron';
import { fetchText } from './http.ts';
import { MAX_PLAYLIST_BYTES, parseDash, parseHls, type HlsMedia } from '../../shared/video.ts';
import type { StreamPlan, TrackSegments } from './video-plan.ts';

export type TrackProblem = 'protected' | 'live' | 'unsupported';

export class TrackError extends Error {
  readonly problem: TrackProblem;
  constructor(problem: TrackProblem) {
    super(problem);
    this.problem = problem;
  }
}

export interface ResolvedTracks {
  tracks: TrackSegments[];
  duration: number;
}

async function hlsMedia(session: Session, url: string, pageUrl: string, signal?: AbortSignal): Promise<HlsMedia> {
  const { text, url: finalUrl } = await fetchText(session, url, pageUrl, MAX_PLAYLIST_BYTES, 15_000, signal);
  const p = parseHls(text, finalUrl);
  if (p.type !== 'media') throw new TrackError('unsupported');
  if (p.media.encrypted) throw new TrackError('protected');
  if (p.media.live) throw new TrackError('live');
  if (p.media.segments.length === 0) throw new TrackError('unsupported');
  return p.media;
}

export async function resolveTracks(session: Session, plan: StreamPlan, signal?: AbortSignal): Promise<ResolvedTracks> {
  if (plan.kind === 'hls') {
    const tracks: TrackSegments[] = [];
    let duration = 0;
    for (const [name, url] of [['video', plan.video], ['audio', plan.audio]] as const) {
      if (!url) continue;
      const m = await hlsMedia(session, url, plan.pageUrl, signal);
      duration = Math.max(duration, m.duration);
      tracks.push({ name, init: m.init, segments: m.segments.map((s) => ({ url: s.url, range: s.range })) });
    }
    return { tracks, duration };
  }
  const { text, url: finalUrl } = await fetchText(session, plan.manifest, plan.pageUrl, MAX_PLAYLIST_BYTES, 15_000, signal);
  const m = parseDash(text, finalUrl);
  if (m.protected) throw new TrackError('protected');
  if (m.live) throw new TrackError('live');
  if (m.multiPeriod) throw new TrackError('unsupported');
  const tracks: TrackSegments[] = [];
  for (const [name, id, list] of [['video', plan.videoRep, m.videos], ['audio', plan.audioRep, m.audios]] as const) {
    if (id === null) continue;
    const rep = list.find((r) => r.id === id);
    if (!rep || rep.segments.length === 0) throw new TrackError('unsupported');
    tracks.push({ name, init: rep.init, segments: rep.segments });
  }
  return { tracks, duration: m.duration };
}

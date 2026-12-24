// What a video download fetches. Decided when the person picks a quality in the video menu,
// stored with the download so it can resume after a restart. It names playlists, never
// segments: the job reads the playlists itself, so a resumed download sees the current ones.

export interface HlsPlan {
  kind: 'hls';
  /** Media playlists: the video (with its own sound when muxed) and a separate audio track. */
  video: string | null;
  audio: string | null;
}

export interface DashPlan {
  kind: 'dash';
  manifest: string;
  videoRep: string | null;
  audioRep: string | null;
}

export type StreamPlan = (HlsPlan | DashPlan) & {
  pageUrl: string;
  container: 'mp4' | 'webm';
  /** Estimated size in bytes, from the bit rates and the length; 0 if unknown. */
  estimate: number;
};

/** One track to fetch: an optional init segment, then the media segments, joined in order. */
export interface TrackSegments {
  name: 'video' | 'audio';
  init: { url: string; range: { offset: number; length: number } | null } | null;
  segments: { url: string; range: { offset: number; length: number } | null }[];
}

/** Saved progress of a video download. */
export interface VideoJobState {
  plan: StreamPlan;
  /** Segment counts per track, to notice when the server's playlists changed. */
  counts: number[];
  /** Per track, one character per segment (init first when there is one): '1' when on disk. */
  done: string[];
  /** 'segments' while downloading; 'joined' once each track is one file. */
  phase: 'segments' | 'joined';
}

export function isStreamPlan(x: unknown): x is StreamPlan {
  const p = x as StreamPlan;
  if (!p || typeof p !== 'object' || typeof p.pageUrl !== 'string' || (p.container !== 'mp4' && p.container !== 'webm')) return false;
  if (typeof p.estimate !== 'number' || !Number.isFinite(p.estimate) || p.estimate < 0) return false;
  const url = (u: unknown) => u === null || (typeof u === 'string' && /^https?:\/\//i.test(u) && u.length < 8192);
  if (p.kind === 'hls') return url(p.video) && url(p.audio) && (p.video !== null || p.audio !== null);
  if (p.kind === 'dash') {
    const id = (s: unknown) => s === null || (typeof s === 'string' && s.length < 512);
    return url(p.manifest) && p.manifest !== null && id(p.videoRep) && id(p.audioRep) && (p.videoRep !== null || p.audioRep !== null);
  }
  return false;
}

export function parseJobState(json: string): VideoJobState | null {
  try {
    const s = JSON.parse(json) as VideoJobState;
    if (!s || !isStreamPlan(s.plan) || !Array.isArray(s.counts) || !Array.isArray(s.done) || s.counts.length !== s.done.length) return null;
    if (s.phase !== 'segments' && s.phase !== 'joined') return null;
    if (!s.done.every((d, i) => typeof d === 'string' && /^[01]*$/.test(d) && d.length === s.counts[i])) return null;
    return s;
  } catch {
    return null;
  }
}

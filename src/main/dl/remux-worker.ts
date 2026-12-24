// Utility process that joins the tracks of a video download into one playable file, without
// re-encoding: it copies the encoded packets of each input (one file per track, already
// joined from its segments) into an MP4 or WebM. Mediabunny reads and writes the files in
// pieces; nothing holds a whole video in memory. The process exits when the parent kills it.
import {
  ALL_FORMATS, EncodedAudioPacketSource, EncodedPacketSink, EncodedVideoPacketSource, FilePathSource, FilePathTarget, Input,
  Mp4OutputFormat, Output, WebMOutputFormat, type InputTrack,
} from 'mediabunny';

interface Port {
  on(event: 'message', fn: (e: { data: unknown }) => void): void;
  postMessage(m: unknown): void;
}
const port = (process as unknown as { parentPort: Port }).parentPort;

interface Request {
  type: 'remux';
  inputs: { path: string; take: 'video' | 'audio' | 'both' }[];
  out: string;
  container: 'mp4' | 'webm';
}

function valid(m: unknown): m is Request {
  const r = m as Request;
  return !!r && r.type === 'remux' && typeof r.out === 'string' && (r.container === 'mp4' || r.container === 'webm')
    && Array.isArray(r.inputs) && r.inputs.length > 0 && r.inputs.length <= 4
    && r.inputs.every((i) => i && typeof i.path === 'string' && ['video', 'audio', 'both'].includes(i.take));
}

async function remux(r: Request): Promise<{ duration: number; tracks: string[] }> {
  const inputs: Input[] = [];
  const picked: InputTrack[] = [];
  try {
    for (const i of r.inputs) {
      const input = new Input({ formats: ALL_FORMATS, source: new FilePathSource(i.path) });
      inputs.push(input);
      if (i.take !== 'audio') {
        const v = await input.getPrimaryVideoTrack();
        if (v) picked.push(v);
      }
      if (i.take !== 'video') {
        const a = await input.getPrimaryAudioTrack();
        if (a) picked.push(a);
      }
    }
    if (picked.length === 0) throw new Error('no tracks');
    // Streams usually start later than 0 (for example at 10 s); the file starts at 0, and the
    // tracks keep their offset to each other, so sound stays in step with the picture.
    const starts = await Promise.all(picked.map((t) => t.getFirstTimestamp()));
    const base = Math.min(...starts);
    const output = new Output({
      format: r.container === 'webm' ? new WebMOutputFormat() : new Mp4OutputFormat(),
      target: new FilePathTarget(r.out),
    });
    const pipes: (() => Promise<void>)[] = [];
    const names: string[] = [];
    for (const t of picked) {
      const codec = await t.getCodec();
      const config = t.isVideoTrack() ? await t.getDecoderConfig() : t.isAudioTrack() ? await t.getDecoderConfig() : null;
      if (!codec || !config) throw new Error('unknown codec');
      names.push(`${t.type}:${codec}`);
      if (t.isVideoTrack()) {
        const src = new EncodedVideoPacketSource(codec as ConstructorParameters<typeof EncodedVideoPacketSource>[0]);
        output.addVideoTrack(src);
        pipes.push(async () => {
          let first = true;
          for await (const p of new EncodedPacketSink(t).packets()) {
            await src.add(p.clone({ timestamp: Math.max(0, p.timestamp - base) }), first ? { decoderConfig: config as VideoDecoderConfig } : undefined);
            first = false;
          }
          src.close();
        });
      } else {
        const src = new EncodedAudioPacketSource(codec as ConstructorParameters<typeof EncodedAudioPacketSource>[0]);
        output.addAudioTrack(src);
        pipes.push(async () => {
          let first = true;
          for await (const p of new EncodedPacketSink(t).packets()) {
            const ts = p.timestamp - base;
            if (ts < -0.001) continue; // priming before the picture starts
            await src.add(p.clone({ timestamp: Math.max(0, ts) }), first ? { decoderConfig: config as AudioDecoderConfig } : undefined);
            first = false;
          }
          src.close();
        });
      }
    }
    await output.start();
    // Tracks are written together, so the muxer can interleave them.
    await Promise.all(pipes.map((p) => p()));
    await output.finalize();
    const durations = await Promise.all(picked.map((t) => t.computeDuration()));
    return { duration: Math.max(...durations) - base, tracks: names };
  } finally {
    for (const i of inputs) i.dispose();
  }
}

port.on('message', (e) => {
  if (!valid(e.data)) {
    port.postMessage({ error: 'bad request' });
    return;
  }
  remux(e.data).then(
    (r) => port.postMessage({ ok: true, ...r }),
    (err: unknown) => port.postMessage({ error: String((err as Error)?.message ?? err).slice(0, 300) }),
  );
});

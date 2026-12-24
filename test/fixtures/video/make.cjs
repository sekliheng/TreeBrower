// Generates the sample videos the video download tests use: run `npx electron test/fixtures/video/make.cjs`.
// Everything is made here, with Chromium's own encoders (WebCodecs) and Mediabunny, so the
// tests need no files from anywhere else. Output, next to this script:
//   clip.mp4            H.264 + AAC, 640×360, 4 s
//   clip.webm           VP9 + Opus, 640×360, 4 s
//   hls-ts/             two qualities (360p, 180p), video and audio together in .ts segments
//   hls-cmaf/           two video qualities and a separate audio track, fMP4 (CMAF) segments
//   dash/manifest.mpd   the hls-cmaf media as DASH: SegmentTemplate with a SegmentTimeline
// The picture shows the time; the sound beeps at every whole second, in step with a white flash.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const OUT = __dirname;
const SECONDS = 4;
const FPS = 25;

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false } });
  // WebCodecs needs a secure page: a local file is one, a data: URL is not.
  const blank = path.join(app.getPath('temp'), `tb-fixture-${process.pid}.html`);
  fs.writeFileSync(blank, '<!doctype html><title>fixtures</title>');
  await win.loadFile(blank);
  fs.rmSync(blank, { force: true });
  win.webContents.on('console-message', (e) => console.log('[page]', e.message));
  const mb = require.resolve('mediabunny');
  const code = `(${renderer.toString()})(${JSON.stringify({ mb, out: OUT, seconds: SECONDS, fps: FPS })})`;
  try {
    const files = await win.webContents.executeJavaScript(code);
    console.log(files.join('\n'));
    app.exit(0);
  } catch (e) {
    console.error(e);
    app.exit(1);
  }
});

/** Runs in the page (Node is on only for this generator). */
async function renderer({ mb: mbPath, out, seconds, fps }) {
  const fs = require('node:fs');
  const path = require('node:path');
  const mb = require(mbPath);
  const written = [];
  const write = (rel, data) => {
    const p = path.join(out, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, Buffer.from(data));
    written.push(`${rel} ${data.byteLength} bytes`);
  };

  function drawFrame(ctx, w, h, t) {
    const flash = t % 1 < 0.08;
    ctx.fillStyle = flash ? '#fff' : '#1b1718';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#d3222a';
    ctx.fillRect((t / seconds) * w, h * 0.7, w * 0.05, h * 0.2);
    ctx.fillStyle = flash ? '#000' : '#fff';
    ctx.font = `${Math.round(h / 5)}px sans-serif`;
    ctx.fillText(`${t.toFixed(2)} s`, w * 0.08, h * 0.45);
  }

  function makeAudio() {
    const rate = 48000;
    const ctx = new OfflineAudioContext(2, rate * seconds, rate);
    const buf = ctx.createBuffer(2, rate * seconds, rate);
    for (let c = 0; c < 2; c++) {
      const d = buf.getChannelData(c);
      for (let i = 0; i < d.length; i++) {
        const t = i / rate;
        const beep = t % 1 < 0.08;
        d[i] = Math.sin(2 * Math.PI * (beep ? 880 : 220) * t) * (beep ? 0.5 : 0.1);
      }
    }
    return buf;
  }

  /** Encodes picture and sound into `output`; video and audio are optional. */
  async function encode(output, { width, height, video, audio }) {
    let canvas = null;
    let vsrc = null;
    if (video) {
      canvas = new OffscreenCanvas(width, height);
      vsrc = new mb.CanvasSource(canvas, { codec: video, bitrate: width >= 640 ? 400e3 : 150e3, keyFrameInterval: 1 });
      output.addVideoTrack(vsrc, { frameRate: fps });
    }
    let asrc = null;
    if (audio) {
      asrc = new mb.AudioBufferSource({ codec: audio, bitrate: 96e3 });
      output.addAudioTrack(asrc);
    }
    await output.start();
    const jobs = [];
    if (vsrc) {
      jobs.push((async () => {
        const ctx = canvas.getContext('2d');
        for (let f = 0; f < seconds * fps; f++) {
          const t = f / fps;
          drawFrame(ctx, width, height, t);
          await vsrc.add(t, 1 / fps);
        }
        vsrc.close();
      })());
    }
    if (asrc) {
      jobs.push((async () => {
        await asrc.add(makeAudio());
        asrc.close();
      })());
    }
    await Promise.all(jobs);
    await output.finalize();
  }

  // Direct files.
  {
    const target = new mb.BufferTarget();
    await encode(new mb.Output({ format: new mb.Mp4OutputFormat(), target }), { width: 640, height: 360, video: 'avc', audio: 'aac' });
    write('clip.mp4', target.buffer);
  }
  {
    const target = new mb.BufferTarget();
    await encode(new mb.Output({ format: new mb.WebMOutputFormat(), target }), { width: 640, height: 360, video: 'vp9', audio: 'opus' });
    write('clip.webm', target.buffer);
  }

  /** One HLS rendition: its media playlist and segments, written under `dir`. */
  async function hls(dir, segmentFormat, opts) {
    const files = new Map();
    const target = new mb.PathedTarget('master.m3u8', (req) => {
      const t = new mb.BufferTarget();
      files.set(req.path, t);
      return t;
    });
    const output = new mb.Output({ format: new mb.HlsOutputFormat({ segmentFormat, targetDuration: 1 }), target });
    await encode(output, opts);
    for (const [p, t] of files) {
      if (p === 'master.m3u8') continue; // our own master lists every rendition
      write(path.join(dir, p.replace('playlist-1.m3u8', 'index.m3u8')), t.buffer);
    }
  }

  // HLS with .ts segments, video and audio together, two qualities.
  await hls('hls-ts/v360', new mb.MpegTsOutputFormat(), { width: 640, height: 360, video: 'avc', audio: 'aac' });
  await hls('hls-ts/v180', new mb.MpegTsOutputFormat(), { width: 320, height: 180, video: 'avc', audio: 'aac' });
  write('hls-ts/master.m3u8', new TextEncoder().encode([
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=520000,RESOLUTION=640x360,CODECS="avc1.42c01e,mp4a.40.2"',
    'v360/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=260000,RESOLUTION=320x180,CODECS="avc1.42c00d,mp4a.40.2"',
    'v180/index.m3u8',
    '',
  ].join('\n')));

  // HLS with CMAF segments: video qualities and one separate audio track.
  await hls('hls-cmaf/v360', new mb.CmafOutputFormat(), { width: 640, height: 360, video: 'avc' });
  await hls('hls-cmaf/v180', new mb.CmafOutputFormat(), { width: 320, height: 180, video: 'avc' });
  await hls('hls-cmaf/audio', new mb.CmafOutputFormat(), { audio: 'aac' });
  write('hls-cmaf/master.m3u8', new TextEncoder().encode([
    '#EXTM3U',
    '#EXT-X-INDEPENDENT-SEGMENTS',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="audio/index.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=520000,RESOLUTION=640x360,CODECS="avc1.42c01e,mp4a.40.2",AUDIO="aud"',
    'v360/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=260000,RESOLUTION=320x180,CODECS="avc1.42c00d,mp4a.40.2",AUDIO="aud"',
    'v180/index.m3u8',
    '',
  ].join('\n')));

  // DASH: the same CMAF media, described by an MPD whose SegmentTemplate has an exact
  // SegmentTimeline (taken from each rendition's HLS playlist). It points at the CMAF files
  // instead of keeping copies.
  const reps = [
    { id: 'v360', dir: 'v360', codecs: 'avc1.42c01e', bw: 420000, w: 640, h: 360 },
    { id: 'v180', dir: 'v180', codecs: 'avc1.42c00d', bw: 170000, w: 320, h: 180 },
    { id: 'aud', dir: 'audio', codecs: 'mp4a.40.2', bw: 100000 },
  ];
  const rep = (r) => {
    const playlist = fs.readFileSync(path.join(out, 'hls-cmaf', r.dir, 'index.m3u8'), 'utf8');
    const durations = [...playlist.matchAll(/#EXTINF:([0-9.]+)/g)].map((m) => Math.round(Number(m[1]) * 48000));
    const timeline = durations.map((d) => `            <S d="${d}"/>`).join('\n');
    return `      <Representation id="${r.id}" bandwidth="${r.bw}" codecs="${r.codecs}"${r.w ? ` width="${r.w}" height="${r.h}"` : ' audioSamplingRate="48000"'}>
        <SegmentTemplate timescale="48000" startNumber="1" initialization="../hls-cmaf/${r.dir}/init-1.m4s" media="../hls-cmaf/${r.dir}/segment-1-$Number$.m4s">
          <SegmentTimeline>
${timeline}
          </SegmentTimeline>
        </SegmentTemplate>
      </Representation>`;
  };
  write('dash/manifest.mpd', new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT${seconds}S" minBufferTime="PT2S" profiles="urn:mpeg:dash:profile:isoff-live:2011">
  <Period id="1" start="PT0S">
    <AdaptationSet mimeType="video/mp4" contentType="video" segmentAlignment="true">
${reps.filter((r) => r.w).map(rep).join('\n')}
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" contentType="audio" lang="en">
${reps.filter((r) => !r.w).map(rep).join('\n')}
    </AdaptationSet>
  </Period>
</MPD>
`));
  return written;
}

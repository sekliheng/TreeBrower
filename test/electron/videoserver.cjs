// Local server for the video download tests. Serves our own sample videos
// (test/fixtures/video, made by make.cjs) and small pages that play them.
//
//   /v/...                        the fixtures, with ranges; segments can be slowed or failed
//   /page/file?src=&title=        a <video> playing a file (&bg=1: muted looping background,
//                                 &w=: shown this many pixels wide)
//   /page/mse?m=&title=           a player that reads a playlist or manifest, then plays the
//                                 CMAF fixture through Media Source Extensions (a blob: video)
//   /page/two                     two videos
//   /page/frame?inner=            an iframe showing another page (another site when asked)
//   /page/spa                     swap() changes the video and the address without a reload
//   /enc/aes.m3u8, /enc/drm.mpd   encrypted HLS and DASH with DRM
//   /live/index.m3u8              a live stream (no end)
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', 'fixtures', 'video');
const TYPES = {
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.m3u8': 'application/vnd.apple.mpegurl', '.mpd': 'application/dash+xml',
  '.m4s': 'video/iso.segment', '.ts': 'video/mp2t',
};

const state = {
  requests: [],
  /** Milliseconds before each segment is answered. */
  segmentDelay: 0,
  /** Segment requests whose path contains `match` fail with `status`, `times` times (Infinity: always). */
  fail: null,
  reset() {
    this.requests = [];
    this.segmentDelay = 0;
    this.fail = null;
  },
};

const page = (title, body) => `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${title}</title>
<style>body{margin:0;padding:20px;font:14px sans-serif} video{display:block;background:#000}</style></head><body>${body}</body></html>`;

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// Plays the 360p CMAF fixture through MSE after reading the given playlist, as players do.
const MSE_SCRIPT = `
async function play(manifest) {
  // no-cors: a playlist on another site is still requested (and seen), as a player would.
  await fetch(manifest, { mode: 'no-cors' }).catch(() => {});
  const v = document.getElementById('v');
  const ms = new MediaSource();
  v.src = URL.createObjectURL(ms);
  await new Promise((r) => ms.addEventListener('sourceopen', r, { once: true }));
  ms.duration = 4;
  const sb = ms.addSourceBuffer('video/mp4; codecs="avc1.42c01e"');
  const append = (buf) => new Promise((r) => { sb.addEventListener('updateend', r, { once: true }); sb.appendBuffer(buf); });
  for (const f of ['init-1', 'segment-1-1', 'segment-1-2', 'segment-1-3', 'segment-1-4']) {
    await append(await fetch('/v/hls-cmaf/v360/' + f + '.m4s').then((r) => r.arrayBuffer()));
  }
  ms.endOfStream();
  window.mseReady = true;
}`;

function pages(u, res) {
  const q = u.searchParams;
  const title = esc(q.get('title') || 'Sample video');
  const send = (html) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  };
  switch (u.pathname) {
    case '/page/file': {
      const bg = q.get('bg') === '1';
      const w = Number(q.get('w') || 640);
      return send(page(title, `<video id="v" ${bg ? 'muted loop autoplay' : 'controls'} preload="auto" width="${w}" height="${Math.round(w * 9 / 16)}" src="${esc(q.get('src') || '/v/clip.mp4')}"></video>`));
    }
    case '/page/mse':
      return send(page(title, `<video id="v" controls width="640" height="360"></video><script>${MSE_SCRIPT}\nplay(${JSON.stringify(q.get('m') || '/v/hls-cmaf/master.m3u8')});</script>`));
    case '/page/two':
      return send(page(title, '<video id="a" controls preload="auto" width="640" height="360" src="/v/clip.mp4"></video><video id="b" controls preload="auto" width="640" height="360" src="/v/clip.webm"></video>'));
    case '/page/frame':
      return send(page(title, `<p>Embedded player:</p><iframe id="f" width="720" height="440" style="border:0" src="${esc(q.get('inner') || '/page/file')}"></iframe>`));
    case '/page/spa':
      return send(page(title, `<video id="v" controls preload="auto" width="640" height="360" src="/v/clip.mp4"></video>
<script>window.swap = () => { history.pushState({}, '', '/page/spa?second'); document.title = 'Second video'; document.getElementById('v').src = '/v/clip.webm'; };</script>`));
    default:
      return false;
  }
}

function special(u, res) {
  const send = (type, body) => {
    res.writeHead(200, { 'content-type': type });
    res.end(body);
  };
  if (u.pathname === '/enc/aes.m3u8') {
    return send(TYPES['.m3u8'], '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:1,\n/v/hls-ts/v360/segment-1-1.ts\n#EXT-X-ENDLIST\n');
  }
  if (u.pathname === '/enc/drm.mpd') {
    const mpd = fs.readFileSync(path.join(ROOT, 'dash', 'manifest.mpd'), 'utf8')
      .replace('<AdaptationSet mimeType="video/mp4"', '<AdaptationSet mimeType="video/mp4"><ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/></AdaptationSet><AdaptationSet mimeType="video/mp4" ')
      .replaceAll('../hls-cmaf/', '/v/hls-cmaf/');
    return send(TYPES['.mpd'], mpd);
  }
  if (u.pathname === '/live/index.m3u8') {
    return send(TYPES['.m3u8'], '#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:7\n#EXT-X-MAP:URI="/v/hls-cmaf/v360/init-1.m4s"\n#EXTINF:1,\n/v/hls-cmaf/v360/segment-1-1.m4s\n#EXTINF:1,\n/v/hls-cmaf/v360/segment-1-2.m4s\n');
  }
  return false;
}

async function files(u, req, res) {
  const rel = decodeURIComponent(u.pathname.slice('/v/'.length));
  const file = path.join(ROOT, rel);
  if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404);
    return res.end();
  }
  const ext = path.extname(file);
  const isSegment = ext === '.m4s' || ext === '.ts';
  if (isSegment && state.segmentDelay) await new Promise((r) => setTimeout(r, state.segmentDelay));
  const f = state.fail;
  if (isSegment && f && u.pathname.includes(f.match) && f.times > 0) {
    f.times--;
    res.writeHead(f.status);
    return res.end();
  }
  const data = fs.readFileSync(file);
  const headers = { 'content-type': TYPES[ext] || 'application/octet-stream', 'accept-ranges': 'bytes', etag: `"${data.length}"` };
  const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  if (m) {
    const start = Number(m[1]);
    const end = Math.min(data.length - 1, m[2] ? Number(m[2]) : data.length - 1);
    res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${data.length}`, 'content-length': end - start + 1 });
    return res.end(data.subarray(start, end + 1));
  }
  res.writeHead(200, { ...headers, 'content-length': data.length });
  res.end(data);
}

function start(port) {
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    state.requests.push({ path: u.pathname, host: req.headers.host, cookie: req.headers.cookie || null, referer: req.headers.referer || null });
    if (pages(u, res) !== false) return;
    if (special(u, res) !== false) return;
    if (u.pathname.startsWith('/v/')) return void files(u, req, res);
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve(srv)));
}

module.exports = { start, state, ROOT };

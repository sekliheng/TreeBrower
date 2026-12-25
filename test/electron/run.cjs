// Integration tests that run inside the real Electron app (development build).
// Usage: npm run test:electron   (builds first via `npm test`)
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const assert = require('node:assert/strict');
const { app } = require('electron');

const root = path.join(__dirname, '..', '..');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-e2e-'));
process.env.TB_USER_DATA = profile;
// Downloads go to a folder inside the test profile, never the user's real Downloads folder.
const downloadsDir = path.join(profile, 'Downloads');
fs.mkdirSync(downloadsDir);
app.setPath('downloads', downloadsDir);
process.env.TB_TEST_HOOKS = '1';
process.env.TB_NO_RESTORE = '1';
process.env.TB_HIDDEN = process.env.TB_SHOW === '1' ? '0' : '1';
process.env.TB_QUIT_ON_CLOSE = '0';
// Ad blocker tests: test sites and real ad hosts resolve to a local server on this port,
// filter list updates come from it, and no update runs on its own during the tests.
const adserver = require('./adserver.cjs');
// Below 45000: Windows reserves blocks of ports (Hyper-V, WinNAT) out of its dynamic range
// (49152 and up), and listening on one of them fails with EACCES.
const AD_PORT = 20000 + Math.floor(Math.random() * 25000);
// evil.example.test also goes to the local server, so a download redirected there by mistake
// would really be fetched (the update tests check that it never is).
// Every other host fails to resolve: no test reaches the internet.
process.env.TB_TEST_HOST_RULES = `${adserver.hostRules(AD_PORT)}, MAP evil.example.test 127.0.0.1, MAP video.example.test 127.0.0.1, MAP www.twitch.tv 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost`;
process.env.TB_ADBLOCK_LIST_BASE = `http://127.0.0.1:${AD_PORT}/lists`;
process.env.TB_ADBLOCK_MIN_FILTERS = '2';
process.env.TB_ADBLOCK_UPDATE_DELAY_MS = String(24 * 3600 * 1000);
// App update tests: a mock GitHub (updateserver.cjs); no quiet check runs on its own.
const updateserver = require('./updateserver.cjs');
const UPDATE_PORT = AD_PORT + 1;
// Download manager tests: a server whose connections are each limited in speed.
const dlserver = require('./dlserver.cjs');
const DL_PORT = AD_PORT + 2;
// Video download tests: our own sample videos and pages that play them.
const videoserver = require('./videoserver.cjs');
const VIDEO_PORT = AD_PORT + 3;
// Torrent tests: a local tracker and seeders; the helper runs without DHT, local discovery
// or port mapping, and stops soon after its last torrent.
const torrentserver = require('./torrentserver.cjs');
const TORRENT_PORT = AD_PORT + 4;
process.env.TB_TORRENT_OFFLINE = '1';
process.env.TB_TORRENT_IDLE_MS = '1500';
process.env.TB_UPDATE_API_URL = `http://127.0.0.1:${UPDATE_PORT}/repos/sekliheng/TreeBrower/releases/latest`;
process.env.TB_UPDATE_ASSET_ORIGIN = `http://127.0.0.1:${UPDATE_PORT}`;
process.env.TB_UPDATE_CHECK_DELAY_MS = String(24 * 3600 * 1000);
require(path.join(root, 'dist/main/main.js'));

const tests = [];
global.test = (name, fn) => tests.push({ name, fn });
const only = process.env.TB_ONLY;
for (const f of fs.readdirSync(__dirname).filter((f) => f.endsWith('.test.cjs')).sort()) {
  if (only && !f.includes(only)) continue;
  require(path.join(__dirname, f));
}

// Download test files: 4 MiB whose bytes depend on their position, so a resumed download
// that joined the pieces wrongly fails its checksum.
const DL_SIZE = 4 * 1024 * 1024;
const dlData = Buffer.alloc(DL_SIZE);
for (let i = 0; i < DL_SIZE; i++) dlData[i] = (i * 31 + (i >> 12)) & 255;
global.__dl = {
  size: DL_SIZE,
  sha256: require('node:crypto').createHash('sha256').update(dlData).digest('hex'),
  requests: [],
  /** Bytes per tick (every 20 ms); tests slow it down to pause and quit mid-download. */
  chunk: 64 * 1024,
  dropOnce: true,
};

/** /dl/range.bin: ranges and an ETag. /dl/norange.bin: no ranges. /dl/drop.bin: the first response breaks off. */
function serveDownload(req, res, u) {
  const dl = global.__dl;
  const ranges = u.pathname !== '/dl/norange.bin';
  const m = ranges ? /bytes=(\d+)-/.exec(req.headers.range || '') : null;
  const start = m ? Number(m[1]) : 0;
  dl.requests.push({ path: u.pathname, range: req.headers.range || null, ifRange: req.headers['if-range'] || null });
  res.setHeader('content-type', 'application/octet-stream');
  res.setHeader('content-disposition', `attachment; filename="${u.searchParams.get('name') || u.pathname.split('/').pop()}"`);
  if (ranges) {
    res.setHeader('accept-ranges', 'bytes');
    res.setHeader('etag', '"dl-v1"');
    res.setHeader('last-modified', 'Wed, 01 Jan 2025 00:00:00 GMT');
  }
  if (m) {
    res.statusCode = 206;
    res.setHeader('content-range', `bytes ${start}-${DL_SIZE - 1}/${DL_SIZE}`);
  }
  res.setHeader('content-length', String(DL_SIZE - start));
  const drop = u.pathname === '/dl/drop.bin' && dl.dropOnce && start === 0;
  if (drop) dl.dropOnce = false;
  let pos = start;
  const iv = setInterval(() => {
    if (res.destroyed) { clearInterval(iv); return; }
    if (drop && pos - start >= DL_SIZE / 4) { clearInterval(iv); res.destroy(); return; }
    if (pos >= DL_SIZE) { clearInterval(iv); res.end(); return; }
    const n = Math.min(dl.chunk, DL_SIZE - pos);
    res.write(dlData.subarray(pos, pos + n));
    pos += n;
  }, 20);
  res.on('close', () => clearInterval(iv));
}

function startServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://localhost');
      res.setHeader('content-type', 'text/html; charset=utf-8');
      if (u.pathname === '/form') {
        res.end('<!doctype html><title>Form</title><form><input id="name" name="name"><textarea id="t"></textarea></form>');
      } else if (u.pathname === '/long') {
        res.end(`<!doctype html><title>Long ${u.search}</title><body style="margin:0">${'<p>line</p>'.repeat(800)}</body>`);
      } else if (u.pathname === '/popup') {
        res.end('<!doctype html><title>Opener</title><a id="a" href="/page?x=popup" target="_blank">open</a>');
      } else if (u.pathname === '/file.bin') {
        res.setHeader('content-type', 'application/octet-stream');
        res.setHeader('content-disposition', 'attachment; filename="test file.bin"');
        res.end(Buffer.alloc(64 * 1024, 7));
      } else if (u.pathname.startsWith('/dl/')) {
        serveDownload(req, res, u);
      } else if (u.pathname === '/slow.bin') {
        res.setHeader('content-type', 'application/octet-stream');
        res.setHeader('content-length', String(40 * 16384));
        res.setHeader('content-disposition', 'attachment; filename="slow.bin"');
        let n = 0;
        const iv = setInterval(() => {
          if (res.destroyed || n++ >= 40) { clearInterval(iv); res.end(); return; }
          res.write(Buffer.alloc(16384, 1));
        }, 100);
      } else if (u.pathname === '/slowpage') {
        // The page arrives at once but finishes loading only after ?ms (an image that
        // takes that long), with a text field to type into.
        const ms = Math.min(Number(u.searchParams.get('ms') || 1500), 10000);
        res.end(`<!doctype html><title>Slow ${u.search}</title><input id="q"><img src="/slowimg?ms=${ms}&n=${Math.random()}">`);
      } else if (u.pathname === '/slowimg') {
        const ms = Math.min(Number(u.searchParams.get('ms') || 1500), 10000);
        setTimeout(() => { res.setHeader('content-type', 'image/svg+xml'); res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'); }, ms);
      } else if (u.pathname === '/favicon.ico') {
        res.statusCode = 404;
        res.end();
      } else {
        res.end(`<!doctype html><title>Page ${u.search}</title><h1>Hello</h1><p>find me, find me, find me</p>`);
      }
    }).listen(0, '127.0.0.1', () => resolve(srv));
  });
}

app.whenReady().then(async () => {
  // Any error outside a test still ends the run with a failure instead of hanging.
  process.on('unhandledRejection', (e) => {
    console.log(`not ok - unhandled error: ${String(e && e.stack || e).split('\n')[0]}`);
    app.exit(1);
  });
  const srv = await startServer();
  const ad = await adserver.start(AD_PORT);
  const upd = await updateserver.start(UPDATE_PORT);
  await dlserver.start(DL_PORT);
  const videoSrv = await videoserver.start(VIDEO_PORT);
  const torrentSrv = await torrentserver.start(TORRENT_PORT);
  const torrent = { announce: torrentSrv.announce, base: torrentSrv.base, make: torrentserver.makeTorrent, sample: torrentserver.sample, state: torrentserver.state, benc: torrentserver.benc };
  const video = {
    base: `http://127.0.0.1:${VIDEO_PORT}`, other: `http://video.example.test:${VIDEO_PORT}`, blocked: `http://www.twitch.tv:${VIDEO_PORT}`,
    state: videoserver.state, root: videoserver.ROOT,
  };
  const dl = { base: `http://127.0.0.1:${DL_PORT}`, cross: `http://evil.example.test:${DL_PORT}`, state: dlserver.state, data: dlserver.data, SIZE: dlserver.SIZE };
  const base = `http://127.0.0.1:${srv.address().port}`;
  const tb = globalThis.__tb;
  await tb.waitFor(() => tb.BrowserWindowCtl.all.size > 0 && [...tb.BrowserWindowCtl.all.values()][0].uiReadyAt > 0, 30000);
  const ctx = { tb, base, ad, upd, dl, video, torrent, // A normal window; earlier tests may have closed them all.
    win: () => [...tb.BrowserWindowCtl.all.values()].find((w) => !w.isPrivate && !w.isClosed) ?? tb.openWindow(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)), assert };
  let failed = 0;
  console.log(`TAP version 13\n1..${tests.length}`);
  for (const [i, t] of tests.entries()) {
    const t0 = Date.now();
    try {
      await Promise.race([t.fn(ctx), new Promise((_, rej) => setTimeout(() => rej(new Error('test timeout')), 120000))]);
      console.log(`ok ${i + 1} - ${t.name} (${Date.now() - t0} ms)`);
    } catch (e) {
      failed++;
      console.log(`not ok ${i + 1} - ${t.name}\n  ---\n  ${String(e && e.stack || e).split('\n').slice(0, 6).join('\n  ')}\n  ...`);
    }
  }
  console.log(`# pass ${tests.length - failed}\n# fail ${failed}`);
  srv.close();
  ad.srv.close();
  upd.srv.close();
  videoSrv.close();
  torrentSrv.close();
  // On Windows the app still holds files in its profile open; leaving the temp folder
  // behind must never keep the test run from exiting.
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } catch (e) {
    console.log(`# could not remove the test profile (${e.code}); leaving it`);
  }
  app.exit(failed ? 1 : 0);
});

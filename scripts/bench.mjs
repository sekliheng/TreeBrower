// Benchmarks the packaged app. Every number comes from app.getAppMetrics() inside the app
// (see src/main/test-hooks.ts) or from wall-clock timing of a real launch.
// Usage: node scripts/bench.mjs [--app <path to executable>] [--runs 5] [--out bench-results.json] [--only startup,pageload] [--adblock off|absent]
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, cpus, totalmem, release, platform, arch } from 'node:os';
import { join } from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1]]);
  return acc;
}, []));

function defaultApp() {
  if (platform() === 'darwin') {
    const dir = arch() === 'arm64' ? 'mac-arm64' : 'mac';
    return `release/${dir}/TreeBrower.app/Contents/MacOS/TreeBrower`;
  }
  if (platform() === 'win32') return 'release/win-unpacked/TreeBrower.exe';
  return 'release/linux-unpacked/treebrower';
}

const app = args.app || defaultApp();
const runs = Number(args.runs || 5);
const outFile = args.out || 'bench-results.json';
// --only startup,blank,restore,sleep,leak,pageload,torrent runs a subset (default: all).
const only = args.only ? new Set(args.only.split(',')) : null;
const want = (name) => !only || only.has(name);
// --adblock off: blocker turned off (engine loaded, nothing blocked).
// --adblock absent: no engine loaded at all, to measure what the engine itself costs.
const adblockMode = ['off', 'absent'].includes(args.adblock) ? args.adblock : 'on';
const extraEnv = adblockMode === 'on' ? {} : { TB_BENCH_ADBLOCK: adblockMode };
if (!existsSync(app)) {
  console.error(`App not found: ${app}. Build it first (npm run dist:mac or dist:win).`);
  process.exit(1);
}

const page = (title) => `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:system-ui;max-width:720px;margin:40px auto">
<h1>${title}</h1>${'<p>TreeBrower benchmark page. A few paragraphs of ordinary text, like a typical article.</p>'.repeat(60)}</body>`;

// An ad-heavy article for the page-load scenario. The ad and tracker hosts are real ad
// network names (so real filter lists match them), but the browser resolves every host to
// this local server (TB_BENCH_HOST_RULES), so nothing leaves the machine.
const AD_HOSTS = [
  'pagead2.googlesyndication.com', 'securepubads.g.doubleclick.net', 'c.amazon-adsystem.com',
  'static.criteo.net', 'cdn.taboola.com', 'widgets.outbrain.com', 'ib.adnxs.com', 'ads.pubmatic.com',
];
const TRACKER_HOSTS = ['www.google-analytics.com', 'connect.facebook.net', 'sb.scorecardresearch.com', 'bat.bing.com'];
const adArticle = () => `<!doctype html><meta charset="utf-8"><title>Bench news article</title>
<body style="font-family:system-ui;max-width:900px;margin:20px auto">
<h1>Bench news article</h1>
${AD_HOSTS.map((h, i) => `<div class="ad-slot" id="slot${i}" style="min-height:250px"></div><script src="http://${h}/tag/ads.js?slot=${i}"></script>
<p>${'Article text for the benchmark, standing in for the content people came to read. '.repeat(12)}</p>`).join('\n')}
${TRACKER_HOSTS.map((h) => `<script src="http://${h}/analytics.js"></script><img src="http://${h}/collect?ev=pageview" width="1" height="1" alt="">`).join('\n')}
</body>`;
// An ad tag: fills its slot with an iframe from the ad network, like real display ads.
const adScript = (host, slot) => `(function(){var s=document.getElementById('slot${slot}');if(!s)return;
var f=document.createElement('iframe');f.src='http://${host}/creative.html';f.width=728;f.height=250;f.style.border='0';s.appendChild(f);})();`;
// An ad creative: some memory, a few hundred nodes and a running animation, as real creatives have.
const creative = () => `<!doctype html><meta charset="utf-8"><body style="margin:0;overflow:hidden">
<canvas id="c" width="728" height="250"></canvas><div id="n"></div><script>
var keep=[];for(var i=0;i<8;i++)keep.push(new Float64Array(262144).fill(i));
var n=document.getElementById('n');for(var j=0;j<400;j++){var d=document.createElement('span');d.textContent='ad '+j;n.appendChild(d);}
var c=document.getElementById('c').getContext('2d'),t=0;(function f(){t++;c.fillStyle='hsl('+(t%360)+',70%,50%)';c.fillRect(0,0,728,250);requestAnimationFrame(f);})();
</script>`;
const trackerScript = (host) => `(function(){var x=[];for(var i=0;i<20;i++)x.push(navigator.userAgent+i);
setInterval(function(){navigator.sendBeacon('http://${host}/beat','1');},5000);})();`;

const server = createServer((req, res) => {
  const host = (req.headers.host || '').split(':')[0];
  const u = new URL(req.url, 'http://x');
  const send = (type, body, delay = 0) => setTimeout(() => {
    res.setHeader('content-type', type);
    res.setHeader('cache-control', 'no-store');
    res.end(body);
  }, delay);
  if (AD_HOSTS.includes(host) || TRACKER_HOSTS.includes(host)) {
    // Third-party responses get a small delay, like a real network round trip.
    if (u.pathname === '/tag/ads.js') return send('text/javascript', adScript(host, u.searchParams.get('slot') || '0'), 30);
    if (u.pathname === '/creative.html') return send('text/html; charset=utf-8', creative(), 30);
    if (u.pathname === '/analytics.js') return send('text/javascript', trackerScript(host), 30);
    return send('image/gif', Buffer.from('R0lGODlhAQABAAAAACw=', 'base64'), 30);
  }
  if (u.pathname === '/article') return send('text/html; charset=utf-8', adArticle());
  send('text/html; charset=utf-8', page(`Bench ${req.url}`));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

function launch(env, profile) {
  const out = join(profile, `bench-${Date.now()}.json`);
  return new Promise((resolve, reject) => {
    const spawnTs = Date.now();
    const child = spawn(app, [], {
      env: { ...process.env, TB_USER_DATA: profile, TB_BENCH_OUT: out, TB_SPAWN_TS: String(spawnTs), ...extraEnv, ...env },
      stdio: 'ignore',
    });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('benchmark run timed out')); }, 180_000);
    child.once('exit', () => {
      clearTimeout(timer);
      try {
        const r = JSON.parse(readFileSync(out, 'utf8'));
        if (r.error) reject(new Error(r.error));
        else resolve(r);
      } catch (e) {
        reject(e);
      }
    });
  });
}

function seedSession(profile, count) {
  const tabs = Array.from({ length: count }, (_, i) => ({
    url: `${base}/tab${i}`, title: `Bench /tab${i}`, pinned: false, muted: false,
    entries: [{ url: `${base}/tab${i}`, title: `Bench /tab${i}` }], index: 0, scrollX: 0, scrollY: 0, lastActive: i,
  }));
  writeFileSync(join(profile, 'session.json'), JSON.stringify({ version: 1, savedAt: Date.now(), windows: [{ activeIndex: 0, tabs }] }));
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const fresh = () => mkdtempSync(join(tmpdir(), 'tb-bench-'));
// A just-exited app can hold a file for a moment on Windows; a leftover temp folder is fine.
function removeProfile(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* left in the temp folder */
  }
}
const results = {
  date: new Date().toISOString(),
  machine: { platform: platform(), arch: arch(), osRelease: release(), cpu: cpus()[0]?.model, cores: cpus().length, totalMemGB: Math.round(totalmem() / 2 ** 30) },
  app,
  adblock: adblockMode,
};

// 1. Startup: first launch (new profile), then warm launches on the same profile.
if (want('startup')) {
  const profile = fresh();
  const first = await launch({ TB_NO_RESTORE: '1', TB_BENCH_SETTLE_MS: '500' }, profile);
  const warm = [];
  for (let i = 0; i < runs; i++) warm.push(await launch({ TB_NO_RESTORE: '1', TB_BENCH_SETTLE_MS: '500' }, profile));
  results.startup = {
    firstLaunchSpawnToReadyMs: first.spawnToReadyMs,
    warmSpawnToReadyMs: warm.map((r) => r.spawnToReadyMs),
    warmMedianSpawnToReadyMs: median(warm.map((r) => r.spawnToReadyMs)),
    warmMedianMainStartToReadyMs: median(warm.map((r) => r.mainStartToReadyMs)),
  };
  results.versions = first.versions;
  removeProfile(profile);
}

// 2. One blank tab (new tab page): memory and idle CPU.
if (want('blank')) {
  const profile = fresh();
  await launch({ TB_NO_RESTORE: '1', TB_BENCH_SETTLE_MS: '500' }, profile);
  const r = await launch({ TB_NO_RESTORE: '1', TB_BENCH_SCENARIO: 'blank', TB_BENCH_SETTLE_MS: '8000' }, profile);
  results.versions ??= r.versions;
  results.blank = { metrics: r.metrics, mainMemory: r.mainMemory, idleCpuPercent: r.idleCpuPercent };
  removeProfile(profile);
}

// 3. Session restore: 1 tab vs 20 tabs (1 active).
for (const n of want('restore') ? [1, 20] : []) {
  const profile = fresh();
  await launch({ TB_NO_RESTORE: '1', TB_BENCH_SETTLE_MS: '500' }, profile);
  seedSession(profile, n);
  const r = await launch({ TB_BENCH_SCENARIO: 'restore', TB_BENCH_SETTLE_MS: '8000' }, profile);
  results[`restore${n}`] = { tabs: r.tabs, awakeTabs: r.awakeTabs, metrics: r.metrics, idleCpuPercent: r.idleCpuPercent, spawnToReadyMs: r.spawnToReadyMs };
  removeProfile(profile);
}

// 4. Sleeping tabs: 10 loaded background tabs, then all put to sleep.
if (want('sleep')) {
  const profile = fresh();
  const r = await launch({ TB_NO_RESTORE: '1', TB_BENCH_SCENARIO: 'sleep', TB_BENCH_URL: `${base}/sleep`, TB_BENCH_SETTLE_MS: '5000' }, profile);
  results.sleep = { sleptTabs: r.sleptTabs, before: r.before, after: r.after };
  removeProfile(profile);
}

// 5. Leak: open and close 50 tabs.
if (want('leak')) {
  const profile = fresh();
  const r = await launch({ TB_NO_RESTORE: '1', TB_BENCH_SCENARIO: 'leak', TB_BENCH_URL: `${base}/leak`, TB_BENCH_SETTLE_MS: '5000' }, profile);
  results.leak = { before: r.before, after: r.after, liveTabs: r.liveTabs, trackedWebContents: r.trackedWebContents };
  removeProfile(profile);
}

// 6. Page load: an ad-heavy article, loaded 5 times, then memory with it open.
if (want('pageload')) {
  const port = server.address().port;
  const profile = fresh();
  await launch({ TB_NO_RESTORE: '1', TB_BENCH_SETTLE_MS: '500' }, profile);
  const r = await launch({
    TB_NO_RESTORE: '1', TB_BENCH_SCENARIO: 'pageload', TB_BENCH_SETTLE_MS: '5000',
    TB_BENCH_URL: 'http://news.bench.example/article',
    TB_BENCH_HOST_RULES: `MAP * 127.0.0.1:${port}`,
  }, profile);
  results.versions ??= r.versions;
  results.pageload = { loadMs: r.loadMs, medianLoadMs: median(r.loadMs), metrics: r.metrics, mainMemory: r.mainMemory, idleCpuPercent: r.idleCpuPercent };
  removeProfile(profile);
}

// 7. Torrents: three torrents at once from a local tracker and seeders (our own sample
// files), with the real helper inside the packaged app. Checks every file's SHA-256.
if (want('torrent')) {
  const { createRequire } = await import('node:module');
  const ts = createRequire(import.meta.url)('../test/electron/torrentserver.cjs');
  const { createHash } = await import('node:crypto');
  const { mkdirSync } = await import('node:fs');
  // The system picks the port: a random one can fall in a block Windows reserves (EACCES).
  const srv = await ts.start(0, 3);
  // A little slower than the loopback allows, so all three are active together for a while.
  ts.state.blockDelayMs = 4;
  const dir = mkdtempSync(join(tmpdir(), 'tb-bench-torrents-'));
  const dlDir = join(dir, 'downloads');
  mkdirSync(dlDir);
  const made = [0, 1, 2].map((i) => ts.makeTorrent({
    name: `bench-${i}`,
    files: [{ path: ['part-a.bin'], data: ts.sample(24 * 1048576, i * 3 + 1) }, { path: ['part-b.bin'], data: ts.sample(8 * 1048576, i * 3 + 2) }],
    pieceLength: 256 * 1024,
    tracker: srv.announce,
  }));
  const paths = made.map((t, i) => {
    const f = join(dir, `bench-${i}.torrent`);
    writeFileSync(f, t.torrent);
    return f;
  });
  const profile = fresh();
  const r = await launch({
    TB_NO_RESTORE: '1', TB_BENCH_SCENARIO: 'torrent', TB_BENCH_SETTLE_MS: '2000', TB_TORRENT_OFFLINE: '1',
    TB_BENCH_TORRENTS: paths.join(','), TB_BENCH_DOWNLOAD_DIR: dlDir,
  }, profile);
  const sha = (b) => createHash('sha256').update(b).digest('hex');
  const verified = made.every((t) => t.files.every((f) => {
    const p = join(dlDir, t.name, ...f.path);
    return existsSync(p) && sha(readFileSync(p)) === sha(f.data);
  }));
  results.torrent = { ...r, filesVerified: verified, totalMB: Math.round(made.reduce((s, t) => s + t.data.length, 0) / 1048576) };
  srv.close();
  removeProfile(profile);
  rmSync(dir, { recursive: true, force: true });
}

server.close();
writeFileSync(outFile, JSON.stringify(results, null, 2));

const mb = (m) => (m == null ? 'n/a' : `${m.totalWorkingSetMB} MB${m.totalPrivateMB != null ? ` (private ${m.totalPrivateMB} MB)` : ''}`);
console.log(`\nTreeBrower benchmark – ${results.machine.platform} ${results.machine.arch}, ${results.machine.cpu}, ${results.machine.totalMemGB} GB`);
console.log(`Electron ${results.versions?.electron ?? ''}, Chromium ${results.versions?.chrome}`);
if (results.startup) console.log(`Startup (spawn → window ready), first launch: ${results.startup.firstLaunchSpawnToReadyMs} ms; warm median of ${runs}: ${results.startup.warmMedianSpawnToReadyMs} ms`);
if (results.blank) console.log(`One blank tab: ${mb(results.blank.metrics)}, ${results.blank.metrics.processes.length} processes, idle CPU ${results.blank.idleCpuPercent}%`);
if (results.restore1) console.log(`Restore 1 tab: ${mb(results.restore1.metrics)}; restore 20 tabs (awake ${results.restore20.awakeTabs}): ${mb(results.restore20.metrics)}`);
if (results.sleep) console.log(`Sleep 10 tabs: ${mb(results.sleep.before)} → ${mb(results.sleep.after)} (${results.sleep.sleptTabs} slept)`);
if (results.leak) console.log(`Leak, 50 tabs opened and closed: ${mb(results.leak.before)} → ${mb(results.leak.after)}`);
if (results.pageload) console.log(`Ad-heavy page: load median ${results.pageload.medianLoadMs} ms (${results.pageload.loadMs.join(', ')}); ${mb(results.pageload.metrics)}, ${results.pageload.metrics.processes.length} processes, idle CPU ${results.pageload.idleCpuPercent}%`);
if (results.torrent) {
  const t = results.torrent;
  console.log(`Torrents, 3 at once (${t.totalMB} MB, local seeder): ${t.error ? `ERROR ${t.error}` : `${t.downloadMs} ms, helper peak ${t.helperPeakRssMB} MB, main during ${t.mainPeakPrivateDuringMB} MB (before ${t.mainBefore?.privateMB} MB), files verified: ${t.filesVerified}, helper stopped when idle: ${t.helperStoppedWhenIdle}`}`);
}
console.log(`\nRaw results: ${outFile}`);
// The torrent run is also the packaged app's check that it starts its helper and that the
// files arrive intact: a failure there fails the benchmark (and the CI step that runs it).
if (results.torrent && (results.torrent.error || !results.torrent.filesVerified || !results.torrent.helperStoppedWhenIdle)) {
  console.error('Torrent check failed: the packaged app did not download the torrents intact, or left its helper running.');
  process.exitCode = 1;
}

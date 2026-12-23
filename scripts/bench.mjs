// Benchmarks the packaged app. Every number comes from app.getAppMetrics() inside the app
// (see src/main/test-hooks.ts) or from wall-clock timing of a real launch.
// Usage: node scripts/bench.mjs [--app <path to executable>] [--runs 5] [--out bench-results.json]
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
if (!existsSync(app)) {
  console.error(`App not found: ${app}. Build it first (npm run dist:mac or dist:win).`);
  process.exit(1);
}

const page = (title) => `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:system-ui;max-width:720px;margin:40px auto">
<h1>${title}</h1>${'<p>TreeBrower benchmark page. A few paragraphs of ordinary text, like a typical article.</p>'.repeat(60)}</body>`;

const server = createServer((req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(page(`Bench ${req.url}`));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

function launch(env, profile) {
  const out = join(profile, `bench-${Date.now()}.json`);
  return new Promise((resolve, reject) => {
    const spawnTs = Date.now();
    const child = spawn(app, [], {
      env: { ...process.env, TB_USER_DATA: profile, TB_BENCH_OUT: out, TB_SPAWN_TS: String(spawnTs), ...env },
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
};

// 1. Startup: first launch (new profile), then warm launches on the same profile.
{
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
{
  const profile = fresh();
  await launch({ TB_NO_RESTORE: '1', TB_BENCH_SETTLE_MS: '500' }, profile);
  const r = await launch({ TB_NO_RESTORE: '1', TB_BENCH_SCENARIO: 'blank', TB_BENCH_SETTLE_MS: '8000' }, profile);
  results.blank = { metrics: r.metrics, idleCpuPercent: r.idleCpuPercent };
  removeProfile(profile);
}

// 3. Session restore: 1 tab vs 20 tabs (1 active).
for (const n of [1, 20]) {
  const profile = fresh();
  await launch({ TB_NO_RESTORE: '1', TB_BENCH_SETTLE_MS: '500' }, profile);
  seedSession(profile, n);
  const r = await launch({ TB_BENCH_SCENARIO: 'restore', TB_BENCH_SETTLE_MS: '8000' }, profile);
  results[`restore${n}`] = { tabs: r.tabs, awakeTabs: r.awakeTabs, metrics: r.metrics, idleCpuPercent: r.idleCpuPercent, spawnToReadyMs: r.spawnToReadyMs };
  removeProfile(profile);
}

// 4. Sleeping tabs: 10 loaded background tabs, then all put to sleep.
{
  const profile = fresh();
  const r = await launch({ TB_NO_RESTORE: '1', TB_BENCH_SCENARIO: 'sleep', TB_BENCH_URL: `${base}/sleep`, TB_BENCH_SETTLE_MS: '5000' }, profile);
  results.sleep = { sleptTabs: r.sleptTabs, before: r.before, after: r.after };
  removeProfile(profile);
}

// 5. Leak: open and close 50 tabs.
{
  const profile = fresh();
  const r = await launch({ TB_NO_RESTORE: '1', TB_BENCH_SCENARIO: 'leak', TB_BENCH_URL: `${base}/leak`, TB_BENCH_SETTLE_MS: '5000' }, profile);
  results.leak = { before: r.before, after: r.after, liveTabs: r.liveTabs, trackedWebContents: r.trackedWebContents };
  removeProfile(profile);
}

server.close();
writeFileSync(outFile, JSON.stringify(results, null, 2));

const mb = (m) => (m == null ? 'n/a' : `${m.totalWorkingSetMB} MB${m.totalPrivateMB != null ? ` (private ${m.totalPrivateMB} MB)` : ''}`);
console.log(`\nTreeBrower benchmark – ${results.machine.platform} ${results.machine.arch}, ${results.machine.cpu}, ${results.machine.totalMemGB} GB`);
console.log(`Electron ${results.versions?.electron}, Chromium ${results.versions?.chrome}`);
console.log(`Startup (spawn → window ready), first launch: ${results.startup.firstLaunchSpawnToReadyMs} ms; warm median of ${runs}: ${results.startup.warmMedianSpawnToReadyMs} ms`);
console.log(`One blank tab: ${mb(results.blank.metrics)}, ${results.blank.metrics.processes.length} processes, idle CPU ${results.blank.idleCpuPercent}%`);
console.log(`Restore 1 tab: ${mb(results.restore1.metrics)}; restore 20 tabs (awake ${results.restore20.awakeTabs}): ${mb(results.restore20.metrics)}`);
console.log(`Sleep 10 tabs: ${mb(results.sleep.before)} → ${mb(results.sleep.after)} (${results.sleep.sleptTabs} slept)`);
console.log(`Leak, 50 tabs opened and closed: ${mb(results.leak.before)} → ${mb(results.leak.after)}`);
console.log(`\nRaw results: ${outFile}`);

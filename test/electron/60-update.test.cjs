// "Check for updates": checks, downloads, verification, install, errors and IPC access,
// against the mock GitHub in updateserver.cjs.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { app } = require('electron');
const { loaded, openLoaded } = require('./helpers.cjs');

// The running version: package.json's in the app, Electron's own when the test runner starts
// Electron directly. The mock release is always one major version newer.
const NEWER = `${Number(app.getVersion().split('.')[0]) + 1}.0.0`;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The installer this computer should get (the rule the app follows, written out again). */
function expectedInstaller(v) {
  if (process.platform === 'darwin') return `TreeBrower-${v}-mac-${process.arch === 'arm64' || app.runningUnderARM64Translation ? 'arm64' : 'x64'}.dmg`;
  return `TreeBrower-${v}-win-x64.exe`;
}

function updatesDir() {
  return path.join(app.getPath('userData'), 'updates');
}

function filesIn(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/** Puts the controller back to its first state, and the mock server back to a newer release. */
function reset(tb, upd) {
  const u = tb.ctx.updates;
  u.cancel();
  Object.assign(u, { status: 'idle', latest: null, choice: null, error: null, file: null, dismissed: false, progress: null, lastCheck: 0 });
  u.actions = { open: async () => 'test: not opened', quit: () => {} };
  upd.reset();
  upd.state.version = NEWER;
  fs.rmSync(updatesDir(), { recursive: true, force: true });
}

async function settingsTab(tb, w) {
  const t = w.openInNewTab('treebrower://settings/#about', true);
  await loaded(tb, t, 'settings');
  return t;
}

const js = (t, code) => t.wc.executeJavaScript(code);

test('updates: newer, same and older versions; never a downgrade, draft or pre-release', async ({ tb, win, upd, assert }) => {
  reset(tb, upd);
  const u = tb.ctx.updates;
  const current = app.getVersion();

  await u.check(false);
  assert.equal(u.info.status, 'available');
  assert.equal(u.info.latest.version, NEWER);
  assert.equal(u.info.latest.installer, expectedInstaller(NEWER));
  assert.equal(u.info.latest.notes, 'New: a faster browser\n\n• one\n• two');
  assert.equal(u.badge, NEWER);
  assert.ok(u.info.lastCheck > 0);
  // The menu button shows a dot with a text label.
  const ui = win().ui.webContents;
  await tb.waitFor(() => win().uiState().updateVersion === NEWER);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(await ui.executeJavaScript(`document.getElementById('update-badge').hidden`), false);
  assert.match(await ui.executeJavaScript(`document.getElementById('menu').getAttribute('aria-label')`), new RegExp(`${esc(NEWER)} is available`));
  // Nothing is downloaded by a check.
  assert.equal(upd.state.assetHits.length, 0);
  // No cookies, token or browser details are sent to GitHub.
  const h = upd.state.apiHits.at(-1).headers;
  assert.equal(h.cookie, undefined);
  assert.equal(h.authorization, undefined);
  assert.equal(h['user-agent'], 'TreeBrower');
  assert.equal(h.referer, undefined);

  for (const [version, extra] of [[current, {}], ['1.0.0', {}], ['0.9.9', {}], [NEWER, { draft: true }], [NEWER, { prerelease: true }], [`${NEWER}-beta.1`, {}]]) {
    Object.assign(upd.state, { version, draft: false, prerelease: false, ...extra });
    await u.check(false);
    assert.equal(u.info.status, 'up-to-date', `${version} ${JSON.stringify(extra)}`);
    assert.equal(u.info.latest, null);
    assert.equal(u.badge, null);
  }
  await tb.waitFor(() => win().uiState().updateVersion === null);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(await ui.executeJavaScript(`document.getElementById('update-badge').hidden`), true);
});

test('updates: download, verification, the downloads warning and install', async ({ tb, win, upd, base, assert }) => {
  reset(tb, upd);
  const u = tb.ctx.updates;
  await u.check(false);
  assert.equal(u.info.status, 'available');
  await u.download();
  assert.equal(u.info.status, 'ready', JSON.stringify(u.info.error));
  const name = expectedInstaller(NEWER);
  const file = u.downloadedFile;
  assert.equal(path.dirname(file), updatesDir());
  assert.equal(path.basename(file), name);
  assert.deepEqual(filesIn(updatesDir()), [name], 'no partial files left');
  assert.equal(upd.sha256(fs.readFileSync(file)), upd.sha256(upd.bytesOf(name)));
  // The download went to the release URL, then followed the redirect, with no cookies.
  assert.ok(upd.state.assetHits.some((x) => x.path.endsWith(`/releases/download/v${NEWER}/${name}`)));
  assert.ok(upd.state.assetHits.every((x) => x.headers.cookie === undefined));
  if (process.platform === 'darwin') {
    // Marked as downloaded from the internet, so Gatekeeper checks what is installed from it.
    assert.match(execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', file], { encoding: 'utf8' }), /^0081;[0-9a-f]+;TreeBrower;/);
  }
  if (process.platform === 'win32') {
    assert.match(fs.readFileSync(`${file}:Zone.Identifier`, 'utf8'), /ZoneId=3/);
  }

  // While a normal download runs, install asks first and does nothing.
  const opened = [];
  let quit = 0;
  u.actions = { open: async (p) => { opened.push(p); return ''; }, quit: () => { quit++; } };
  const w = win();
  const page = await openLoaded(tb, w, `${base}/page?dl`, true);
  page.wc.downloadURL(`${base}/slow.bin`);
  await tb.waitFor(() => tb.ctx.downloads.activeCount > 0, 10000);
  const first = await u.install(false);
  assert.ok(first.runningDownloads >= 1);
  assert.deepEqual(opened, []);
  const second = await u.install(true);
  assert.equal(second.runningDownloads, 0);
  assert.deepEqual(opened, [file]);
  for (const r of tb.ctx.downloads.list(false)) if (r.state === 'progressing') tb.ctx.downloads.action(r.id, 'cancel', false);
  await tb.waitFor(() => tb.ctx.downloads.activeCount === 0, 10000);
  w.closeTab(page);
  if (process.platform === 'win32') {
    // Windows: the session is saved, then TreeBrower quits so the installer can replace it.
    await tb.waitFor(() => quit === 1, 3000);
    const saved = JSON.parse(fs.readFileSync(tb.ctx.sessionStore.path, 'utf8'));
    assert.ok(saved.windows[0].tabs.length >= 1);
  } else {
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(quit, 0, 'macOS: TreeBrower stays open; the user replaces the app');
  }

  // A file changed after verification is deleted and never opened.
  fs.appendFileSync(file, 'x');
  opened.length = 0;
  const r = await u.install(true);
  assert.equal(r.info.status, 'error');
  assert.equal(r.info.error.kind, 'verify');
  assert.deepEqual(opened, []);
  assert.equal(fs.existsSync(file), false);
});

test('updates: a cancelled download leaves nothing behind', async ({ tb, upd, assert }) => {
  reset(tb, upd);
  const u = tb.ctx.updates;
  upd.state.slow = true;
  await u.check(false);
  const running = u.download();
  await tb.waitFor(() => u.info.status === 'downloading' && (u.info.progress?.received ?? 0) > 0, 10000);
  u.cancel();
  await running;
  assert.equal(u.info.status, 'available');
  assert.equal(u.info.error, null);
  assert.equal(u.downloadedFile, null);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(filesIn(updatesDir()), []);
});

test('updates: wrong size, wrong digest and missing digest are rejected and deleted', async ({ tb, upd, assert }) => {
  const u = tb.ctx.updates;
  for (const [key, value] of [['digest', 'wrong'], ['size', 'wrong']]) {
    reset(tb, upd);
    upd.state[key] = value;
    await u.check(false);
    assert.equal(u.info.status, 'available', key);
    await u.download();
    assert.equal(u.info.status, 'error', key);
    assert.equal(u.info.error.kind, 'verify', key);
    assert.match(u.info.error.message, /deleted and not opened/);
    assert.equal(u.info.releasesUrl, 'https://github.com/sekliheng/TreeBrower/releases');
    assert.equal(u.downloadedFile, null);
    assert.deepEqual(filesIn(updatesDir()), [], `${key}: nothing left on disk`);
  }
  // No digest: nothing is downloaded at all.
  reset(tb, upd);
  upd.state.digest = 'missing';
  await u.check(false);
  assert.equal(u.info.status, 'error');
  assert.equal(u.info.error.kind, 'verify');
  await u.download();
  assert.equal(upd.state.assetHits.length, 0);
  assert.deepEqual(filesIn(updatesDir()), []);
});

test('updates: offline, rate limit, bad answers, no installer and bad redirects are clear errors', async ({ tb, upd, assert }) => {
  const u = tb.ctx.updates;
  const api = process.env.TB_UPDATE_API_URL;
  reset(tb, upd);
  process.env.TB_UPDATE_API_URL = 'http://127.0.0.1:1/repos/sekliheng/TreeBrower/releases/latest';
  try {
    await u.check(false);
  } finally {
    process.env.TB_UPDATE_API_URL = api;
  }
  assert.equal(u.info.status, 'error');
  assert.equal(u.info.error.kind, 'offline');
  assert.match(u.info.error.message, /internet connection/);
  assert.equal(u.info.error.retry, 'check');

  const cases = [['api', 'ratelimit', 'rate-limit', /limit.*Try again after/], ['api', 'badjson', 'bad-response', /not valid JSON/], ['api', 'badshape', 'bad-response', /unexpected answer/], ['api', 'notfound', 'bad-response', /no published/], ['installers', 'none', 'no-installer', /no installer for this computer/]];
  for (const [key, value, kind, message] of cases) {
    reset(tb, upd);
    upd.state[key] = value;
    await u.check(false);
    assert.equal(u.info.status, 'error', value);
    assert.equal(u.info.error.kind, kind, value);
    assert.match(u.info.error.message, message);
  }

  // A redirect to a host that is not GitHub is never followed.
  reset(tb, upd);
  upd.state.redirect = 'evil';
  await u.check(false);
  await u.download();
  assert.equal(u.info.status, 'error');
  assert.equal(u.info.error.kind, 'download');
  assert.match(u.info.error.message, /not GitHub/);
  assert.equal(upd.state.assetHits.filter((x) => x.evil).length, 0);
  assert.deepEqual(filesIn(updatesDir()), []);
  // "Try again" repeats the download.
  upd.state.redirect = 'ok';
  await u.retry();
  assert.equal(u.info.status, 'ready');
});

test('updates: quiet daily checks show no errors, respect the setting and run once a day', async ({ tb, upd, assert }) => {
  const u = tb.ctx.updates;
  const s = tb.ctx.settings;
  reset(tb, upd);
  upd.state.api = 'ratelimit';
  await u.quietCheck();
  assert.equal(upd.state.apiHits.length, 1);
  assert.equal(u.info.status, 'idle', 'a failed quiet check shows nothing');
  assert.equal(u.info.error, null);

  upd.state.api = 'ok';
  await u.quietCheck();
  assert.equal(upd.state.apiHits.length, 2);
  assert.equal(u.info.status, 'available');
  assert.equal(u.badge, NEWER);
  await u.quietCheck();
  assert.equal(upd.state.apiHits.length, 2, 'not again on the same day');
  assert.ok(JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'update-check.json'), 'utf8')).lastCheck > 0);

  reset(tb, upd);
  s.set('autoCheckUpdates', false);
  try {
    await u.quietCheck();
    assert.equal(upd.state.apiHits.length, 0, 'setting off: no quiet check');
  } finally {
    s.set('autoCheckUpdates', true);
  }
});

test('updates: Later hides the menu dot until the user checks again', async ({ tb, win, upd, assert }) => {
  reset(tb, upd);
  const u = tb.ctx.updates;
  await u.check(false);
  assert.equal(u.badge, NEWER);
  u.later();
  assert.equal(u.badge, null);
  assert.equal(win().uiState().updateVersion, null);
  assert.equal(u.info.status, 'available');
  await u.quietCheck();
  assert.equal(u.badge, null, 'a quiet check of the same version keeps it hidden');
  await u.check(false);
  assert.equal(u.badge, NEWER);
});

test('updates: only the Settings page can use the update functions', async ({ tb, win, upd, base, assert }) => {
  reset(tb, upd);
  const w = win();
  const page = await openLoaded(tb, w, `${base}/page?upd`, true);
  assert.equal(await js(page, 'typeof window.tb'), 'undefined', 'websites have no bridge at all');
  const history = w.openInNewTab('treebrower://history/', true);
  await loaded(tb, history, 'history');
  const call = (t, ch, p) => js(t, `tb.invoke(${JSON.stringify(ch)}, ${JSON.stringify(p ?? null)}).then(() => 'ok', (e) => String(e))`);
  for (const ch of ['update:get', 'update:check', 'update:download', 'update:install']) {
    assert.match(await call(history, ch, ch === 'update:install' ? { confirmed: true } : undefined), /Not allowed/, ch);
  }
  const settings = await settingsTab(tb, w);
  assert.match(await call(settings, 'update:download', { url: 'https://evil.example/x.dmg' }), /Invalid input/);
  assert.match(await call(settings, 'update:install', { confirmed: true, path: '/bin/sh' }), /Invalid input/);
  assert.match(await call(settings, 'update:install', { confirmed: 'yes' }), /Invalid input/);
  assert.match(await call(settings, 'update:check', { url: 'http://127.0.0.1/' }), /Invalid input/);
  assert.equal(upd.state.apiHits.length, 0);
  assert.equal(upd.state.assetHits.length, 0);
  for (const t of [page, history, settings]) w.closeTab(t);
});

test('updates: Settings shows each state; notes stay plain text; the menu command checks', async ({ tb, win, upd, assert }) => {
  reset(tb, upd);
  upd.state.body = 'Fixes <img src=x onerror="document.title=\'pwned\'"> and **bold** <script>document.title="pwned"</script>';
  const w = win();
  const u = tb.ctx.updates;
  // The menu item (app menu and toolbar menu): opens Settings > About and starts a check.
  tb.runCommand(w, 'check-updates');
  await tb.waitFor(() => w.active?.url.startsWith('treebrower://settings/') && !w.active.loading, 10000);
  const t = w.active;
  await tb.waitFor(() => u.info.status === 'available', 10000);
  const text = async () => js(t, `document.getElementById('update')?.innerText ?? ''`);
  let shown = '';
  for (let i = 0; i < 40 && !new RegExp(`Version ${esc(NEWER)} is available`).test(shown); i++) {
    await new Promise((r) => setTimeout(r, 100));
    shown = await text();
  }
  assert.match(shown, new RegExp(`Version ${esc(NEWER)} is available`));
  assert.match(shown, /Fixes\s+and bold/);
  assert.equal(await js(t, `document.querySelectorAll('#update img, #update script, #update b').length`), 0);
  assert.notEqual(await js(t, 'document.title'), 'pwned');
  assert.equal(await js(t, `document.querySelector('#update .update-status').getAttribute('role')`), 'status');
  assert.equal(await js(t, `location.hash`), '#about');

  // Download from the page, with the keyboard focus on the button.
  await js(t, `document.querySelector('[data-action="download"]').focus(); document.querySelector('[data-action="download"]').click()`);
  await tb.waitFor(() => u.info.status === 'ready', 10000);
  for (let i = 0; i < 40 && !/ready to install/.test(shown); i++) {
    await new Promise((r) => setTimeout(r, 100));
    shown = await text();
  }
  assert.match(shown, new RegExp(`Version ${esc(NEWER)} is ready to install`));
  assert.match(shown, process.platform === 'win32' ? /Restart and install/ : /Open installer/);
  if (process.platform === 'darwin') assert.match(shown, /drag TreeBrower into the Applications folder/i);
  assert.equal(await js(t, `document.activeElement?.dataset.action ?? ''`), 'install', 'focus stays in the section');

  // An error shows a title, the reason, "Try again" and the releases page.
  reset(tb, upd);
  upd.state.api = 'ratelimit';
  await js(t, `tb.invoke('update:check')`);
  await tb.waitFor(() => u.info.status === 'error', 10000);
  for (let i = 0; i < 40 && !/Try again/.test(shown); i++) {
    await new Promise((r) => setTimeout(r, 100));
    shown = await text();
  }
  assert.match(shown, /GitHub is not answering update checks/);
  assert.match(shown, /Try again/);
  assert.match(shown, /Open the releases page on GitHub/);
  assert.equal(await js(t, `document.querySelector('#update a').href`), 'https://github.com/sekliheng/TreeBrower/releases');
  assert.equal(await js(t, `!!document.querySelector('#update .update-status svg')`), true, 'a warning icon, not color alone');
  w.closeTab(t);
});

test('updates: old update files are deleted at the next startup', async ({ assert }) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-upd-'));
  const dir = path.join(profile, 'updates');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'TreeBrower-0.0.1-mac-arm64.dmg'), 'old');
  fs.writeFileSync(path.join(dir, 'TreeBrower-0.0.2-win-x64.exe.part'), 'partial');
  const out = path.join(profile, 'bench.json');
  const child = spawn(process.execPath, [path.join(__dirname, '..', '..')], {
    env: { ...process.env, TB_USER_DATA: profile, TB_HIDDEN: '1', TB_TEST_HOOKS: '', TB_NO_RESTORE: '1', TB_BENCH_OUT: out, TB_BENCH_SCENARIO: 'adblock', TB_BENCH_SETTLE_MS: '300', TB_BENCH_URL: '' },
    stdio: 'ignore',
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('child timed out')); }, 60000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
  assert.ok(fs.existsSync(out), 'the app started and finished');
  assert.equal(fs.existsSync(dir), false, 'old update files are gone');
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* left in the temp folder */
  }
});

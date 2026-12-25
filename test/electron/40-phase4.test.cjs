const path = require('node:path');
const fs = require('node:fs');
const https = require('node:https');
const { nativeTheme } = require('electron');
const { loaded, openLoaded } = require('./helpers.cjs');

test('settings: theme, bookmarks bar and sleep time apply at once', async ({ tb, win, assert }) => {
  const w = win();
  tb.ctx.settings.set('theme', 'dark');
  assert.equal(nativeTheme.themeSource, 'dark');
  tb.ctx.settings.set('theme', 'light');
  assert.equal(nativeTheme.themeSource, 'light');
  tb.ctx.settings.set('theme', 'system');
  const h = w.uiHeight();
  tb.ctx.settings.set('showBookmarksBar', true);
  assert.equal(w.uiHeight(), h + 30);
  tb.ctx.settings.set('showBookmarksBar', false);
  assert.throws(() => tb.ctx.settings.set('sleepMinutes', 7));
  assert.throws(() => tb.ctx.settings.set('homepage', 'javascript:alert(1)'));
  tb.ctx.settings.set('homepage', 'https://example.org/');
  assert.equal(tb.ctx.settings.get('homepage'), 'https://example.org/');
  tb.ctx.settings.set('homepage', '');
  assert.equal(tb.ctx.settings.get('homepage'), 'treebrower://newtab/');
});

test('permissions: denied by default, asked per site, answer remembered', async ({ tb, base, win, sleep, assert }) => {
  const w = win();
  const t = await openLoaded(tb, w, `${base}/page?perm`);
  const origin = new URL(base).origin;
  // Electron's check handler is yes/no only, so an undecided site reads as "denied" until it asks.
  assert.equal(await t.wc.executeJavaScript("navigator.permissions.query({name:'notifications'}).then(p => p.state)"), 'denied');
  const ask = t.wc.executeJavaScript('Notification.requestPermission()', true);
  await tb.waitFor(() => tb.ctx.permissions.pendingCount === 1, 5000);
  const prompt = tb.ctx.permissions.promptFor(t);
  assert.equal(prompt.origin, origin);
  assert.match(prompt.what, /notifications/);
  assert.equal(w.overlay.mode, 'permission');
  tb.ctx.permissions.respond(prompt.id, true, w.id);
  assert.equal(await ask, 'granted');
  tb.ctx.db.flush();
  assert.deepEqual(tb.ctx.permissions.list().find((p) => p.origin === origin), { origin, permission: 'notifications', allowed: true });
  // Remembered: no second prompt.
  assert.equal(await t.wc.executeJavaScript('Notification.requestPermission()', true), 'granted');
  assert.equal(tb.ctx.permissions.pendingCount, 0);
  // Navigating away denies anything still waiting.
  tb.ctx.permissions.reset(origin, 'notifications');
  const ask2 = t.wc.executeJavaScript('Notification.requestPermission()', true);
  await tb.waitFor(() => tb.ctx.permissions.pendingCount === 1, 5000);
  t.navigate(`${base}/page?perm2`);
  assert.notEqual(await ask2.catch(() => 'page gone'), 'granted');
  await loaded(tb, t, 'perm2');
  assert.equal(tb.ctx.permissions.pendingCount, 0);
  await sleep(100);
  w.closeTab(t);
});

test('private window: in-memory session, no history, nothing kept after close', async ({ tb, base, sleep, assert }) => {
  await sleep(300);
  const historyBefore = tb.ctx.stores.history.count();
  const p = tb.openWindow({ isPrivate: true });
  await tb.waitFor(() => p.uiReadyAt > 0, 10000);
  assert.equal(p.webSession.isPersistent(), false);
  assert.notEqual(p.webSession, tb.ctx.webSession);
  assert.equal(p.uiState().private, true);
  const t = p.active;
  p.navigateInput(`${base}/page?private`);
  await loaded(tb, t, 'private');
  await t.wc.executeJavaScript("document.cookie = 'secret=1; max-age=3600'; localStorage.setItem('k', 'v'); 1");
  tb.ctx.db.flush();
  assert.equal(tb.ctx.stores.history.count(), historyBefore, 'no history from private windows');
  const cookies = await p.webSession.cookies.get({});
  assert.ok(cookies.some((c) => c.name === 'secret'));
  assert.equal((await tb.ctx.webSession.cookies.get({ name: 'secret' })).length, 0, 'normal session does not see it');
  const oldSession = p.webSession;
  p.close();
  await sleep(800);
  assert.equal((await oldSession.cookies.get({})).length, 0, 'private cookies cleared on close');
  const p2 = tb.openWindow({ isPrivate: true });
  await tb.waitFor(() => p2.uiReadyAt > 0, 10000);
  assert.notEqual(p2.webSession, oldSession, 'next private window gets a fresh session');
  assert.equal((await p2.webSession.cookies.get({})).length, 0);
  p2.close();
  await sleep(300);
  // In-memory sessions leave no partition folder on disk.
  const parts = path.join(require('electron').app.getPath('userData'), 'Partitions');
  const onDisk = fs.existsSync(parts) ? fs.readdirSync(parts) : [];
  assert.equal(onDisk.some((d) => d.startsWith('private')), false, `private data on disk: ${onDisk}`);
  // Session file never contains private tabs.
  tb.ctx.sessionStore.saveNow();
  const saved = fs.existsSync(tb.ctx.sessionStore.path) ? fs.readFileSync(tb.ctx.sessionStore.path, 'utf8') : '';
  assert.equal(saved.includes('private'), false);
});

test('certificate errors show an error page and are never bypassed', async ({ tb, win, sleep, assert }) => {
  // A committed self-signed test certificate (test/fixtures): any untrusted certificate must fail.
  const fx = path.join(__dirname, '..', 'fixtures');
  const srv = https.createServer({ key: fs.readFileSync(path.join(fx, 'selfsigned-key.pem')), cert: fs.readFileSync(path.join(fx, 'selfsigned-cert.pem')) }, (_q, r) => r.end('<title>should not load</title>secret'));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const w = win();
  const t = w.newTab();
  w.navigateInput(`https://127.0.0.1:${srv.address().port}/`);
  await tb.waitFor(() => t.error !== null, 10000);
  assert.equal(t.error.kind, 'cert');
  assert.equal(t.security, 'cert-error');
  assert.equal(w.uiState().nav.security, 'cert-error');
  assert.ok(t.errorView);
  await sleep(500);
  const text = await t.errorView.webContents.executeJavaScript('document.body.innerText');
  assert.match(text, /not private/);
  assert.equal(/should not load|secret/.test(await t.wc.executeJavaScript('document.documentElement.innerText').catch(() => '')), false);
  w.closeTab(t);
  srv.close();
});

test('fullscreen: a page that leaves fullscreen by itself really leaves it, and the window too', async ({ tb, base, win, sleep, assert }) => {
  const w = win();
  // Fullscreen needs a window that draws.
  if (!w.win.isVisible()) w.win.showInactive();
  const t = w.openInNewTab(`${base}/page?fullscreen`, true);
  await tb.waitFor(() => t.wc && !t.loading, 10000);
  const js = (code) => t.wc.executeJavaScript(code, true);
  const round = async (what, settle) => {
    await js("(() => { window.__fs = false; document.documentElement.requestFullscreen().then(() => { window.__fs = true; }, () => {}); return true; })()");
    await tb.waitFor(() => js('window.__fs === true'), 8000);
    // On macOS the window animates into fullscreen: leave during that, or after it.
    if (settle) {
      await tb.waitFor(() => w.win.isFullScreen(), 8000);
      await sleep(1500);
    }
    // The page's own exit button: its promise settles and the page leaves fullscreen.
    await js("(() => { window.__ex = 'pending'; document.exitFullscreen().then(() => { window.__ex = 'ok'; }, (e) => { window.__ex = String(e); }); return true; })()");
    await tb.waitFor(() => js("window.__ex === 'ok' && !document.fullscreenElement"), 8000).catch(async () => assert.fail(`${what}: the page is still fullscreen (window fullscreen: ${w.win.isFullScreen()}, focused: ${w.win.isFocused()}, visible: ${w.win.isVisible()}; page: ${await js("JSON.stringify({ ex: window.__ex, el: !!document.fullscreenElement, w: innerWidth, h: innerHeight })")})`));
    await tb.waitFor(() => !w.win.isFullScreen(), 8000).catch(() => assert.fail(`${what}: the window is still fullscreen`));
    await sleep(1000);
    assert.equal(w.win.isFullScreen(), false, `${what}: the window stays out of fullscreen`);
  };
  await round('left at once', false);
  await round('left after the window was in', true);
  w.closeTab(t);
});

// Inspect and View Page Source.
const { webContents } = require('electron');
const { loaded, openLoaded } = require('./helpers.cjs');

const liveWebContents = () => webContents.getAllWebContents().filter((x) => !x.isDestroyed()).length;

test('view source: opens next to the tab, same session, only when the user asks', async ({ tb, base, win, sleep, assert }) => {
  const w = win();
  const t = await openLoaded(tb, w, `${base}/page?src`);
  const other = await openLoaded(tb, w, `${base}/page?other`, false);
  w.setActive(t);
  const idx = w.tabs.indexOf(t);
  tb.runCommand(w, 'view-source');
  const src = w.tabs[idx + 1];
  assert.notEqual(src, other);
  await tb.waitFor(() => src.wc && !src.loading, 10000);
  assert.equal(src.url, `view-source:${base}/page?src`);
  assert.equal(src.wc.session, t.wc.session);
  assert.equal(w.active, src);
  // The source tab itself has no "view source of the source".
  const n = w.tabs.length;
  tb.runCommand(w, 'view-source');
  assert.equal(w.tabs.length, n);
  // Typed in the address bar.
  w.navigateInput(`view-source:${base}/page?typed`);
  await loaded(tb, src, 'typed');
  assert.match(src.wc.getURL(), /^view-source:/);
  // Internal pages have no source to show.
  w.closeTab(src);
  const s = w.openInNewTab('treebrower://settings/', true);
  await tb.waitFor(() => s.wc && !s.loading, 10000);
  const before = w.tabs.length;
  tb.runCommand(w, 'view-source');
  assert.equal(w.tabs.length, before);
  for (const x of [t, other, s]) w.closeTab(x);
});

test('view source in a private window stays private', async ({ tb, base, assert }) => {
  const pw = tb.openWindow({ isPrivate: true });
  await tb.waitFor(() => pw.uiReadyAt > 0 && pw.active?.wc, 10000);
  pw.navigateInput(`${base}/page?private-src`);
  await loaded(tb, pw.active, 'private-src');
  const t = pw.active;
  pw.openViewSource(t);
  const src = pw.active;
  await tb.waitFor(() => src.wc && !src.loading, 10000);
  assert.equal(src.wc.session, t.wc.session);
  assert.notEqual(src.wc.session, tb.ctx.webSession);
  assert.equal(tb.ctx.stores.history.query({ text: 'private-src' }).length, 0);
  pw.close();
  await tb.waitFor(() => pw.isClosed, 5000);
});

test('a sleeping view-source tab wakes to its source', async ({ tb, base, win, assert }) => {
  const w = win();
  const t = await openLoaded(tb, w, `${base}/page?sleepsrc`);
  const src = w.openViewSource(t);
  await tb.waitFor(() => src.wc && !src.loading, 10000);
  w.setActive(t);
  assert.equal(await src.sleep(), true);
  w.setActive(src);
  await tb.waitFor(() => src.wc && !src.loading, 10000);
  assert.match(src.wc.getURL(), /^view-source:.*sleepsrc/);
  w.closeTab(src);
  w.closeTab(t);
});

test('DevTools: websites only, created when opened, released when closed', async ({ tb, base, win, sleep, assert }) => {
  const w = win();
  const t = await openLoaded(tb, w, `${base}/page?inspect`);
  assert.equal(t.canInspect, true);
  assert.equal(t.wc.devToolsWebContents, null, 'not created before they are opened');
  const before = liveWebContents();
  t.inspect({ x: 20, y: 20 });
  await tb.waitFor(() => t.wc.isDevToolsOpened() && t.wc.devToolsWebContents, 10000);
  const dt = t.wc.devToolsWebContents;
  assert.equal(liveWebContents(), before + 1);
  // A tab with open DevTools never sleeps.
  const other = w.newTab();
  assert.equal(w.active, other);
  assert.equal(await t.sleep(), false);
  assert.equal(tb.sleepBlockerOf(t), 'devtools');
  w.closeTab(other);
  w.setActive(t);
  tb.runCommand(w, 'devtools'); // F12 again: closes them
  await tb.waitFor(() => !t.wc.isDevToolsOpened(), 10000);
  await tb.waitFor(() => dt.isDestroyed(), 10000);
  await tb.waitFor(() => liveWebContents() <= before, 5000).catch(() => {});
  assert.equal(liveWebContents(), before, webContents.getAllWebContents().map((x) => `${x.getType()} ${x.getURL().slice(0, 60)}`).join(' | '));
  assert.equal(tb.sleepBlockerOf(t), 'active');
  w.closeTab(t);
});

test('DevTools stay off for internal pages and the browser UI', async ({ tb, win, sleep, assert }) => {
  const w = win();
  const s = w.openInNewTab('treebrower://history/', true);
  await tb.waitFor(() => s.wc && !s.loading, 10000);
  assert.equal(s.canInspect, false);
  s.inspect({ x: 10, y: 10 });
  tb.runCommand(w, 'devtools');
  // Even asked directly, Chromium refuses: these views were made with devTools off.
  s.wc.openDevTools({ mode: 'detach' });
  w.ui.webContents.openDevTools({ mode: 'detach' });
  w.overlay.view?.webContents?.openDevTools?.({ mode: 'detach' });
  await sleep(500);
  assert.equal(s.wc.isDevToolsOpened(), false);
  assert.equal(w.ui.webContents.isDevToolsOpened(), false);
  w.closeTab(s);
});

test('websites cannot open DevTools or view-source through shortcuts or IPC', async ({ tb, base, win, sleep, assert }) => {
  const w = win();
  const t = await openLoaded(tb, w, `${base}/page?noipc`);
  assert.equal(await t.wc.executeJavaScript('typeof tb'), 'undefined');
  // Synthetic key events from the page are not input events: no command runs.
  const n = w.tabs.length;
  await t.wc.executeJavaScript("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'u', code: 'KeyU', ctrlKey: true, metaKey: true, altKey: true }))");
  await t.wc.executeJavaScript("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'F12', code: 'F12' }))");
  await sleep(300);
  assert.equal(w.tabs.length, n);
  assert.equal(t.wc.isDevToolsOpened(), false);
  w.closeTab(t);
});

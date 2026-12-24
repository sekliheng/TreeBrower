const { loaded, openLoaded, closeAllBut } = require('./helpers.cjs');

test('web tabs are sandboxed and cannot reach IPC or Node', async ({ tb, base, win, assert }) => {
  const w = win();
  const t = await openLoaded(tb, w, `${base}/page?sec`);
  const p = t.wc.getLastWebPreferences();
  assert.equal(p.sandbox, true);
  assert.equal(p.contextIsolation, true);
  assert.equal(p.nodeIntegration, false);
  assert.equal(p.webSecurity, true);
  assert.notEqual(t.wc.session, tb.ctx.uiSession);
  assert.equal(await t.wc.executeJavaScript('[typeof tb, typeof require, typeof process].join()'), 'undefined,undefined,undefined');
  w.closeTab(t);
});

test('web pages cannot open internal pages or view-source', async ({ tb, base, win, sleep, assert }) => {
  const w = win();
  const t = await openLoaded(tb, w, `${base}/page?guard`);
  await t.wc.executeJavaScript("location.href = 'treebrower://settings/'");
  await sleep(400);
  assert.match(t.wc.getURL(), /guard/);
  await t.wc.executeJavaScript("location.href = 'view-source:" + base + "/page'");
  await sleep(400);
  assert.match(t.wc.getURL(), /guard/);
  const before = w.tabs.length;
  await t.wc.executeJavaScript("window.open('view-source:" + base + "/page')", true);
  await sleep(400);
  assert.equal(w.tabs.length, before);
  // Typed by the user, view-source works only for http and https pages.
  w.navigateInput('view-source:file:///etc/passwd');
  await sleep(200);
  assert.match(t.url, /guard/);
  w.closeTab(t);
});

test('address bar: URL, search and internal pages', async ({ tb, base, win, assert }) => {
  const w = win();
  const t = w.newTab();
  w.navigateInput(base.replace('http://', '') + '/page?typed');
  await loaded(tb, t, 'typed');
  assert.equal(t.kind, 'web');
  w.navigateInput('treebrower://history');
  await loaded(tb, t, 'history');
  assert.equal(t.kind, 'internal');
  t.goBack();
  await loaded(tb, t, 'typed');
  assert.equal(t.kind, 'web');
  assert.equal(t.canGoForward(), true);
  t.goForward();
  await loaded(tb, t, 'history');
  assert.equal(t.kind, 'internal');
  w.closeTab(t);
});

test('tabs: new, switch, reorder, pin, mute, close and reopen', async ({ tb, base, win, assert }) => {
  const w = win();
  const keep = w.tabs[0];
  const a = await openLoaded(tb, w, `${base}/page?a`);
  const b = await openLoaded(tb, w, `${base}/page?b`);
  assert.equal(w.active, b);
  w.setActive(a);
  assert.equal(w.active, a);
  w.moveTab(b, 0);
  assert.equal(w.tabs[0], b);
  w.togglePin(a);
  assert.equal(w.tabs[0], a);
  assert.equal(a.pinned, true);
  w.moveTab(keep, 0); // unpinned tabs cannot move before pinned ones
  assert.equal(w.tabs[0], a);
  a.setMuted(true);
  assert.equal(a.wc.isAudioMuted(), true);
  w.togglePin(a);
  w.closeTab(b);
  assert.equal(w.tabs.includes(b), false);
  w.reopenClosedTab();
  const re = w.active;
  await loaded(tb, re, '?b');
  assert.match(re.url, /\?b/);
  closeAllBut(w, keep);
  assert.equal(w.tabs.length, 1);
});

test('find in page and per-site zoom', async ({ tb, base, win, sleep, assert }) => {
  const w = win();
  const t = await openLoaded(tb, w, `${base}/page?find`);
  w.openFind();
  w.find('find me', true, true);
  await tb.waitFor(() => w.uiState().find.matches === 3, 5000);
  w.closeFind();
  assert.equal(w.uiState().find.open, false);
  t.zoom(1);
  assert.equal(t.wc.getZoomFactor(), 1.1);
  tb.ctx.db.flush();
  assert.equal(tb.ctx.stores.site.get(new URL(base).origin, 'zoom'), '1.1');
  const t2 = await openLoaded(tb, w, `${base}/page?zoom2`);
  await sleep(100);
  assert.equal(t2.zoomFactor, 1.1);
  t2.zoom(0);
  assert.equal(tb.ctx.stores.site.get(new URL(base).origin, 'zoom'), null);
  w.closeTab(t2);
  w.closeTab(t);
});

test('popups from pages open as tabs and keep their opener', async ({ tb, base, win, sleep, assert }) => {
  const w = win();
  const t = await openLoaded(tb, w, `${base}/popup`);
  const before = w.tabs.length;
  // After a click: the ad blocker blocks popups that no click or key press opened.
  t.wc.sendInputEvent({ type: 'mouseDown', x: 20, y: 20, button: 'left', clickCount: 1 });
  t.wc.sendInputEvent({ type: 'mouseUp', x: 20, y: 20, button: 'left', clickCount: 1 });
  await sleep(50);
  await t.wc.executeJavaScript("window.__w = window.open('/page?opened'); 1", true);
  await tb.waitFor(() => w.tabs.length === before + 1, 5000);
  const p = w.tabs.find((x) => x !== t && x.url.includes('opened')) || w.active;
  await loaded(tb, p, 'opened');
  assert.equal(await t.wc.executeJavaScript('!!window.__w && !window.__w.closed'), true);
  assert.equal(p.wc.getLastWebPreferences().sandbox, true);
  w.closeTab(p);
  await sleep(100);
  w.closeTab(t);
});

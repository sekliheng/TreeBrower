const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { loaded, openLoaded } = require('./helpers.cjs');

/** Run JS in an internal page's main world, where its preload API lives. */
const inPage = (tab, code) => tab.wc.executeJavaScript(code);

test('history: visits recorded, searched, deleted and cleared from the history page', async ({ tb, base, win, assert }) => {
  const w = win();
  tb.ctx.stores.history.clearRange('all');
  const a = await openLoaded(tb, w, `${base}/page?h1`);
  a.navigate(`${base}/page?h2`);
  await loaded(tb, a, 'h2');
  const h = await openLoaded(tb, w, 'treebrower://history/');
  const rows = await inPage(h, "tb.invoke('history:query', {})");
  assert.deepEqual(rows.map((r) => new URL(r.url).search), ['?h2', '?h1']);
  assert.equal(rows[0].title, 'Page ?h2');
  const found = await inPage(h, "tb.invoke('history:query', { text: 'h1' })");
  assert.equal(found.length, 1);
  assert.equal(await inPage(h, `tb.invoke('history:delete', { id: ${found[0].id} })`), true);
  assert.equal((await inPage(h, "tb.invoke('history:query', {})")).length, 1);
  await inPage(h, "tb.invoke('history:clear', { range: 'hour' })");
  assert.equal((await inPage(h, "tb.invoke('history:query', {})")).length, 0);
  w.closeTab(h);
  w.closeTab(a);
});

test('IPC: pages may only use their own channels', async ({ tb, win, assert }) => {
  const w = win();
  const n = await openLoaded(tb, w, 'treebrower://newtab/');
  await assert.rejects(inPage(n, "tb.invoke('history:query', {})"), /Not allowed/);
  await assert.rejects(inPage(n, "tb.invoke('settings:set', { key: 'theme', value: 'dark' })"), /Not allowed/);
  const s = await openLoaded(tb, w, 'treebrower://settings/');
  await assert.rejects(inPage(s, "tb.invoke('settings:set', { key: 'downloadDir', value: '/tmp' })"), /Invalid input/);
  await assert.rejects(inPage(s, "tb.invoke('settings:set', { key: 'theme', value: 'purple' })"));
  await assert.rejects(inPage(s, "tb.invoke('history:clear', { range: 'forever' })"), /Invalid input/);
  w.closeTab(s);
  w.closeTab(n);
});

test('bookmarks: star, edit, remove, list on new tab page', async ({ tb, base, win, assert }) => {
  const w = win();
  const t = await openLoaded(tb, w, `${base}/page?bm`);
  w.toggleBookmark();
  const b = tb.ctx.stores.bookmarks.findByUrl(t.url);
  assert.ok(b);
  assert.equal(w.uiState().nav.bookmarked, true);
  const page = await openLoaded(tb, w, 'treebrower://bookmarks/');
  await inPage(page, `tb.invoke('bookmarks:update', { id: ${b.id}, title: 'Renamed', url: ${JSON.stringify(t.url)} })`);
  assert.equal(tb.ctx.stores.bookmarks.findByUrl(t.url).title, 'Renamed');
  await assert.rejects(inPage(page, `tb.invoke('bookmarks:add', { title: 'x', url: 'javascript:alert(1)' })`), /Invalid input/);
  const nt = await openLoaded(tb, w, 'treebrower://newtab/');
  const data = await inPage(nt, "tb.invoke('newtab:data')");
  assert.ok(data.bookmarks.some((x) => x.title === 'Renamed'));
  await inPage(page, `tb.invoke('bookmarks:remove', { id: ${b.id} })`);
  assert.equal(tb.ctx.stores.bookmarks.findByUrl(t.url), null);
  for (const x of [nt, page, t]) w.closeTab(x);
});

test('downloads: progress, pause, resume, complete, open-in-folder guard, cancel', async ({ tb, base, win, sleep, assert }) => {
  const w = win();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-dl-'));
  tb.ctx.settings.set('downloadDir', dir);
  const t = await openLoaded(tb, w, `${base}/page?dl`);
  t.wc.downloadURL(`${base}/slow.bin`);
  await tb.waitFor(() => tb.ctx.downloads.list(false).some((r) => r.filename === 'slow.bin' && r.received > 0), 10000);
  assert.equal(t.downloads, 1);
  const id = tb.ctx.downloads.list(false).find((r) => r.filename === 'slow.bin').id;
  tb.ctx.downloads.action(id, 'pause', false);
  await tb.waitFor(() => tb.ctx.downloads.list(false).find((r) => r.id === id).state === 'paused', 5000);
  tb.ctx.downloads.action(id, 'resume', false);
  await tb.waitFor(() => tb.ctx.downloads.list(false).find((r) => r.id === id).state === 'completed', 15000);
  assert.equal(fs.statSync(path.join(dir, 'slow.bin')).size, 40 * 16384);
  assert.equal(t.downloads, 0);
  // Second download with the same name gets a unique file name.
  t.wc.downloadURL(`${base}/file.bin`);
  t.wc.downloadURL(`${base}/file.bin`);
  await tb.waitFor(() => tb.ctx.downloads.list(false).filter((r) => r.filename.startsWith('test file') && r.state === 'completed').length === 2, 10000);
  assert.ok(fs.existsSync(path.join(dir, 'test file.bin')));
  assert.ok(fs.existsSync(path.join(dir, 'test file (1).bin')));
  // Cancel
  t.wc.downloadURL(`${base}/slow.bin`);
  await tb.waitFor(() => tb.ctx.downloads.list(false).some((r) => r.state === 'progressing'), 10000);
  const c = tb.ctx.downloads.list(false).find((r) => r.state === 'progressing');
  tb.ctx.downloads.action(c.id, 'cancel', false);
  await tb.waitFor(() => tb.ctx.downloads.list(false).find((r) => r.id === c.id).state === 'cancelled', 5000);
  await sleep(100);
  w.closeTab(t);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('session: only the active tab loads on restore; others wake on click', async ({ tb, base, assert, sleep }) => {
  const saved = {
    activeIndex: 2,
    tabs: Array.from({ length: 20 }, (_, i) => ({
      url: `${base}/page?r${i}`, title: `R${i}`, pinned: false, muted: false,
      entries: [{ url: `${base}/page?r${i}`, title: `R${i}` }], index: 0, scrollX: 0, scrollY: 0, lastActive: i,
    })),
  };
  const w = tb.openWindow({ saved });
  await tb.waitFor(() => w.active && !w.active.loading && !!w.active.wc, 10000);
  assert.equal(w.tabs.length, 20);
  assert.equal(w.tabs.filter((t) => t.view).length, 1);
  assert.equal(w.active, w.tabs[2]);
  assert.match(w.active.url, /r2$/);
  w.setActive(w.tabs[7]);
  await loaded(tb, w.tabs[7], 'r7');
  assert.equal(w.tabs.filter((t) => t.view).length, 2);
  assert.equal(await w.tabs[7].wc.executeJavaScript('document.title'), 'Page ?r7');
  w.close();
  await sleep(300);
});

test('session: tabs reopen after a crash (kill -9) with only the active tab loaded', async ({ base, assert, sleep }) => {
  const electron = process.execPath;
  const main = path.join(__dirname, '..', '..');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-crash-'));
  const env = { ...process.env, TB_USER_DATA: profile, TB_HIDDEN: '1', TB_TEST_HOOKS: '', TB_NO_RESTORE: '' };
  const child = spawn(electron, [main], { env: { ...env, TB_TEST_OPEN_URLS: `${base}/page?c1,${base}/page?c2,${base}/page?c3` }, stdio: 'ignore' });
  const sessionFile = path.join(profile, 'session.json');
  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    if (fs.existsSync(sessionFile) && fs.readFileSync(sessionFile, 'utf8').includes('c3')) break;
    await sleep(200);
  }
  await sleep(1500); // let the c3 navigation commit into the saved session
  child.kill('SIGKILL');
  await new Promise((r) => child.once('exit', r));
  const out = path.join(profile, 'bench.json');
  const again = spawn(electron, [main], { env: { ...env, TB_BENCH_OUT: out, TB_BENCH_SCENARIO: 'restore', TB_BENCH_SETTLE_MS: '500' }, stdio: 'ignore' });
  await new Promise((r) => again.once('exit', r));
  const r = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(r.error, undefined);
  assert.equal(r.tabs, 4);
  assert.equal(r.awakeTabs, 1);
  fs.rmSync(profile, { recursive: true, force: true });
});

// The downloads page: tabs, list, categories, search, sort, bulk actions, adding a link,
// speed limits, the details view with parts, the SHA-256 check, and who may use its IPC.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { loaded, openLoaded } = require('./helpers.cjs');

const rowOf = (tb, id) => tb.ctx.downloads.list(false).find((r) => r.id === id);
// Errors thrown in the page come back with their message (executeJavaScript drops it).
const js = async (t, code) => {
  const r = await t.wc.executeJavaScript(`(async () => { try { return { ok: await (${code}) }; } catch (e) { return { err: String(e && e.message || e) }; } })()`, true);
  if ('err' in r) throw new Error(r.err);
  return r.ok;
};
const text = (t, sel) => js(t, `[...document.querySelectorAll(${JSON.stringify(sel)})].filter(e => !e.closest('[hidden]')).map(e => e.textContent).join('\\n')`);
const click = (t, sel) => js(t, `(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find(x => !x.closest('[hidden]')); if (!e) throw new Error('no ' + ${JSON.stringify(sel)}); e.click(); return true; })()`);
const clickText = (t, sel, label) => js(t, `(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find(x => x.textContent.trim() === ${JSON.stringify(label)} && !x.closest('[hidden]')); if (!e) throw new Error('no ' + ${JSON.stringify(label)}); e.click(); return true; })()`);

function freshDir(tb) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-page-test-'));
  tb.ctx.settings.set('downloadDir', dir);
  return dir;
}

async function downloadsPage(tb, w, hash = '') {
  // A hidden window gets no animation frames, so its lists would never draw. Show it
  // without taking the keyboard focus.
  if (!w.win.isVisible()) w.win.showInactive();
  const t = w.openInNewTab(`treebrower://downloads/${hash}`, true);
  await loaded(tb, t, 'downloads');
  await tb.waitFor(() => js(t, "document.querySelector('[role=tab][aria-selected=true]') !== null"), 10000);
  return t;
}

async function start(tb, tab, url) {
  const known = new Set(tb.ctx.downloads.list(false).map((r) => r.id));
  tab.wc.downloadURL(url);
  let row;
  await tb.waitFor(() => (row = tb.ctx.downloads.list(false).find((r) => !known.has(r.id))), 15000);
  return row.id;
}

test('downloads page: list, categories, search, sort, details and SHA-256 check', async ({ tb, dl, win, assert }) => {
  const w = win();
  freshDir(tb);
  tb.ctx.downloads.clearList(0);
  dl.state.reset();
  const site = await openLoaded(tb, w, `${dl.base}/mp/page?ok`);
  const id = await start(tb, site, `${dl.base}/mp/small.bin`);
  await tb.waitFor(() => rowOf(tb, id)?.state === 'completed', 30000);
  const p = await downloadsPage(tb, w);

  // The manager tab is selected and reachable by its link.
  assert.equal(await js(p, "document.querySelector('[role=tab][aria-selected=true]').id"), 'tab-manager');
  assert.equal(await js(p, 'location.hash'), '#manager');
  await tb.waitFor(async () => (await text(p, '.dl .name')).includes('small.bin'), 5000);

  // Categories: a .bin file is "Other".
  await clickText(p, '.chip', 'Documents');
  await tb.waitFor(async () => (await text(p, '.empty')) === 'No downloads match.', 3000);
  await clickText(p, '.chip', 'Other');
  await tb.waitFor(async () => (await text(p, '.dl .name')).includes('small.bin'), 3000);
  assert.equal(await js(p, "[...document.querySelectorAll('.chip')].find(c => c.textContent === 'Other').getAttribute('aria-pressed')"), 'true');
  await clickText(p, '.chip', 'All');

  // Search by name and by site.
  await js(p, "(() => { const s = document.querySelector('input[type=search]'); s.value = 'nothing-like-this'; s.dispatchEvent(new Event('input')); })()");
  await tb.waitFor(async () => (await text(p, '.empty')) === 'No downloads match.', 3000);
  await js(p, "(() => { const s = document.querySelector('input[type=search]'); s.value = '127.0.0.1'; s.dispatchEvent(new Event('input')); })()");
  await tb.waitFor(async () => (await text(p, '.dl .name')).includes('small.bin'), 3000);
  await js(p, "(() => { const s = document.querySelector('input[type=search]'); s.value = ''; s.dispatchEvent(new Event('input')); })()");

  // Details: facts, then the SHA-256 check, right and wrong.
  // Rows are drawn on the next frame after the list changes.
  await tb.waitFor(() => clickText(p, '.dl .actions .btn', 'Details').catch(() => false), 3000);
  await tb.waitFor(() => js(p, "document.querySelector('dialog.details').open"), 3000);
  assert.ok((await text(p, 'dialog .facts')).includes('Chromium, one connection'));
  const want = crypto.createHash('sha256').update(fs.readFileSync(rowOf(tb, id).path)).digest('hex');
  await js(p, `(() => { const i = document.querySelector('.sha-form .field'); i.value = ${JSON.stringify(want)}; document.querySelector('.sha-form').requestSubmit(); })()`);
  await tb.waitFor(() => rowOf(tb, id).shaState === 'ok', 10000);
  await tb.waitFor(async () => (await text(p, '.sha .status')).includes('Matches'), 3000);
  assert.equal(await text(p, '.sha .hash'), want);
  await js(p, `(() => { const i = document.querySelector('.sha-form .field'); i.value = ${JSON.stringify('0'.repeat(64))}; document.querySelector('.sha-form').requestSubmit(); })()`);
  await tb.waitFor(() => rowOf(tb, id).shaState === 'mismatch', 10000);
  await tb.waitFor(async () => (await text(p, '.sha .status')).includes('Does not match'), 3000);
  // A malformed hash never reaches the main process.
  await js(p, "(() => { const i = document.querySelector('.sha-form .field'); i.value = 'abc'; document.querySelector('.sha-form').requestSubmit(); })()");
  assert.ok((await text(p, '.sha .status')).includes('64 characters'));
  await assert.rejects(js(p, `tb.invoke('downloads:verify', { id: ${id}, expected: 'abc' })`), /Invalid input/);
  // Closing the dialog returns the focus to the Details button.
  await js(p, "document.querySelector('dialog.details .details-head button').click()");
  // A page the OS reports as hidden runs its events late, so allow a few seconds.
  await tb.waitFor(async () => (await js(p, 'document.activeElement.textContent')) === 'Details', 8000).catch(async (e) => {
    throw new Error(`${e.message}; focus is on: ${await js(p, "document.activeElement.outerHTML.slice(0, 120) + ' / dialog open: ' + document.querySelector('dialog').open + ' / ' + document.visibilityState + ' / hasFocus ' + document.hasFocus()")}`);
  });
  // Rows are rebuilt on every update; the focus stays on the same button.
  tb.ctx.downloads.host.changed();
  await js(p, "tb.invoke('downloads:list')");
  await js(p, "new Promise(r => setTimeout(r, 700))");
  assert.equal(await js(p, "document.activeElement.dataset.fk"), `${id}:details`);

  // Sorting by name puts a.bin before small.bin.
  const id2 = await start(tb, site, `${dl.base}/mp/small.bin?name=a`);
  await tb.waitFor(() => rowOf(tb, id2)?.state === 'completed', 30000);
  await tb.waitFor(async () => (await text(p, '.dl .name')).split('\n').length === 2, 5000).catch(async (e) => {
    throw new Error(`${e.message}; active tab is the page: ${w.active === p}, window visible: ${w.isVisible()}, minimized: ${w.win.isMinimized()}, page: ${await js(p, "document.visibilityState + ' ' + JSON.stringify(document.querySelector('.dl .name') ? [...document.querySelectorAll('.dl .name')].map((x) => x.textContent) : [])")}, main: ${JSON.stringify(tb.ctx.downloads.list(false).map((r) => [r.filename, r.state]))}`);
  });
  await js(p, "(() => { const s = document.querySelector('select[aria-label=Sort]'); s.value = 'old'; s.dispatchEvent(new Event('change')); })()");
  await tb.waitFor(async () => (await text(p, '.dl .name')).split('\n')[0] === rowOf(tb, id).filename, 3000);
  await js(p, "(() => { const s = document.querySelector('select[aria-label=Sort]'); s.value = 'new'; s.dispatchEvent(new Event('change')); })()");
  await tb.waitFor(async () => (await text(p, '.dl .name')).split('\n')[0] === rowOf(tb, id2).filename, 3000);
  w.closeTab(p);
  w.closeTab(site);
  w.win.hide();
});

test('downloads page: running counts, parts in details, per-download and global limits, bulk actions, adding a link', async ({ tb, dl, win, assert }) => {
  const w = win();
  freshDir(tb);
  tb.ctx.downloads.clearList(0);
  dl.state.reset();
  // Slow enough that the download is still running when its own limit is set below.
  dl.state.rate = 512 * 1024;
  const p = await downloadsPage(tb, w);
  const site = await openLoaded(tb, w, `${dl.base}/mp/page?ok`, false);

  // Adding a link from the page.
  await js(p, `(() => { document.querySelector('input[type=url]').value = ${JSON.stringify(`${dl.base}/mp/file.bin`)}; document.querySelector('.add-form').requestSubmit(); })()`);
  await tb.waitFor(() => tb.ctx.downloads.list(false).length === 1, 10000);
  const id = tb.ctx.downloads.list(false)[0].id;
  assert.equal(await js(p, "document.querySelector('.add-form').nextElementSibling.textContent"), 'Download started.');
  // A link that is not http(s) is refused in the page and in the main process.
  await js(p, "(() => { document.querySelector('input[type=url]').value = 'file:///etc/passwd'; document.querySelector('.add-form').requestSubmit(); })()");
  assert.equal(await js(p, "document.querySelector('.add-form').nextElementSibling.textContent"), 'Only http and https links can be downloaded.');
  assert.equal(await js(p, "tb.invoke('downloads:add', { url: 'file:///etc/passwd' }).catch(() => false)"), false);

  // The tab shows a count of running downloads.
  await tb.waitFor(async () => (await js(p, "document.querySelector('#tab-manager .count').textContent")) === '1', 5000);
  assert.equal(await js(p, "document.querySelector('#tab-manager').getAttribute('aria-label')"), 'Download Manager, 1 active');
  // The toolbar button shows progress and speed.
  await tb.waitFor(() => tb.ctx.downloads.summary(false).speed > 0, 10000);
  await tb.waitFor(async () => /Downloads: 1 in progress, \d+%, .+\/s/.test(await w.ui.webContents.executeJavaScript("document.getElementById('downloads').title")), 5000);

  // Details lists the parts once the multi-part engine took over.
  await tb.waitFor(() => tb.ctx.downloads.decisionOf(id) === 'parts', 20000);
  await tb.waitFor(() => clickText(p, '.dl .actions .btn', 'Details').catch(() => false), 3000);
  await tb.waitFor(async () => (await js(p, "document.querySelectorAll('.part-list li').length")) >= 4, 5000);
  assert.ok((await text(p, 'dialog .facts')).includes('in several parts'));
  // Its own speed limit.
  assert.equal(rowOf(tb, id).state, 'progressing', 'the download is still running');
  await js(p, "(() => { const s = document.querySelector('select[aria-label=\"Speed limit for this download\"]'); s.value = '1024'; s.dispatchEvent(new Event('change')); })()");
  await tb.waitFor(() => rowOf(tb, id).speedLimit === 1024 * 1024, 3000);
  await js(p, "document.querySelector('dialog.details').close()");

  // Pause all and resume all.
  await clickText(p, '.toolbar-row .btn', 'Pause all');
  await tb.waitFor(() => rowOf(tb, id).state === 'paused', 5000);
  await tb.waitFor(async () => (await js(p, "[...document.querySelectorAll('.toolbar-row .btn')].find(b => b.textContent === 'Resume all').disabled")) === false, 3000);
  await clickText(p, '.toolbar-row .btn', 'Resume all');
  await tb.waitFor(() => rowOf(tb, id).state === 'progressing', 5000);

  // The overall limit from the page is the same setting as in Settings.
  await js(p, "(() => { const s = document.querySelector('select[aria-label=\"Speed limit for all downloads\"]'); s.value = '2048'; s.dispatchEvent(new Event('change')); })()");
  await tb.waitFor(() => tb.ctx.settings.get('downloadSpeedLimit') === 2048, 3000);
  tb.ctx.settings.set('downloadSpeedLimit', 0);

  await clickText(p, '.toolbar-row .btn', 'Cancel all');
  await tb.waitFor(() => rowOf(tb, id).state === 'cancelled', 5000);
  await tb.waitFor(async () => (await js(p, "document.querySelector('#tab-manager .count').hidden")) === true, 3000);
  w.closeTab(p);
  w.closeTab(site);
  w.win.hide();
});

test('downloads page: the last tab is remembered, links pick a tab, and only this page may use its IPC', async ({ tb, win, assert }) => {
  const w = win();
  tb.ctx.settings.set('lastDownloadsTab', 'manager');
  const p = await downloadsPage(tb, w, '#manager');
  assert.equal(await js(p, "tb.invoke('downloads:set-tab', { tab: 'torrents' })"), true);
  assert.equal(tb.ctx.settings.get('lastDownloadsTab'), 'torrents');
  await assert.rejects(js(p, "tb.invoke('downloads:set-tab', { tab: 'other' })"), /Invalid input/);
  await assert.rejects(js(p, "tb.invoke('downloads:global-limit', { kbps: -1 })"), /Invalid input/);
  const info = await js(p, "tb.invoke('downloads:info')");
  assert.equal(info.tab, 'torrents');
  assert.equal(info.private, false);
  tb.ctx.settings.set('lastDownloadsTab', 'manager');
  w.closeTab(p);

  // Other internal pages may not use the downloads IPC; websites have no bridge at all.
  const s = w.openInNewTab('treebrower://settings/', true);
  await loaded(tb, s, 'settings');
  for (const ch of ['downloads:info', 'downloads:set-tab', 'downloads:global-limit', 'downloads:list', 'downloads:add']) {
    await assert.rejects(js(s, `tb.invoke('${ch}', {})`), /Not allowed/, ch);
  }
  // Settings has the queue, speed limit and schedule.
  await tb.waitFor(() => js(s, "!!document.querySelector('select[aria-label=\"Downloads at the same time\"]')"), 5000);
  await js(s, "(() => { const x = document.querySelector('select[aria-label=\"Downloads at the same time\"]'); x.value = '5'; x.dispatchEvent(new Event('change')); })()");
  await tb.waitFor(() => tb.ctx.settings.get('downloadsMaxActive') === 5, 3000);
  await js(s, "(() => { const x = document.querySelector('input[aria-label=\"Queue start time\"]'); return x.disabled; })()").then((d) => assert.equal(d, !tb.ctx.settings.get('downloadScheduleEnabled')));
  tb.ctx.settings.set('downloadsMaxActive', 3);
  w.closeTab(s);
  w.win.hide();
});

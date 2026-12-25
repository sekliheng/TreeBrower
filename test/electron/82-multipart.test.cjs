// The multi-part downloader, against a local server whose connections are each limited to
// 4 MB/s. Every finished file is checked against its SHA-256.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { openLoaded } = require('./helpers.cjs');

const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const rowOf = (tb, id, isPrivate = false) => tb.ctx.downloads.list(isPrivate).find((r) => r.id === id);

function freshDir(tb) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-mp-test-'));
  tb.ctx.settings.set('downloadDir', dir);
  return dir;
}

/** Starts a download from a tab and returns its row id once it appears. */
async function start(tb, tab, url) {
  const known = new Set(tb.ctx.downloads.list(false).map((r) => r.id));
  tab.wc.downloadURL(url);
  let row;
  await tb.waitFor(() => {
    row = tb.ctx.downloads.list(false).find((r) => !known.has(r.id));
    return !!row;
  }, 15000);
  return row.id;
}

async function finished(tb, id, ms = 60000) {
  await tb.waitFor(() => ['completed', 'cancelled', 'interrupted'].includes(rowOf(tb, id)?.state) && rowOf(tb, id)?.engine !== undefined, ms);
  return rowOf(tb, id);
}

async function decided(tb, id) {
  await tb.waitFor(() => !['pending', null].includes(tb.ctx.downloads.decisionOf(id)) || rowOf(tb, id)?.state === 'completed', 20000);
  const d = tb.ctx.downloads.decisionOf(id);
  // Shows why, so a failure on a CI machine says more than "trial-failed".
  if (d === 'trial-failed') console.log(`# trial failed: ${tb.ctx.downloads.trialProblemOf(id)}`);
  return d;
}

async function page(tb, w, dl, q) {
  return openLoaded(tb, w, `${dl.base}/mp/page?${q}`);
}

const fileRequests = (dl) => dl.state.requests.filter((r) => r.path.endsWith('file.bin'));

test('multi-part: a range server is downloaded in parts, the file is correct and marked as from the internet', async ({ tb, dl, win, assert }) => {
  const w = win();
  freshDir(tb);
  dl.state.reset();
  const t = await page(tb, w, dl, 'ok');
  const t0 = Date.now();
  const id = await start(tb, t, `${dl.base}/mp/file.bin`);
  assert.equal(await decided(tb, id), 'parts');
  let maxConn = 0;
  const iv = setInterval(() => { maxConn = Math.max(maxConn, rowOf(tb, id)?.connections ?? 0); }, 100);
  const d = tb.ctx.downloads.details(id, false);
  assert.equal(d.engine, 'parts');
  assert.ok(d.parts.length >= 4, `parts: ${d.parts.length}`);
  const row = await finished(tb, id);
  clearInterval(iv);
  const secs = (Date.now() - t0) / 1000;
  assert.equal(row.state, 'completed');
  assert.equal(fs.statSync(row.path).size, dl.SIZE);
  assert.equal(sha(row.path), dl.data(1, dl.SIZE).sha256, 'the joined parts are the file');
  assert.equal(fs.existsSync(row.path + '.tbdownload'), false, 'no temporary file is left');
  assert.ok(maxConn >= 4 && maxConn <= 6, `connections used: ${maxConn}`);
  // One connection alone takes 10 s for 40 MiB at 4 MB/s.
  assert.ok(secs < 9, `took ${secs.toFixed(1)} s`);
  // Every part request asked for a range of this version of the file.
  const parts = fileRequests(dl).filter((r) => r.range);
  assert.ok(parts.length >= 4);
  assert.ok(parts.every((r) => r.ifRange === '"file-v1-41943040"'), 'every part request carries If-Range');
  assert.ok(parts.every((r) => r.referer && r.referer.includes('/mp/page')), 'parts send the page as Referer');
  await tb.ctx.downloads.marked(row.path);
  if (process.platform === 'darwin') {
    const q = execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', row.path]).toString();
    assert.match(q, /^0083;[0-9a-f]+;TreeBrower;/);
  }
  w.closeTab(t);
});

test('multi-part: without hard links (as on Windows) the bytes Chromium wrote are copied', async ({ tb, dl, win, assert }) => {
  const w = win();
  freshDir(tb);
  dl.state.reset();
  tb.ctx.downloads.useHardLinks = false;
  try {
    const t = await page(tb, w, dl, 'copy');
    const id = await start(tb, t, `${dl.base}/mp/file.bin?copy=1`);
    assert.equal(await decided(tb, id), 'parts');
    // What Chromium had written is a finished first part: it is not asked for again.
    const first = tb.ctx.downloads.details(id, false).parts[0];
    assert.equal(first.start, 0);
    assert.ok(first.pos > first.start, `Chromium's bytes were kept: ${first.pos}`);
    const row = await finished(tb, id);
    assert.equal(row.state, 'completed');
    assert.equal(sha(row.path), dl.data(1, dl.SIZE).sha256, 'the copied start and the parts are the file');
    assert.ok(fileRequests(dl).filter((r) => r.range).every((r) => !r.range.startsWith('bytes=0-')), 'the start was not downloaded again');
    w.closeTab(t);
  } finally {
    tb.ctx.downloads.useHardLinks = process.platform !== 'win32';
  }
});

test('multi-part: a server slow to answer the trial is still measured fairly', async ({ tb, dl, win, assert }) => {
  const w = win();
  freshDir(tb);
  dl.state.reset();
  // The trial's response comes after 3 s, longer than the trial measures (2 s): the wait
  // for it is not part of the measurement.
  dl.state.firstRangeDelayMs = 3000;
  const t = await page(tb, w, dl, 'slow-trial');
  const id = await start(tb, t, `${dl.base}/mp/file.bin?slow=1`);
  assert.equal(await decided(tb, id), 'parts');
  const row = await finished(tb, id);
  assert.equal(row.state, 'completed');
  assert.equal(sha(row.path), dl.data(1, dl.SIZE).sha256);
  w.closeTab(t);
});

test('multi-part: servers without ranges or with wrong ranges stay with Chromium, and the file is correct', async ({ tb, dl, win, assert }) => {
  const w = win();
  freshDir(tb);
  const t = await page(tb, w, dl, 'nr');
  for (const mode of ['norange', 'badrange']) {
    dl.state.reset();
    const id = await start(tb, t, `${dl.base}/mp/file.bin?mode=${mode}`);
    // The server names the file version (ETag) either way, so the trial runs and fails.
    assert.equal(await decided(tb, id), 'trial-failed', mode);
    const row = await finished(tb, id);
    assert.equal(row.state, 'completed', mode);
    assert.equal(row.engine, 'chromium', mode);
    assert.equal(sha(row.path), dl.data(1, dl.SIZE).sha256, mode);
  }
  w.closeTab(t);
});

test('multi-part: small files and POST downloads stay with Chromium', async ({ tb, dl, win, assert }) => {
  const w = win();
  freshDir(tb);
  dl.state.reset();
  const t = await page(tb, w, dl, 'small');
  const id = await start(tb, t, `${dl.base}/mp/small.bin`);
  assert.equal(await decided(tb, id), 'small');
  assert.equal((await finished(tb, id)).state, 'completed');
  // A form that posts and gets the file back.
  const p = await openLoaded(tb, w, `${dl.base}/mp/post`);
  const known = new Set(tb.ctx.downloads.list(false).map((r) => r.id));
  await p.wc.executeJavaScript('document.getElementById("f").submit()');
  let row;
  await tb.waitFor(() => (row = tb.ctx.downloads.list(false).find((r) => !known.has(r.id))), 15000);
  assert.equal(await decided(tb, row.id), 'post');
  const done = await finished(tb, row.id);
  assert.equal(done.engine, 'chromium');
  assert.equal(sha(done.path), dl.data(1, dl.SIZE).sha256);
  assert.ok(dl.state.requests.some((r) => r.method === 'POST'));
  assert.ok(!dl.state.requests.some((r) => r.search.includes('posted') && r.range), 'no range request repeats the POST as a GET');
  w.closeTab(t);
  w.closeTab(p);
});

test('multi-part: a file that changes on the server starts over and says so', async ({ tb, dl, win, assert }) => {
  const w = win();
  freshDir(tb);
  dl.state.reset();
  dl.state.changeAfter = 3;
  const t = await page(tb, w, dl, 'change');
  const id = await start(tb, t, `${dl.base}/mp/file.bin?mode=change`);
  const row = await tb.waitFor(() => {
    const r = rowOf(tb, id);
    return r?.state === 'completed' ? r : null;
  }, 60000);
  assert.equal(row.notice, 'changed', 'the list says the file changed');
  assert.equal(sha(row.path), dl.data(2, dl.SIZE).sha256, 'the new version, never a mix of both');
  w.closeTab(t);
});

test('multi-part: an expired link gets a fresh address from the page link; a dead one fails clearly', async ({ tb, dl, win, assert }) => {
  const w = win();
  freshDir(tb);
  dl.state.reset();
  // The trial and the first parts use the address more than 3 times: it expires while the
  // parts start, however many more parts the download would add later.
  dl.state.expireAfter = 3;
  const t = await page(tb, w, dl, 'expire');
  const id = await start(tb, t, `${dl.base}/mp/go`);
  assert.equal(await decided(tb, id), 'parts');
  const row = await finished(tb, id);
  assert.equal(row.state, 'completed');
  assert.equal(sha(row.path), dl.data(1, dl.SIZE).sha256);
  const goes = dl.state.requests.filter((r) => r.path === '/mp/go').length;
  assert.ok(goes >= 2, `the page link was asked again (${goes} times)`);

  dl.state.reset();
  dl.state.expireAfter = 5;
  const id2 = await start(tb, t, `${dl.base}/mp/go`);
  assert.equal(await decided(tb, id2), 'parts');
  // The address in use dies too, so the next part request fails whatever the part count.
  dl.state.killLinks();
  const row2 = await finished(tb, id2);
  assert.equal(row2.state, 'interrupted');
  assert.equal(row2.problem, 'expired');
  w.closeTab(t);
});

test('multi-part: logins work, and cookies never follow a redirect to another site', async ({ tb, dl, win, assert }) => {
  const w = win();
  freshDir(tb);
  dl.state.reset();
  await openLoaded(tb, w, `${dl.base}/mp/login`);
  const t = await page(tb, w, dl, 'login');
  // Same site, behind a login: the parts carry the cookie.
  const id = await start(tb, t, `${dl.base}/mp/redir?to=same&then=login`);
  assert.equal(await decided(tb, id), 'parts');
  const row = await finished(tb, id);
  assert.equal(row.state, 'completed');
  assert.equal(sha(row.path), dl.data(1, dl.SIZE).sha256);
  assert.ok(fileRequests(dl).filter((r) => r.range).every((r) => r.cookie === 'sid=ok'));
  // Redirected to another site: no cookie and no Referer from the first site go there.
  dl.state.reset();
  const id2 = await start(tb, t, `${dl.base}/mp/redir?to=cross`);
  const row2 = await finished(tb, id2);
  assert.equal(row2.state, 'completed');
  assert.equal(sha(row2.path), dl.data(1, dl.SIZE).sha256);
  const cross = dl.state.requests.filter((r) => r.host === 'evil.example.test' && r.range);
  assert.ok(cross.length > 0, 'parts went to the other site');
  assert.ok(cross.every((r) => !r.cookie), 'no cookie sent to the other site');
  assert.ok(cross.every((r) => !r.referer || !r.referer.includes('/mp/page?login')), 'no full page address sent to the other site');
  for (const x of [...w.tabs]) if (x.url.includes('/mp/')) w.closeTab(x);
});

test('multi-part: 429 means fewer parts and a pause, then it finishes', async ({ tb, dl, win, assert }) => {
  const w = win();
  freshDir(tb);
  dl.state.reset();
  const t = await page(tb, w, dl, 'busy');
  dl.state.busy = 0;
  const id = await start(tb, t, `${dl.base}/mp/file.bin?mode=busy`);
  // The trial gets through; the parts that follow are told to slow down.
  await tb.waitFor(() => dl.state.requests.filter((r) => r.range).length >= 1, 10000);
  dl.state.busy = 3;
  const row = await finished(tb, id);
  assert.equal(row.state, 'completed');
  assert.equal(sha(row.path), dl.data(1, dl.SIZE).sha256);
  w.closeTab(t);
});

test('multi-part: pause, resume, and a crash keep exact progress (resumes where it was, file correct)', async ({ tb, dl, win, sleep, assert }) => {
  const w = win();
  freshDir(tb);
  dl.state.reset();
  dl.state.rate = 2 * 1024 * 1024;
  const t = await page(tb, w, dl, 'crash');
  const id = await start(tb, t, `${dl.base}/mp/file.bin`);
  assert.equal(await decided(tb, id), 'parts');
  await tb.waitFor(() => (rowOf(tb, id)?.received ?? 0) > 12 * 1024 * 1024, 30000);
  tb.ctx.downloads.action(id, 'pause', false);
  await tb.waitFor(() => rowOf(tb, id).state === 'paused' && rowOf(tb, id).connections === 0, 5000);
  // A disk write already under way when the pause came finishes a moment later and counts
  // its bytes (they arrived before the pause); then nothing more may arrive.
  await sleep(300);
  const pausedAt = rowOf(tb, id).received;
  await sleep(500);
  assert.equal(rowOf(tb, id).received, pausedAt, 'nothing arrives while paused');
  tb.ctx.downloads.action(id, 'resume', false);
  await tb.waitFor(() => (rowOf(tb, id)?.received ?? 0) > pausedAt + 6 * 1024 * 1024, 30000);
  // Crash: running parts stop and the last batch of database writes is lost.
  tb.ctx.downloads.crashForTests();
  const after = rowOf(tb, id);
  assert.equal(after.state, 'interrupted');
  const saved = tb.ctx.stores.downloads.parts(id);
  assert.ok(saved.length >= 4);
  dl.state.requests = [];
  dl.state.rate = 4 * 1024 * 1024;
  tb.ctx.downloads.action(id, 'retry', false);
  const row = await finished(tb, id);
  assert.equal(row.state, 'completed');
  assert.equal(sha(row.path), dl.data(1, dl.SIZE).sha256, 'resumed parts join into the right file');
  const firsts = fileRequests(dl).filter((r) => r.range).map((r) => Number(/bytes=(\d+)-/.exec(r.range)[1]));
  assert.ok(!firsts.includes(0), 'nothing was downloaded again from the start');
  assert.ok(saved.filter((p) => p.pos < p.end + 1).every((p) => firsts.includes(p.pos)), 'each unfinished part resumed at its saved position');
  w.closeTab(t);
});

test('download queue: only the allowed number run; the others wait and start in order', async ({ tb, dl, win, assert }) => {
  const w = win();
  freshDir(tb);
  dl.state.reset();
  tb.ctx.settings.set('downloadsMaxActive', 1);
  tb.ctx.downloads.settingsChanged();
  try {
    const t = await page(tb, w, dl, 'queue');
    const a = await start(tb, t, `${dl.base}/mp/small.bin?n=1`);
    const b = await start(tb, t, `${dl.base}/mp/small.bin?n=2`);
    assert.equal(rowOf(tb, b).state, 'queued');
    assert.equal(rowOf(tb, b).waiting, 'queue');
    assert.equal((await finished(tb, a)).state, 'completed');
    const rb = await finished(tb, b);
    assert.equal(rb.state, 'completed');
    assert.equal(sha(rb.path), dl.data(1, 4 * 1024 * 1024).sha256);
    w.closeTab(t);
  } finally {
    tb.ctx.settings.set('downloadsMaxActive', 3);
    tb.ctx.downloads.settingsChanged();
  }
});

test('download schedule: outside its hours downloads wait; Start now runs one anyway', async ({ tb, dl, win, assert }) => {
  const w = win();
  freshDir(tb);
  dl.state.reset();
  const now = new Date();
  const hh = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  // A window that started two hours from now and ends three hours from now: closed now.
  tb.ctx.settings.set('downloadScheduleStart', hh(new Date(now.getTime() + 2 * 3600e3)));
  tb.ctx.settings.set('downloadScheduleStop', hh(new Date(now.getTime() + 3 * 3600e3)));
  tb.ctx.settings.set('downloadScheduleEnabled', true);
  tb.ctx.downloads.settingsChanged();
  try {
    const t = await page(tb, w, dl, 'sched');
    const id = await start(tb, t, `${dl.base}/mp/small.bin?s=1`);
    assert.equal(rowOf(tb, id).state, 'queued');
    assert.equal(rowOf(tb, id).waiting, 'schedule');
    tb.ctx.downloads.action(id, 'start-now', false);
    const row = await finished(tb, id);
    assert.equal(row.state, 'completed');
    w.closeTab(t);
  } finally {
    tb.ctx.settings.set('downloadScheduleEnabled', false);
    tb.ctx.downloads.settingsChanged();
  }
});

test('speed limits: per download (parts) and global (Chromium) are kept', async ({ tb, dl, win, assert }) => {
  const w = win();
  freshDir(tb);
  dl.state.reset();
  const t = await page(tb, w, dl, 'limit');
  // Per download, on a multi-part download: 2 MB/s. The server sends 2 MB/s per connection
  // here, so the 40 MiB file is still running when it is cancelled below.
  dl.state.rate = 2 * 1024 * 1024;
  const id = await start(tb, t, `${dl.base}/mp/file.bin?l=1`);
  assert.equal(await decided(tb, id), 'parts');
  tb.ctx.downloads.setLimit(id, 2048, false);
  await new Promise((r) => setTimeout(r, 1500));
  const r0 = rowOf(tb, id).received;
  const t0 = Date.now();
  await new Promise((r) => setTimeout(r, 6000));
  const rate = (rowOf(tb, id).received - r0) / ((Date.now() - t0) / 1000);
  assert.ok(rate < 2048 * 1024 * 1.35, `limited to about 2 MB/s: ${(rate / 1048576).toFixed(2)} MB/s`);
  const before = { ...rowOf(tb, id) };
  tb.ctx.downloads.action(id, 'cancel', false);
  await tb.waitFor(() => rowOf(tb, id).state === 'cancelled', 5000).catch(() => assert.fail(`not cancelled: before ${before.state} ${before.received}/${before.total}, now ${rowOf(tb, id).state} ${rowOf(tb, id).received}`));
  assert.equal(fs.existsSync(rowOf(tb, id).path + '.tbdownload'), false, 'cancel deletes the temporary file');
  dl.state.rate = 4 * 1024 * 1024;
  // Global, on a Chromium download (a server without ranges), measured over 12 seconds from
  // the start. Chromium has no limit of its own: it is paused while over budget, and what
  // the system buffered meanwhile (several MB on this machine) arrives at once on resume.
  // So the limit holds on average over the download, not within every few seconds.
  tb.ctx.settings.set('downloadSpeedLimit', 1024);
  tb.ctx.downloads.settingsChanged();
  try {
    const s0 = Date.now();
    const id2 = await start(tb, t, `${dl.base}/mp/file.bin?mode=norange&l=2`);
    await new Promise((r) => setTimeout(r, 12000));
    const rate2 = rowOf(tb, id2).received / ((Date.now() - s0) / 1000);
    assert.equal(rowOf(tb, id2).engine, 'chromium');
    assert.ok(rate2 < 1024 * 1024 * 1.3 && rate2 > 1024 * 1024 * 0.5, `limited to about 1 MB/s: ${(rate2 / 1024).toFixed(0)} KB/s`);
    tb.ctx.downloads.setLimit(id2, 0, false);
    tb.ctx.settings.set('downloadSpeedLimit', 0);
    tb.ctx.downloads.settingsChanged();
    const row = await finished(tb, id2);
    assert.equal(row.state, 'completed');
    assert.equal(sha(row.path), dl.data(1, dl.SIZE).sha256, 'pausing and resuming Chromium keeps the file correct');
  } finally {
    tb.ctx.settings.set('downloadSpeedLimit', 0);
    tb.ctx.downloads.settingsChanged();
  }
  w.closeTab(t);
});

test('downloads: a full disk is reported as such', async ({ tb, dl, win, assert }) => {
  if (process.platform !== 'darwin') return; // needs a small disk; created with hdiutil on macOS
  const dev = execFileSync('/usr/bin/hdiutil', ['attach', '-nomount', 'ram://16384']).toString().trim().split(/\s+/)[0];
  const name = `TBFULL${process.pid}`;
  try {
    execFileSync('/usr/sbin/diskutil', ['erasevolume', 'HFS+', name, dev], { stdio: 'ignore' });
    const dir = `/Volumes/${name}`;
    tb.ctx.settings.set('downloadDir', dir);
    const w = win();
    dl.state.reset();
    const t = await page(tb, w, dl, 'full');
    const id = await start(tb, t, `${dl.base}/mp/file.bin?full=1`);
    const row = await finished(tb, id);
    assert.equal(row.state, 'interrupted');
    assert.equal(row.problem, 'no-space');
    w.closeTab(t);
  } finally {
    freshDir(tb);
    try { execFileSync('/usr/bin/hdiutil', ['detach', dev, '-force'], { stdio: 'ignore' }); } catch {}
  }
});

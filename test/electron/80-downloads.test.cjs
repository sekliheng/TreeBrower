// Downloads: checksums, pause/resume, network loss, resume after a restart, servers that
// cannot resume, retry, file names, folders, sleeping tabs and quitting.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { app } = require('electron');
const { openLoaded } = require('./helpers.cjs');

const dl = () => global.__dl;
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const rowOf = (tb, id, isPrivate = false) => tb.ctx.downloads.list(isPrivate).find((r) => r.id === id);

function freshDir(tb) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-dl-test-'));
  tb.ctx.settings.set('downloadDir', dir);
  return dir;
}

/** Starts a download from a web tab and returns its row id once it has bytes. */
async function start(tb, tab, url, minBytes = 1) {
  const known = new Set(tb.ctx.downloads.list(false).map((r) => r.id));
  tab.wc.downloadURL(url);
  let row;
  await tb.waitFor(() => {
    row = tb.ctx.downloads.list(false).find((r) => !known.has(r.id) && r.received >= minBytes);
    return !!row;
  }, 15000);
  return row.id;
}

async function finished(tb, id, isPrivate = false) {
  await tb.waitFor(() => ['completed', 'cancelled', 'interrupted'].includes(rowOf(tb, id, isPrivate)?.state), 30000);
  return rowOf(tb, id, isPrivate);
}

test('downloads: written straight to disk, checksum matches, speed shown, progress writes limited', async ({ tb, base, win, assert }) => {
  const w = win();
  const dir = freshDir(tb);
  const t = await openLoaded(tb, w, `${base}/page?dl1`);
  dl().chunk = 32 * 1024; // about 1.6 MB/s: the download takes about 2.5 s
  const writes = [];
  const store = tb.ctx.stores.downloads;
  const orig = store.update.bind(store);
  store.update = (row) => { writes.push(Date.now()); return orig(row); };
  const speeds = [];
  const id = await start(tb, t, `${base}/dl/range.bin`);
  const iv = setInterval(() => { const r = rowOf(tb, id); if (r?.state === 'progressing') speeds.push(r.speed); }, 100);
  const row = await finished(tb, id);
  clearInterval(iv);
  store.update = orig;
  dl().chunk = 64 * 1024;
  assert.equal(row.state, 'completed');
  assert.equal(row.path, path.join(dir, 'range.bin'));
  assert.equal(fs.statSync(row.path).size, dl().size);
  assert.equal(sha(row.path), dl().sha256);
  assert.ok(speeds.some((s) => s > 0), 'speed is reported while downloading');
  // Chromium sends progress many times a second; the database sees a write every 2 s at most
  // plus one per state change.
  assert.ok(writes.length <= 5, `progress writes: ${writes.length}`);
  w.closeTab(t);
});

test('downloads: pause and resume keep the file whole', async ({ tb, base, win, sleep, assert }) => {
  const w = win();
  freshDir(tb);
  const t = await openLoaded(tb, w, `${base}/page?dl2`);
  dl().chunk = 16 * 1024;
  const id = await start(tb, t, `${base}/dl/range.bin?name=paused.bin`, 256 * 1024);
  tb.ctx.downloads.action(id, 'pause', false);
  await tb.waitFor(() => rowOf(tb, id).state === 'paused', 5000);
  const at = rowOf(tb, id).received;
  await sleep(400);
  assert.ok(rowOf(tb, id).received - at < 200 * 1024, 'paused downloads stop');
  dl().chunk = 256 * 1024;
  tb.ctx.downloads.action(id, 'resume', false);
  const row = await finished(tb, id);
  dl().chunk = 64 * 1024;
  assert.equal(row.state, 'completed');
  assert.equal(sha(row.path), dl().sha256);
  w.closeTab(t);
});

test('downloads: a dropped connection resumes from where it stopped', async ({ tb, base, win, assert }) => {
  const w = win();
  freshDir(tb);
  const t = await openLoaded(tb, w, `${base}/page?dl3`);
  dl().dropOnce = true;
  dl().requests.length = 0;
  const id = await start(tb, t, `${base}/dl/drop.bin`);
  let row = await finished(tb, id);
  if (row.state === 'interrupted') {
    // Chromium did not retry on its own: the user presses Resume or Retry.
    assert.ok(['network', null].includes(row.problem));
    tb.ctx.downloads.action(id, row.canResume ? 'resume' : 'retry', false);
    await tb.waitFor(() => rowOf(tb, id).state !== 'interrupted', 5000);
    row = await finished(tb, id);
  }
  assert.equal(row.state, 'completed');
  assert.equal(sha(row.path), dl().sha256);
  const ranged = dl().requests.filter((r) => r.path === '/dl/drop.bin' && r.range);
  assert.ok(ranged.length >= 1, 'the rest was asked for with a range request');
  assert.notEqual(ranged[0].range, 'bytes=0-');
  w.closeTab(t);
});

test('downloads: resume after TreeBrower restarts, checked against the ETag', async ({ tb, base, win, assert }) => {
  const w = win();
  freshDir(tb);
  const t = await openLoaded(tb, w, `${base}/page?dl4`);
  dl().chunk = 16 * 1024;
  dl().requests.length = 0;
  const id = await start(tb, t, `${base}/dl/range.bin?name=restart.bin`, 512 * 1024);
  const filePath = rowOf(tb, id).path;
  // Quitting: the download pauses and its partial file is kept under a second name.
  tb.ctx.downloads.prepareForQuit();
  assert.ok(fs.existsSync(`${filePath}.tbpartial`));
  // Chromium drops running downloads (and their files) when the app quits.
  tb.ctx.downloads.action(id, 'cancel', false);
  await tb.waitFor(() => !fs.existsSync(filePath), 5000);
  tb.ctx.downloads.restartedForTests();
  const stopped = rowOf(tb, id);
  assert.equal(stopped.state, 'interrupted');
  assert.ok(stopped.received >= 512 * 1024);
  dl().chunk = 256 * 1024;
  tb.ctx.downloads.action(id, 'retry', false);
  await tb.waitFor(() => rowOf(tb, id).state === 'progressing' || rowOf(tb, id).state === 'completed', 10000);
  const row = await finished(tb, id);
  dl().chunk = 64 * 1024;
  assert.equal(row.state, 'completed');
  assert.equal(row.notice, null);
  assert.equal(sha(row.path), dl().sha256);
  assert.equal(fs.existsSync(`${filePath}.tbpartial`), false);
  const resumed = dl().requests.filter((r) => r.path === '/dl/range.bin' && r.range);
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0].ifRange, '"dl-v1"');
  assert.ok(Number(/bytes=(\d+)-/.exec(resumed[0].range)[1]) >= 512 * 1024);
  w.closeTab(t);
});

test('downloads: a server that cannot resume starts over, and the list says so', async ({ tb, base, win, assert }) => {
  const w = win();
  freshDir(tb);
  const t = await openLoaded(tb, w, `${base}/page?dl5`);
  dl().chunk = 16 * 1024;
  const id = await start(tb, t, `${base}/dl/norange.bin`, 256 * 1024);
  const filePath = rowOf(tb, id).path;
  tb.ctx.downloads.prepareForQuit();
  tb.ctx.downloads.action(id, 'cancel', false);
  await tb.waitFor(() => !fs.existsSync(filePath), 5000);
  tb.ctx.downloads.restartedForTests();
  dl().chunk = 256 * 1024;
  tb.ctx.downloads.action(id, 'retry', false);
  await tb.waitFor(() => rowOf(tb, id).state !== 'interrupted', 10000);
  const row = await finished(tb, id);
  dl().chunk = 64 * 1024;
  assert.equal(row.state, 'completed');
  assert.equal(row.notice, 'restarted');
  assert.equal(row.path, filePath, 'the same file, not a copy');
  assert.equal(sha(row.path), dl().sha256);
  w.closeTab(t);
});

test('downloads: cancel, then retry downloads it again', async ({ tb, base, win, assert }) => {
  const w = win();
  freshDir(tb);
  const t = await openLoaded(tb, w, `${base}/page?dl6`);
  dl().chunk = 16 * 1024;
  const id = await start(tb, t, `${base}/dl/range.bin?name=cancelled.bin`);
  tb.ctx.downloads.action(id, 'cancel', false);
  assert.equal((await finished(tb, id)).state, 'cancelled');
  dl().chunk = 256 * 1024;
  tb.ctx.downloads.action(id, 'retry', false);
  await tb.waitFor(() => rowOf(tb, id).state !== 'cancelled', 10000);
  const row = await finished(tb, id);
  dl().chunk = 64 * 1024;
  assert.equal(row.state, 'completed');
  assert.equal(sha(row.path), dl().sha256);
  assert.equal(tb.ctx.downloads.list(false).filter((r) => r.filename.startsWith('cancelled')).length, 1, 'retry reuses the row');
  w.closeTab(t);
});

test('downloads: duplicate and unsafe names, missing and unusable folders', async ({ tb, base, win, assert }) => {
  const w = win();
  const dir = freshDir(tb);
  const t = await openLoaded(tb, w, `${base}/page?dl7`);
  const a = await start(tb, t, `${base}/dl/range.bin?name=same.bin`);
  const b = await start(tb, t, `${base}/dl/range.bin?name=same.bin`);
  const ra = await finished(tb, a);
  const rb = await finished(tb, b);
  assert.deepEqual([ra.filename, rb.filename].sort(), ['same (1).bin', 'same.bin']);
  const evil = await start(tb, t, `${base}/dl/range.bin?name=${encodeURIComponent('..\\..\\evil:na<me>?.bin')}`);
  const re = await finished(tb, evil);
  assert.equal(path.dirname(re.path), dir);
  assert.doesNotMatch(re.filename, /[\\/:<>?]/);
  // A folder that was deleted is created again.
  const gone = path.join(dir, 'gone', 'deeper');
  tb.ctx.settings.set('downloadDir', gone);
  const c = await finished(tb, await start(tb, t, `${base}/dl/range.bin?name=made.bin`));
  assert.equal(c.path, path.join(gone, 'made.bin'));
  assert.equal(sha(c.path), dl().sha256);
  // A folder that cannot exist (its parent is a file): the Downloads folder is used.
  const fallback = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-dl-fallback-'));
  const oldDownloads = app.getPath('downloads');
  app.setPath('downloads', fallback);
  fs.writeFileSync(path.join(dir, 'a-file'), 'x');
  tb.ctx.settings.set('downloadDir', path.join(dir, 'a-file', 'sub'));
  const f = await finished(tb, await start(tb, t, `${base}/dl/range.bin?name=fallback.bin`));
  app.setPath('downloads', oldDownloads);
  assert.equal(f.path, path.join(fallback, 'fallback.bin'));
  assert.equal(f.notice, 'folder-fallback');
  w.closeTab(t);
});

test('downloads: the tab never sleeps while it downloads, and closing it does not stop the file', async ({ tb, base, win, assert }) => {
  const w = win();
  freshDir(tb);
  const t = await openLoaded(tb, w, `${base}/page?dl8`);
  dl().chunk = 16 * 1024;
  const id = await start(tb, t, `${base}/dl/range.bin?name=sleepy.bin`);
  const other = w.newTab();
  assert.equal(w.active, other);
  assert.equal(tb.sleepBlockerOf(t), 'downloading');
  await tb.ctx.sleep.check(Date.now() + 24 * 3600 * 1000);
  assert.equal(t.asleep, false);
  w.closeTab(t);
  dl().chunk = 256 * 1024;
  const row = await finished(tb, id);
  dl().chunk = 64 * 1024;
  assert.equal(row.state, 'completed');
  assert.equal(sha(row.path), dl().sha256);
  w.closeTab(other);
});

test('downloads: quitting asks first while a download runs', async ({ tb, base, win, sleep, assert }) => {
  const w = win();
  freshDir(tb);
  const t = await openLoaded(tb, w, `${base}/page?dl9`);
  dl().chunk = 8 * 1024;
  const id = await start(tb, t, `${base}/dl/range.bin?name=quit.bin`);
  const asked = [];
  const orig = tb.ctx.downloads.askQuit;
  tb.ctx.downloads.askQuit = async (n) => { asked.push(n); return false; };
  app.quit();
  await sleep(300);
  tb.ctx.downloads.askQuit = orig;
  assert.deepEqual(asked, [1]);
  assert.equal(tb.ctx.quitting, false, 'still running');
  assert.equal(rowOf(tb, id).state, 'progressing');
  tb.ctx.downloads.action(id, 'cancel', false);
  await finished(tb, id);
  dl().chunk = 64 * 1024;
  w.closeTab(t);
});

test('downloads: websites cannot reach the download functions', async ({ tb, base, win, assert }) => {
  const w = win();
  const t = await openLoaded(tb, w, `${base}/page?dl10`);
  assert.equal(await t.wc.executeJavaScript('typeof tb'), 'undefined');
  w.closeTab(t);
});

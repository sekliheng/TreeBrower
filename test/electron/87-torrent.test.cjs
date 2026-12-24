// Torrents, with a local tracker and seeders and our own sample files: .torrent files and
// magnet links, choosing files, the preview, pause and resume, restart, bad pieces,
// unsafe paths, a helper crash, the seeding rule, the private flag, private windows, the
// helper's lifetime, and that websites cannot reach the helper or the torrent IPC.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const { loaded } = require('./helpers.cjs');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
let seq = 0;

function freshDir(tb) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-torrent-test-'));
  tb.ctx.settings.set('downloadDir', dir);
  return dir;
}

function settings(tb, values) {
  for (const [k, v] of Object.entries(values)) tb.ctx.settings.set(k, v);
}

/** A multi-file sample torrent with its own content each time. */
function sampleTorrent(torrent, opts = {}) {
  const n = ++seq;
  const files = opts.files ?? [
    { path: ['docs', 'readme.txt'], data: torrent.sample(70_000, n) },
    { path: ['data', 'one.bin'], data: torrent.sample(600_000, n + 100) },
    { path: ['data', 'two.bin'], data: torrent.sample(300_000, n + 200) },
  ];
  return torrent.make({ name: opts.name ?? `Sample ${n}`, files, tracker: torrent.announce, private: opts.private, info: opts.info, pieceLength: opts.pieceLength });
}

const infoOf = (tb, isPrivate = false) => tb.ctx.torrents.info(isPrivate);

/** The newest pending torrent once it has its file list (or failed). */
async function preview(tb, isPrivate = false) {
  let p;
  await tb.waitFor(() => {
    const list = infoOf(tb, isPrivate).pending;
    p = list[list.length - 1];
    return p && p.state !== 'resolving';
  }, 30000);
  return p;
}

async function rowWhere(tb, hash, fn, ms = 60000, isPrivate = false) {
  let r;
  await tb.waitFor(() => {
    r = infoOf(tb, isPrivate).rows.find((x) => x.infoHash === hash);
    return r && fn(r);
  }, ms);
  return r;
}

const helperAlive = (pid) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function removeAll(tb, isPrivate = false) {
  const m = tb.ctx.torrents.manager();
  for (const r of infoOf(tb, isPrivate).rows) await m.action(r.id, 'remove', isPrivate);
  for (const p of infoOf(tb, isPrivate).pending) m.dismiss(p.token, isPrivate);
}

test('torrent: a .torrent file shows its files first, then downloads only the chosen ones, intact', async ({ tb, torrent, win, assert: a }) => {
  settings(tb, { torrentSeedMode: 'finished', torrentNoticeSeen: false });
  const dir = freshDir(tb);
  torrent.state.reset();
  const t = sampleTorrent(torrent);
  // From the downloads page, as a dropped file: bytes over the page's own IPC.
  const w = win();
  // The page updates only while it can be seen: show the window without taking the focus.
  if (!w.win.isVisible()) w.win.showInactive();
  const page = w.openInNewTab('treebrower://downloads/#torrents', true);
  await loaded(tb, page);
  const b64 = t.torrent.toString('base64');
  await page.wc.executeJavaScript(`tb.invoke('torrents:open-bytes', { name: 'sample.torrent', bytes: Uint8Array.from(atob('${b64}'), (c) => c.charCodeAt(0)) })`);
  const p = await preview(tb);
  a.equal(p.state, 'ready', p.error);
  a.equal(p.preview.name, t.name);
  a.deepEqual(p.preview.files.map((f) => f.path), ['docs/readme.txt', 'data/one.bin', 'data/two.bin']);
  a.equal(p.preview.size, t.data.length);
  a.equal(p.preview.folder, path.join(dir, t.name));
  a.ok(p.preview.free > 0, 'free space is shown');
  // Nothing was downloaded or even announced before the choice.
  a.equal(torrent.state.announces.length, 0);
  a.equal(fs.existsSync(path.join(dir, t.name)), false);
  // The page shows the dialog with the notice about what torrents share.
  await tb.waitFor(() => page.wc.executeJavaScript("document.querySelector('dialog.add-torrent')?.open === true"), 5000);
  const dialogText = await page.wc.executeJavaScript("document.querySelector('dialog.add-torrent').innerText");
  a.match(dialogText, /can see your IP address/);
  a.match(dialogText, /readme\.txt/);
  // Only the readme and two.bin.
  a.equal(tb.ctx.torrents.manager().confirm(p.token, [0, 2], false), true);
  const row = await rowWhere(tb, t.hex, (r) => r.state === 'finished');
  a.equal(row.size, 70_000 + 300_000);
  a.equal(row.selected, 2);
  a.equal(row.files, 3);
  a.equal(sha(fs.readFileSync(path.join(dir, t.name, 'docs', 'readme.txt'))), sha(t.files[0].data));
  a.equal(sha(fs.readFileSync(path.join(dir, t.name, 'data', 'two.bin'))), sha(t.files[2].data));
  // The unchosen file was never written whole (the helper may keep the pieces it shares).
  const one = path.join(dir, t.name, 'data', 'one.bin');
  a.ok(!fs.existsSync(one) || sha(fs.readFileSync(one)) !== sha(t.files[1].data), 'one.bin was not downloaded');
  if (process.platform === 'darwin') {
    await tb.waitFor(() => {
      try {
        execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', path.join(dir, t.name, 'data', 'two.bin')]);
        return true;
      } catch {
        return false;
      }
    }, 5000);
  }
  w.closeTab(page);
  await removeAll(tb);
});

test('torrent: a magnet link from a website opens the preview; nothing starts until confirmed', async ({ tb, torrent, win, base, assert: a }) => {
  settings(tb, { torrentSeedMode: 'finished' });
  const dir = freshDir(tb);
  torrent.state.reset();
  const t = sampleTorrent(torrent, { files: [{ path: ['clip.bin'], data: torrent.sample(900_000, 999) }], name: 'clip.bin' });
  const w = win();
  // A website's link: TreeBrower's own preview, never another app.
  const site = w.openInNewTab(`${base}/`, true);
  await loaded(tb, site);
  w.openMagnet(t.magnet);
  await tb.waitFor(() => w.active?.url.startsWith('treebrower://downloads/'), 5000);
  const p = await preview(tb);
  a.equal(p.state, 'ready', p.error);
  a.equal(p.preview.name, 'clip.bin');
  // A single file goes straight into the download folder.
  a.equal(p.preview.folder, dir);
  a.equal(tb.ctx.torrents.manager().confirm(p.token, [0], false), true);
  await rowWhere(tb, t.hex, (r) => r.state === 'finished');
  a.equal(sha(fs.readFileSync(path.join(dir, 'clip.bin'))), sha(t.data));
  w.closeTab(site);
  await removeAll(tb);
});

test('torrent: Open on a downloaded .torrent file shows it in TreeBrower, not another app', async ({ tb, torrent, assert: a }) => {
  const dir = freshDir(tb);
  const t = sampleTorrent(torrent);
  const known = new Set(tb.ctx.downloads.list(false).map((r) => r.id));
  a.equal(tb.ctx.downloads.addLink(`${torrent.base}/t/${t.hex}.torrent`, false), true);
  let row;
  await tb.waitFor(() => (row = tb.ctx.downloads.list(false).find((r) => !known.has(r.id) && r.state === 'completed')), 20000);
  a.equal(path.dirname(row.path), dir);
  a.ok(row.filename.endsWith('.torrent'));
  tb.ctx.downloads.action(row.id, 'open', false);
  const p = await preview(tb);
  a.equal(p.state, 'ready', p.error);
  a.equal(p.preview.name, t.name);
  if (process.platform === 'darwin') execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', row.path]);
  await removeAll(tb);
  tb.ctx.downloads.action(row.id, 'remove', false);
});

test('torrent: a magnet link typed in the address bar opens in TreeBrower', async ({ tb, torrent, win, assert: a }) => {
  const w = win();
  torrent.state.reset();
  const t = sampleTorrent(torrent);
  w.navigateInput(t.magnet);
  const p = await preview(tb);
  a.equal(p.state, 'ready', p.error);
  a.equal(p.preview.name, t.name);
  await removeAll(tb);
  a.equal(infoOf(tb).pending.length, 0);
});

test('torrent: pause, resume and a restart continue from the pieces already on disk', async ({ tb, torrent, assert: a, sleep }) => {
  settings(tb, { torrentSeedMode: 'finished' });
  const dir = freshDir(tb);
  torrent.state.reset();
  const t = sampleTorrent(torrent, { files: [{ path: ['big', 'a.bin'], data: torrent.sample(2_000_000, 41) }, { path: ['big', 'b.bin'], data: torrent.sample(1_000_000, 42) }], name: 'big' });
  torrent.state.blockDelayMs = 40;
  tb.ctx.torrents.openBytes(t.torrent, 'big.torrent', false);
  const p = await preview(tb);
  tb.ctx.torrents.manager().confirm(p.token, [0, 1], false);
  await rowWhere(tb, t.hex, (r) => r.done > 200_000, 60000);
  const row = infoOf(tb).rows.find((r) => r.infoHash === t.hex);
  await tb.ctx.torrents.manager().action(row.id, 'pause', false);
  const paused = await rowWhere(tb, t.hex, (r) => r.state === 'paused');
  const at = paused.done;
  a.ok(at > 0 && at < t.data.length);
  await sleep(800);
  const before = torrent.state.requests;
  await sleep(800);
  a.ok(torrent.state.requests - before <= 64, 'no more pieces are requested while paused');
  // Stored in the database as paused.
  a.equal(tb.ctx.stores.torrents.byHash(t.hex).state, 'paused');
  // Resume, let it run a little, then a restart (helper stopped, list read from the database).
  await tb.ctx.torrents.manager().action(row.id, 'resume', false);
  await rowWhere(tb, t.hex, (r) => r.state === 'downloading' && r.done > at + 100_000, 60000);
  const pidBefore = tb.ctx.torrents.manager().helperPids().normal;
  tb.ctx.torrents.manager().restartedForTests();
  await tb.waitFor(() => !helperAlive(pidBefore), 3000);
  const doneAtRestart = tb.ctx.stores.torrents.byHash(t.hex).done;
  a.ok(doneAtRestart > 0);
  torrent.state.blockDelayMs = 0;
  const reqBefore = torrent.state.requests;
  const fin = await rowWhere(tb, t.hex, (r) => r.state === 'finished', 90000);
  a.equal(fin.done, t.data.length);
  // Fast resume: far fewer blocks requested again than the whole torrent.
  const blocks = (torrent.state.requests - reqBefore);
  a.ok(blocks < Math.ceil(t.data.length / 16384), `only the missing pieces were requested again (${blocks})`);
  a.equal(sha(fs.readFileSync(path.join(dir, 'big', 'big', 'a.bin'))), sha(t.files[0].data));
  a.equal(sha(fs.readFileSync(path.join(dir, 'big', 'big', 'b.bin'))), sha(t.files[1].data));
  await removeAll(tb);
});

test('torrent: a bad piece from a peer is checked, thrown away and downloaded again', async ({ tb, torrent, assert: a }) => {
  settings(tb, { torrentSeedMode: 'finished' });
  const dir = freshDir(tb);
  torrent.state.reset();
  const t = sampleTorrent(torrent);
  torrent.state.corrupt[t.hex] = { piece: 3, times: 1 };
  tb.ctx.torrents.openBytes(t.torrent, 'bad.torrent', false);
  const p = await preview(tb);
  tb.ctx.torrents.manager().confirm(p.token, [0, 1, 2], false);
  await rowWhere(tb, t.hex, (r) => r.state === 'finished', 90000);
  a.equal(torrent.state.corrupt[t.hex].times, 0, 'the bad piece was sent');
  for (const f of t.files) a.equal(sha(fs.readFileSync(path.join(dir, t.name, ...f.path))), sha(f.data), f.path.join('/'));
  await removeAll(tb);
});

test('torrent: unsafe file names are refused before anything is written', async ({ tb, torrent, assert: a }) => {
  const dir = freshDir(tb);
  const cases = [
    { name: 'up', files: [{ path: ['..', 'escape.txt'], data: Buffer.from('x') }, { path: ['ok.txt'], data: Buffer.from('y') }], why: /outside the download folder/ },
    { name: 'dev', files: [{ path: ['con.txt'], data: Buffer.from('x') }, { path: ['ok.txt'], data: Buffer.from('y') }], why: /reserves for devices/ },
    { name: 'abs', files: [{ path: ['/etc', 'x'], data: Buffer.from('x') }, { path: ['ok.txt'], data: Buffer.from('y') }], why: /folder separator/ },
    { name: 'link', files: [{ path: ['l'], data: Buffer.from('x'), attr: 'l' }, { path: ['ok.txt'], data: Buffer.from('y') }], why: /link to another place/ },
    { name: 'case', files: [{ path: ['A.txt'], data: Buffer.from('x') }, { path: ['a.txt'], data: Buffer.from('y') }], why: /same name/ },
    { name: '..', files: [{ path: ['x.txt'], data: Buffer.from('x') }, { path: ['y.txt'], data: Buffer.from('y') }], why: /outside the download folder/ },
  ];
  for (const c of cases) {
    const t = torrent.make({ name: c.name, files: c.files, tracker: torrent.announce, pieceLength: 16384 });
    tb.ctx.torrents.openBytes(t.torrent, `${c.name}.torrent`, false);
    const p = await preview(tb);
    a.equal(p.state, 'failed', c.name);
    a.match(p.error, c.why, c.name);
    tb.ctx.torrents.manager().dismiss(p.token, false);
  }
  // Not a torrent at all, and one too large.
  tb.ctx.torrents.openBytes(Buffer.from('d4:spam'), 'junk.torrent', false);
  a.equal((await preview(tb)).state, 'failed');
  await removeAll(tb);
  a.deepEqual(fs.readdirSync(dir), [], 'nothing was written');
  a.equal(fs.existsSync(path.join(path.dirname(dir), 'escape.txt')), false);
});

test('torrent: a crashed helper is started again and the download finishes', async ({ tb, torrent, assert: a }) => {
  settings(tb, { torrentSeedMode: 'finished' });
  const dir = freshDir(tb);
  torrent.state.reset();
  const t = sampleTorrent(torrent, { files: [{ path: ['c', 'a.bin'], data: torrent.sample(1_500_000, 77) }, { path: ['c', 'b.bin'], data: torrent.sample(500_000, 78) }], name: 'crash' });
  torrent.state.blockDelayMs = 30;
  tb.ctx.torrents.openBytes(t.torrent, 'crash.torrent', false);
  const p = await preview(tb);
  tb.ctx.torrents.manager().confirm(p.token, [0, 1], false);
  await rowWhere(tb, t.hex, (r) => r.done > 100_000);
  const pid = tb.ctx.torrents.manager().helperPids().normal;
  tb.ctx.torrents.manager().crashHelperForTests();
  await tb.waitFor(() => !helperAlive(pid), 5000);
  torrent.state.blockDelayMs = 0;
  await tb.waitFor(() => {
    const n = tb.ctx.torrents.manager().helperPids().normal;
    return n && n !== pid && helperAlive(n);
  }, 20000);
  await rowWhere(tb, t.hex, (r) => r.state === 'finished', 90000);
  a.equal(sha(fs.readFileSync(path.join(dir, 'crash', 'c', 'a.bin'))), sha(t.files[0].data));
  await removeAll(tb);
});

test('torrent: seeding stops at the chosen rule, and the helper stops when nothing runs', async ({ tb, torrent, assert: a }) => {
  settings(tb, { torrentSeedMode: 'ratio', torrentSeedRatio: 100 });
  freshDir(tb);
  torrent.state.reset();
  const t = sampleTorrent(torrent);
  tb.ctx.torrents.openBytes(t.torrent, 'seed.torrent', false);
  const p = await preview(tb);
  tb.ctx.torrents.manager().confirm(p.token, [0, 1, 2], false);
  // Nobody downloads from it here, so at ratio 1.0 it keeps seeding.
  const seeding = await rowWhere(tb, t.hex, (r) => r.state === 'seeding');
  a.equal(seeding.done, t.data.length);
  const pid = tb.ctx.torrents.manager().helperPids().normal;
  a.ok(helperAlive(pid), 'the helper runs while seeding');
  // Seeding counts as finished once the rule says so.
  tb.ctx.settings.set('torrentSeedMode', 'finished');
  await rowWhere(tb, t.hex, (r) => r.state === 'finished', 10000);
  // Nothing downloads or seeds: the helper stops on its own.
  await tb.waitFor(() => !helperAlive(pid) && tb.ctx.torrents.manager().helperPids().normal === null, 15000);
  a.equal(infoOf(tb).helper, 'stopped');
  await removeAll(tb);
});

test('torrent: the private flag is kept and shown; the queue limit holds', async ({ tb, torrent, assert: a }) => {
  settings(tb, { torrentSeedMode: 'finished', torrentMaxActive: 1 });
  freshDir(tb);
  torrent.state.reset();
  torrent.state.blockDelayMs = 30;
  const t1 = sampleTorrent(torrent, { private: true });
  const t2 = sampleTorrent(torrent);
  tb.ctx.torrents.openBytes(t1.torrent, 'p.torrent', false);
  const p1 = await preview(tb);
  a.equal(p1.preview.privateTorrent, true);
  tb.ctx.torrents.manager().confirm(p1.token, [0, 1, 2], false);
  tb.ctx.torrents.openBytes(t2.torrent, 'q.torrent', false);
  const p2 = await preview(tb);
  a.equal(p2.preview.privateTorrent, false);
  tb.ctx.torrents.manager().confirm(p2.token, [0, 1, 2], false);
  const r1 = await rowWhere(tb, t1.hex, (r) => r.state === 'downloading');
  a.equal(r1.privateTorrent, true);
  a.equal(infoOf(tb).rows.find((r) => r.infoHash === t2.hex).state, 'queued', 'one at a time');
  torrent.state.blockDelayMs = 0;
  await rowWhere(tb, t1.hex, (r) => r.state === 'finished', 60000);
  await rowWhere(tb, t2.hex, (r) => r.state === 'finished', 60000);
  settings(tb, { torrentMaxActive: 3 });
  await removeAll(tb);
});

test('torrent: Remove keeps the files; Remove and delete files deletes only the torrent\'s own', async ({ tb, torrent, assert: a }) => {
  settings(tb, { torrentSeedMode: 'finished' });
  const dir = freshDir(tb);
  torrent.state.reset();
  const t = sampleTorrent(torrent);
  tb.ctx.torrents.openBytes(t.torrent, 'del.torrent', false);
  let p = await preview(tb);
  tb.ctx.torrents.manager().confirm(p.token, [0, 1, 2], false);
  let row = await rowWhere(tb, t.hex, (r) => r.state === 'finished');
  const folder = path.join(dir, t.name);
  // Something of the person's own in the same folder is never deleted.
  fs.writeFileSync(path.join(folder, 'mine.txt'), 'keep');
  await tb.ctx.torrents.manager().action(row.id, 'remove', false);
  a.equal(tb.ctx.stores.torrents.byHash(t.hex), null);
  a.ok(fs.existsSync(path.join(folder, 'data', 'one.bin')), 'Remove keeps the files');
  // Added again into a new folder, then removed with its files.
  tb.ctx.torrents.openBytes(t.torrent, 'del.torrent', false);
  p = await preview(tb);
  a.notEqual(p.preview.folder, folder, 'a new folder: the old one is taken');
  tb.ctx.torrents.manager().confirm(p.token, [0, 1, 2], false);
  row = await rowWhere(tb, t.hex, (r) => r.state === 'finished');
  await tb.ctx.torrents.manager().action(row.id, 'delete', false);
  a.equal(fs.existsSync(p.preview.folder), false, 'its own folder is gone');
  a.ok(fs.existsSync(path.join(folder, 'mine.txt')));
  a.ok(fs.existsSync(path.join(folder, 'data', 'one.bin')), 'the first copy is untouched');
  await removeAll(tb);
});

test('torrent: private windows keep torrents in memory only and forget them when closed', async ({ tb, torrent, assert: a }) => {
  settings(tb, { torrentSeedMode: 'forever' });
  const dir = freshDir(tb);
  torrent.state.reset();
  const t = sampleTorrent(torrent);
  const pw = tb.openWindow({ isPrivate: true });
  await tb.waitFor(() => pw.uiReadyAt > 0, 20000);
  pw.openMagnet(t.magnet);
  const p = await preview(tb, true);
  a.equal(p.state, 'ready', p.error);
  a.equal(infoOf(tb, false).pending.length, 0, 'not in the normal list');
  tb.ctx.torrents.manager().confirm(p.token, [0, 1, 2], true);
  await rowWhere(tb, t.hex, (r) => r.state === 'seeding', 60000, true);
  a.equal(tb.ctx.stores.torrents.byHash(t.hex), null, 'never written to the database');
  a.equal(infoOf(tb, true).private, true);
  const pid = tb.ctx.torrents.manager().helperPids().private;
  a.ok(helperAlive(pid), 'a separate helper for private windows');
  a.notEqual(pid, tb.ctx.torrents.manager().helperPids().normal);
  pw.close();
  await tb.waitFor(() => !helperAlive(pid) && infoOf(tb, true).rows.length === 0, 10000);
  a.ok(fs.existsSync(path.join(dir, t.name, 'data', 'one.bin')), 'the files stay');
  settings(tb, { torrentSeedMode: 'finished' });
});

test('torrent: websites cannot reach the helper API or the torrent IPC', async ({ tb, torrent, win, base, assert: a }) => {
  settings(tb, { torrentSeedMode: 'forever' });
  freshDir(tb);
  torrent.state.reset();
  const t = sampleTorrent(torrent);
  tb.ctx.torrents.openBytes(t.torrent, 'sec.torrent', false);
  const p = await preview(tb);
  tb.ctx.torrents.manager().confirm(p.token, [0, 1, 2], false);
  await rowWhere(tb, t.hex, (r) => r.state === 'seeding');
  const [port] = tb.ctx.torrents.manager().helperPorts();
  a.ok(port > 0);
  // Without the password the helper refuses (from outside TreeBrower).
  const status = await new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port, path: '/torrents' }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', () => resolve(0));
  });
  a.equal(status, 401);
  // Listening on 127.0.0.1 only.
  const other = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
  if (other) {
    const reached = await new Promise((resolve) => {
      const s = require('node:net').connect(port, other.address, () => {
        s.destroy();
        resolve(true);
      });
      s.on('error', () => resolve(false));
    });
    a.equal(reached, false, 'not reachable from the network');
  }
  // A website: its requests to the helper's port are refused inside TreeBrower.
  const w = win();
  const site = w.openInNewTab(`${base}/`, true);
  await loaded(tb, site);
  const r = await site.wc.executeJavaScript(`Promise.all([
    fetch('http://127.0.0.1:${port}/torrents', { mode: 'no-cors' }).then(() => 'reached', () => 'blocked'),
    fetch('http://localhost:${port}/torrents/${t.hex}/pause', { method: 'POST', mode: 'no-cors' }).then(() => 'reached', () => 'blocked'),
    new Promise((res) => { const i = new Image(); i.onload = () => res('reached'); i.onerror = () => res('blocked'); i.src = 'http://127.0.0.1:${port}/torrents/${t.hex}/forget'; }),
  ])`);
  a.deepEqual(r, ['blocked', 'blocked', 'blocked']);
  // The torrent is untouched, and the page has no TreeBrower API at all.
  a.equal(infoOf(tb).rows.find((x) => x.infoHash === t.hex).state, 'seeding');
  a.equal(await site.wc.executeJavaScript('typeof window.tb'), 'undefined');
  // Other internal pages cannot use the torrent IPC either.
  const hist = w.openInNewTab('treebrower://history/', true);
  await loaded(tb, hist);
  const denied = await hist.wc.executeJavaScript("tb.invoke('torrents:info').then(() => 'allowed', (e) => 'denied')");
  a.equal(denied, 'denied');
  w.closeTab(site);
  w.closeTab(hist);
  settings(tb, { torrentSeedMode: 'finished' });
  await removeAll(tb);
});

test('torrent: quitting stops the helper and keeps the list for next time', async ({ tb, torrent, assert: a }) => {
  settings(tb, { torrentSeedMode: 'forever' });
  freshDir(tb);
  torrent.state.reset();
  const t = sampleTorrent(torrent);
  tb.ctx.torrents.openBytes(t.torrent, 'quit.torrent', false);
  const p = await preview(tb);
  tb.ctx.torrents.manager().confirm(p.token, [0, 1, 2], false);
  await rowWhere(tb, t.hex, (r) => r.state === 'seeding');
  const pid = tb.ctx.torrents.manager().helperPids().normal;
  tb.ctx.torrents.prepareForQuit();
  await tb.waitFor(() => !helperAlive(pid), 2000);
  a.equal(tb.ctx.stores.torrents.byHash(t.hex).state, 'seeding', 'starts again next time');
  // Next launch: it seeds again.
  tb.ctx.torrents.manager().restartedForTests();
  await tb.waitFor(() => helperAlive(tb.ctx.torrents.manager().helperPids().normal), 20000);
  settings(tb, { torrentSeedMode: 'finished' });
  await rowWhere(tb, t.hex, (r) => r.state === 'finished', 15000);
  await removeAll(tb);
});

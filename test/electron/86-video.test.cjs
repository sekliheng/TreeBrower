// Video downloads: detection, the button and its rules, the menu, direct files, HLS and
// DASH (muxed, separate audio, several qualities), iframes, several videos, page changes
// without reload, fullscreen, failures, resume, encrypted, live and blocked services, fake
// clicks, settings, and private windows. Only our own sample videos on a local server.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { BrowserWindow, app } = require('electron');
const { loaded } = require('./helpers.cjs');

const root = path.join(__dirname, '..', '..');
const mb = require(path.join(root, 'node_modules/mediabunny/dist/bundles/mediabunny.node.cjs'));

const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const rowOf = (tb, id) => tb.ctx.downloads.list(false).find((r) => r.id === id);

function freshDir(tb) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-video-test-'));
  tb.ctx.settings.set('downloadDir', dir);
  return dir;
}

async function openPage(tb, w, url) {
  // Media needs a window that draws: show it without taking the focus.
  if (!w.win.isVisible()) w.win.showInactive();
  const t = w.openInNewTab(url, true);
  await loaded(tb, t);
  return t;
}

const info = (tb, t) => tb.ctx.videos.toolbarInfo(t);
async function ready(tb, t) {
  await tb.waitFor(() => info(tb, t)?.state === 'ready', 15000);
  // The sample player keeps fetching its segments for a moment; let it finish first.
  if (t.url.includes('/page/mse')) await tb.waitFor(() => t.wc.executeJavaScript('window.mseReady === true'), 10000);
}

/** Plays the first video: the button shows for 3 seconds (synthetic mouse moves do not reach pages in tests). */
async function buttonShown(tb, t, sleep) {
  await kick(t, 'video');
  await sleep(700);
  const open = await t.wc.executeJavaScript("!!document.querySelector('treebrower-video-download')?.matches(':popover-open')", true);
  await t.wc.executeJavaScript("document.querySelector('video').pause()", true);
  return open;
}

/** Lets the page's video load its metadata (some pages only load on play). */
const pageJs = (t, code) => t.wc.executeJavaScript(code, true);
/**
 * Starts playback without waiting for its promise: in a hidden window on a slow machine the
 * media may never start, and the promise then never settles. The tests wait for what they
 * check (the button) with their own time limit instead.
 */
const kick = (t, sel) => pageJs(t, `(() => { const v = document.querySelector(${JSON.stringify(sel)}); v.play().catch(() => {}); return true; })()`);

async function menu(tb, t, element = null) {
  const m = await tb.ctx.videos.menu(t, element);
  return m;
}

async function newRow(tb, known) {
  let row;
  await tb.waitFor(() => (row = tb.ctx.downloads.list(false).find((r) => !known.has(r.id))), 15000);
  return row.id;
}

async function choose(tb, t, item) {
  const known = new Set(tb.ctx.downloads.list(false).map((r) => r.id));
  assert(tb.ctx.videos.choose(t, item.token), 'the choice starts a download');
  return newRow(tb, known);
}

function assert(ok, msg) {
  if (!ok) throw new Error(msg);
}

async function finished(tb, id, ms = 60000) {
  await tb.waitFor(() => ['completed', 'interrupted', 'cancelled'].includes(rowOf(tb, id)?.state), ms);
  return rowOf(tb, id);
}

/** Tracks of a finished file, read with Mediabunny: kind, start and end in seconds. */
async function probe(file) {
  const input = new mb.Input({ source: new mb.FilePathSource(file), formats: mb.ALL_FORMATS });
  try {
    const tracks = [];
    for (const tr of await input.getTracks()) {
      tracks.push({ kind: tr.isVideoTrack() ? 'video' : 'audio', codec: await tr.getCodec(), start: await tr.getFirstTimestamp(), end: await tr.computeDuration() });
    }
    return { duration: await input.computeDuration(), tracks, format: (await input.getFormat()).name };
  } finally {
    input.dispose();
  }
}

/** Plays a finished file to its end in Chromium (muted, 8x speed). */
async function plays(file) {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  try {
    const html = path.join(path.dirname(file), `play-${process.pid}.html`);
    fs.writeFileSync(html, `<!DOCTYPE html><video id="v" muted src="${pathToFileURL(file).href}"></video>`);
    await win.loadFile(html);
    const r = await win.webContents.executeJavaScript(`new Promise((resolve) => {
      const v = document.getElementById('v');
      const t = setTimeout(() => resolve({ error: 'timeout', at: v.currentTime }), 20000);
      v.onerror = () => resolve({ error: String(v.error && v.error.message || v.error && v.error.code) });
      v.onended = () => { clearTimeout(t); resolve({ ended: true, duration: v.duration, width: v.videoWidth, height: v.videoHeight, at: v.currentTime }); };
      v.playbackRate = 8;
      v.play().catch((e) => resolve({ error: String(e) }));
    })`, true);
    fs.rmSync(html, { force: true });
    return r;
  } finally {
    win.destroy();
  }
}

const fixture = (video, rel) => path.join(video.root, rel);

// ------------------------------------------------------------------ direct files

test('video: an MP4 file on a page is offered with its real size and downloads intact', async ({ tb, video, win, assert: a }) => {
  const w = win();
  freshDir(tb);
  video.state.reset();
  const t = await openPage(tb, w, `${video.base}/page/file?src=/v/clip.mp4&title=${encodeURIComponent('Clip: one/two')}`);
  await ready(tb, t);
  a.deepEqual(info(tb, t), { state: 'ready', count: 1 });
  const m = await menu(tb, t);
  a.equal(m.state, 'ready');
  a.equal(m.groups.length, 1);
  const [item] = m.groups[0].items;
  a.equal(item.label, '360p');
  a.equal(item.format, 'MP4');
  a.equal(item.size, fs.statSync(fixture(video, 'clip.mp4')).size);
  a.equal(item.estimated, false);
  const id = await choose(tb, t, item);
  const row = await finished(tb, id);
  a.equal(row.state, 'completed');
  a.equal(row.category, 'video');
  a.equal(row.filename, 'Clip one two.mp4', 'named after the page title, unsafe characters removed');
  a.equal(sha(row.path), sha(fixture(video, 'clip.mp4')));
  // The page's own address went with it as the referrer.
  a.ok(video.state.requests.some((r) => r.path === '/v/clip.mp4' && r.referer && r.referer.includes('/page/file')));
  w.closeTab(t);
});

test('video: a WebM file is offered as WebM', async ({ tb, video, win, assert: a }) => {
  const w = win();
  freshDir(tb);
  const t = await openPage(tb, w, `${video.base}/page/file?src=/v/clip.webm&title=Web`);
  await ready(tb, t);
  const m = await menu(tb, t);
  a.equal(m.groups[0].items[0].format, 'WEBM');
  const id = await choose(tb, t, m.groups[0].items[0]);
  const row = await finished(tb, id);
  a.equal(row.filename, 'Web.webm');
  a.equal(sha(row.path), sha(fixture(video, 'clip.webm')));
  w.closeTab(t);
});

// ------------------------------------------------------------------ streams

test('video: HLS with sound in the video segments joins into one playable MP4', async ({ tb, video, win, assert: a }) => {
  const w = win();
  freshDir(tb);
  const t = await openPage(tb, w, `${video.base}/page/mse?m=/v/hls-ts/master.m3u8&title=Muxed`);
  await ready(tb, t);
  const m = await menu(tb, t);
  a.equal(m.state, 'ready');
  a.deepEqual(m.groups[0].items.map((i) => i.label), ['360p', '180p'], 'qualities from the master playlist, best first; no audio-only (sound is muxed)');
  a.ok(m.groups[0].items.every((i) => i.estimated && i.size > 0), 'sizes are estimates from the bit rates');
  const id = await choose(tb, t, m.groups[0].items[0]);
  const row = await finished(tb, id);
  a.equal(row.state, 'completed', `problem: ${row.problem}`);
  a.equal(row.filename, 'Muxed.mp4');
  a.equal(fs.existsSync(`${row.path}.tbvideo`), false, 'temporary segments removed');
  const p = await probe(row.path);
  a.deepEqual(p.tracks.map((x) => x.kind).sort(), ['audio', 'video']);
  a.ok(Math.abs(p.duration - 4) < 0.25, `length ${p.duration}`);
  for (const tr of p.tracks) a.ok(tr.start < 0.1 && Math.abs(tr.end - 4) < 0.25, `${tr.kind} ${tr.start}-${tr.end}: in sync`);
  const play = await plays(row.path);
  a.ok(play.ended, `played to the end: ${JSON.stringify(play)}`);
  a.equal(play.width, 640);
  w.closeTab(t);
});

test('video: HLS with separate audio: video+audio and audio only', async ({ tb, video, win, assert: a }) => {
  const w = win();
  freshDir(tb);
  const t = await openPage(tb, w, `${video.base}/page/mse?m=/v/hls-cmaf/master.m3u8&title=Separate`);
  await ready(tb, t);
  const m = await menu(tb, t);
  a.deepEqual(m.groups[0].items.map((i) => i.label), ['360p', '180p', 'Audio only']);
  const id = await choose(tb, t, m.groups[0].items[1]);
  const row = await finished(tb, id);
  a.equal(row.state, 'completed', `problem: ${row.problem}`);
  const p = await probe(row.path);
  a.deepEqual(p.tracks.map((x) => x.kind).sort(), ['audio', 'video']);
  for (const tr of p.tracks) a.ok(tr.start < 0.1 && Math.abs(tr.end - 4) < 0.3, `${tr.kind} ${tr.start}-${tr.end}`);
  const play = await plays(row.path);
  a.ok(play.ended, JSON.stringify(play));
  a.equal(play.width, 320);

  const m2 = await menu(tb, t);
  const id2 = await choose(tb, t, m2.groups[0].items.find((i) => i.audioOnly));
  const row2 = await finished(tb, id2);
  a.equal(row2.state, 'completed', `problem: ${row2.problem}`);
  a.equal(row2.filename, 'Separate.m4a');
  const p2 = await probe(row2.path);
  a.deepEqual(p2.tracks.map((x) => x.kind), ['audio']);
  a.ok(Math.abs(p2.duration - 4) < 0.3, `audio length ${p2.duration}`);
  w.closeTab(t);
});

test('video: DASH with separate audio joins into one playable file', async ({ tb, video, win, assert: a }) => {
  const w = win();
  freshDir(tb);
  const t = await openPage(tb, w, `${video.base}/page/mse?m=/v/dash/manifest.mpd&title=Dash`);
  await ready(tb, t);
  const m = await menu(tb, t);
  a.deepEqual(m.groups[0].items.map((i) => i.label), ['360p', '180p', 'Audio only']);
  const id = await choose(tb, t, m.groups[0].items[0]);
  const row = await finished(tb, id);
  a.equal(row.state, 'completed', `problem: ${row.problem}`);
  const p = await probe(row.path);
  a.deepEqual(p.tracks.map((x) => x.kind).sort(), ['audio', 'video']);
  for (const tr of p.tracks) a.ok(tr.start < 0.1 && Math.abs(tr.end - 4) < 0.3, `${tr.kind} ${tr.start}-${tr.end}`);
  a.ok((await plays(row.path)).ended);
  w.closeTab(t);
});

test('video: a failed segment is retried; pause, crash and resume keep finished segments', async ({ tb, video, win, assert: a }) => {
  const w = win();
  freshDir(tb);
  video.state.reset();
  const t = await openPage(tb, w, `${video.base}/page/mse?m=/v/hls-cmaf/master.m3u8&title=Resume`);
  await ready(tb, t);
  const m = await menu(tb, t);
  // One segment fails twice, and every segment is slow, so the download can be stopped midway.
  video.state.fail = { match: '/v360/segment-1-2', times: 2, status: 500 };
  video.state.segmentDelay = 700;
  video.state.requests = [];
  const id = await choose(tb, t, m.groups[0].items[0]);
  await tb.waitFor(() => (rowOf(tb, id).segments?.done ?? 0) >= 3, 20000);
  tb.ctx.downloads.crashForTests();
  a.equal(rowOf(tb, id).state, 'interrupted');
  const before = video.state.requests.filter((r) => r.path.endsWith('.m4s')).map((r) => r.path);
  video.state.segmentDelay = 0;
  video.state.requests = [];
  tb.ctx.downloads.action(id, 'retry', false);
  const row = await finished(tb, id);
  a.equal(row.state, 'completed', `problem: ${row.problem}`);
  const after = video.state.requests.filter((r) => r.path.endsWith('.m4s')).map((r) => r.path);
  const total = 5 + 6; // video: init + 4 segments; audio: init + 5 segments
  a.ok(after.length < total, `only missing segments fetched again (${after.length} of ${total}; ${before.length} before)`);
  a.ok((await probe(row.path)).tracks.length === 2);
  w.closeTab(t);
});

test('video: an expired link stops with a clear problem, and cancel removes temporary files', async ({ tb, video, win, assert: a }) => {
  const w = win();
  freshDir(tb);
  video.state.reset();
  const t = await openPage(tb, w, `${video.base}/page/mse?m=/v/hls-cmaf/master.m3u8&title=Expired`);
  await ready(tb, t);
  const m = await menu(tb, t);
  video.state.fail = { match: '/segment-1-3', times: Infinity, status: 403 };
  const id = await choose(tb, t, m.groups[0].items[0]);
  const row = await finished(tb, id);
  a.equal(row.state, 'interrupted');
  a.equal(row.problem, 'expired');
  a.ok(fs.existsSync(`${row.path}.tbvideo`), 'finished segments kept for a retry');
  tb.ctx.downloads.action(id, 'cancel', false);
  await tb.waitFor(() => !fs.existsSync(`${row.path}.tbvideo`), 5000);
  video.state.reset();
  w.closeTab(t);
});

// ------------------------------------------------------------------ where the button shows

test('video: iframes, several videos, and a page that changes video without reloading', async ({ tb, video, win, assert: a }) => {
  const w = win();
  freshDir(tb);
  // A player from another site, in an iframe.
  const inner = `${video.other}/page/file?src=/v/clip.mp4`;
  const f = await openPage(tb, w, `${video.base}/page/frame?inner=${encodeURIComponent(inner)}&title=Framed`);
  await ready(tb, f);
  const fm = await menu(tb, f);
  a.equal(fm.groups[0].items[0].label, '360p');
  w.closeTab(f);

  const two = await openPage(tb, w, `${video.base}/page/two?title=Two`);
  await tb.waitFor(() => info(tb, two)?.count === 2, 15000);
  const tm = await menu(tb, two);
  a.equal(tm.groups.length, 2);
  a.deepEqual(tm.groups.map((g) => g.name), ['Video 1 · 640×360', 'Video 2 · 640×360']);
  a.deepEqual(tm.groups.map((g) => g.items[0].format).sort(), ['MP4', 'WEBM']);
  w.closeTab(two);

  const spa = await openPage(tb, w, `${video.base}/page/spa?title=First`);
  await ready(tb, spa);
  a.equal((await menu(tb, spa)).groups[0].items[0].format, 'MP4');
  await pageJs(spa, 'swap()');
  await tb.waitFor(async () => (await menu(tb, spa)).groups.some((g) => g.items[0].format === 'WEBM'), 10000);
  w.closeTab(spa);
});

test('video: no button for tiny, background, encrypted, live, blocked-service and local-network videos', async ({ tb, video, win, sleep, assert: a }) => {
  const w = win();
  const none = async (url, why) => {
    const t = await openPage(tb, w, url);
    await pageJs(t, "new Promise((r) => { const v = document.querySelector('video'); if (!v || v.readyState >= 1) r(); else v.addEventListener('loadedmetadata', r); setTimeout(r, 5000); })");
    if (url.includes('/page/mse')) await tb.waitFor(() => pageJs(t, 'window.mseReady === true'), 10000);
    await sleep(800);
    const i = info(tb, t);
    a.ok(!i || i.state !== 'ready', `${why}: ${JSON.stringify(i)}`);
    a.equal(await pageJs(t, "document.querySelector('treebrower-video-download') === null"), true, `${why}: no button`);
    return t;
  };
  w.closeTab(await none(`${video.base}/page/file?src=/v/clip.mp4&w=120`, 'tiny'));
  w.closeTab(await none(`${video.base}/page/file?src=/v/clip.mp4&bg=1`, 'muted looping background'));
  w.closeTab(await none(`${video.base}/page/mse?m=/enc/aes.m3u8`, 'AES-encrypted HLS'));
  w.closeTab(await none(`${video.base}/page/mse?m=/enc/drm.mpd`, 'DASH with DRM'));
  w.closeTab(await none(`${video.base}/page/mse?m=/live/index.m3u8`, 'live stream'));
  // A public site may not make TreeBrower read playlists from the local network.
  w.closeTab(await none(`${video.other}/page/mse?m=${encodeURIComponent(`${video.base}/v/hls-cmaf/master.m3u8`)}`, 'local network'));
  // A service whose terms forbid downloads: the toolbar explains, the menu offers nothing.
  // (youtube.com itself is HSTS-preloaded, so the local test server cannot stand in for it.)
  const yt = await none(`${video.blocked}/page/file?src=/v/clip.mp4`, 'blocked service');
  await tb.waitFor(() => info(tb, yt)?.state === 'blocked', 5000);
  a.deepEqual(info(tb, yt), { state: 'blocked', service: 'Twitch' });
  const m = await menu(tb, yt);
  a.equal(m.state, 'blocked');
  a.equal(m.groups.length, 0);
  w.closeTab(yt);
  // Its player embedded in another site is covered too.
  const emb = await openPage(tb, w, `${video.base}/page/frame?inner=${encodeURIComponent(`${video.blocked}/page/file?src=/v/clip.mp4`)}`);
  await tb.waitFor(() => info(tb, emb)?.state === 'blocked', 10000);
  w.closeTab(emb);
});

// ------------------------------------------------------------------ the button itself

test('video: the button shows on playback and in fullscreen, in a closed shadow root; fake clicks do nothing', async ({ tb, video, win, sleep, assert: a }) => {
  const w = win();
  const t = await openPage(tb, w, `${video.base}/page/file?src=/v/clip.mp4&title=Button`);
  await ready(tb, t);
  // Playback starts: the button appears at the video's top corner for 3 seconds.
  const r = await pageJs(t, "(() => { const b = document.getElementById('v').getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height }; })()");
  await kick(t, '#v');
  await tb.waitFor(() => pageJs(t, "!!document.querySelector('treebrower-video-download')?.matches(':popover-open')"), 5000);
  await pageJs(t, "document.getElementById('v').pause()");
  const b = await pageJs(t, "(() => { const h = document.querySelector('treebrower-video-download'); const r = h.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height, shadow: h.shadowRoot === null }; })()");
  a.equal(b.shadow, true, 'closed shadow root: the page cannot reach the button');
  a.ok(b.y < r.y + 40 && b.x + b.w <= r.x + r.w, 'top corner, away from the player controls at the bottom');

  // A page cannot press it: synthetic clicks on the host never reach the button.
  await pageJs(t, "(() => { const h = document.querySelector('treebrower-video-download'); h.click(); h.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true })); })()");
  await sleep(500);
  a.notEqual(w.overlay.mode, 'video');

  // Fullscreen: the button is drawn above the fullscreen player.
  // Entering fullscreen takes a moment; an exit asked for during it is ignored.
  await pageJs(t, "(() => { window.__fs = false; document.getElementById('v').requestFullscreen().then(() => { window.__fs = true; }, () => {}); return true; })()");
  await tb.waitFor(() => pageJs(t, 'window.__fs === true && !!document.fullscreenElement'), 5000);
  await kick(t, '#v');
  await tb.waitFor(() => pageJs(t, "!!document.querySelector('treebrower-video-download')?.matches(':popover-open')"), 5000);
  // One exit, waited for in the page but never longer than 4 s, so a stuck promise cannot hang the test.
  await pageJs(t, 'Promise.race([document.exitFullscreen().catch(() => {}), new Promise((r) => setTimeout(r, 4000))]).then(() => true)');
  await tb.waitFor(() => pageJs(t, '!document.fullscreenElement'), 5000);
  w.closeTab(t);
});

test('video: the page cannot use the video IPC; tokens work only in their own tab', async ({ tb, video, win, assert: a }) => {
  const w = win();
  const t = await openPage(tb, w, `${video.base}/page/file?src=/v/clip.mp4&title=Tokens`);
  await ready(tb, t);
  a.deepEqual(await pageJs(t, '[typeof require, typeof ipcRenderer, typeof window.tb, typeof window.electron]'), ['undefined', 'undefined', 'undefined', 'undefined']);
  const m = await menu(tb, t);
  const other = await openPage(tb, w, `${video.base}/page/file?src=/v/clip.webm&title=Other`);
  a.equal(tb.ctx.videos.choose(other, m.groups[0].items[0].token), false, 'another tab cannot use the token');
  a.equal(tb.ctx.videos.choose(t, 'v999999'), false, 'unknown token');
  w.closeTab(other);
  // A new page forgets the old videos and their tokens.
  const token = (await menu(tb, t)).groups[0].items[0].token;
  t.navigate(`${video.base}/page/file?src=/v/clip.webm&title=Next`);
  await loaded(tb, t, 'Next');
  a.equal(tb.ctx.videos.choose(t, token), false);
  w.closeTab(t);
});

test('video: settings switch, "Hide on this site", sleeping tabs, and private windows', async ({ tb, video, win, sleep, assert: a }) => {
  const w = win();
  const url = `${video.base}/page/file?src=/v/clip.mp4&title=Settings`;
  const hover = (t) => buttonShown(tb, t, sleep);

  tb.ctx.settings.set('showVideoButton', false);
  let t = await openPage(tb, w, url);
  await ready(tb, t); // the toolbar still offers the video
  a.equal(await hover(t), false, 'no in-page button when the setting is off');
  tb.ctx.settings.set('showVideoButton', true);
  w.closeTab(t);

  // Hide on this site (remembered), then shown again from Settings.
  t = await openPage(tb, w, url);
  await ready(tb, t);
  w.showVideoMenu(t, { element: null, atCursor: false });
  await tb.waitFor(() => w.overlay.mode === 'video', 3000);
  w.hideVideoButtonOnSite();
  a.deepEqual(tb.ctx.videos.hiddenSites(), ['127.0.0.1']);
  t.reload();
  await loaded(tb, t);
  await ready(tb, t);
  a.equal(await hover(t), false, 'hidden on this site');
  // Settings lists the site and shows the button there again.
  const st = w.openInNewTab('treebrower://settings/#downloads', true);
  await loaded(tb, st, 'settings');
  await tb.waitFor(() => st.wc.executeJavaScript("[...document.querySelectorAll('.allowed-list .site')].some((e) => e.textContent === '127.0.0.1')"), 8000);
  await st.wc.executeJavaScript("[...document.querySelectorAll('.allowed-list li')].find((li) => li.textContent.includes('127.0.0.1')).querySelector('button').click()");
  await tb.waitFor(() => tb.ctx.videos.hiddenSites().length === 0, 5000);
  w.closeTab(st);
  // A website cannot reach these settings.
  a.equal(await pageJs(t, 'typeof window.tb'), 'undefined');

  // A sleeping tab forgets its videos; woken, the page finds them again.
  const keep = await openPage(tb, w, `${video.base}/page/two?title=Other`);
  a.ok(await t.sleep(), 'the background tab sleeps');
  a.equal(info(tb, t), null);
  w.setActive(t);
  await loaded(tb, t);
  await ready(tb, t);
  w.closeTab(keep);
  w.closeTab(t);

  // Private window: hiding is forgotten when it closes.
  const pw = tb.openWindow({ isPrivate: true });
  await tb.waitFor(() => pw.uiReadyAt > 0, 10000);
  const pt = await openPage(tb, pw, url);
  await ready(tb, pt);
  pw.showVideoMenu(pt, { element: null, atCursor: false });
  await tb.waitFor(() => pw.overlay.mode === 'video', 3000);
  pw.hideVideoButtonOnSite();
  a.deepEqual(tb.ctx.videos.hiddenSites(), [], 'not saved');
  pt.reload();
  await loaded(tb, pt);
  await ready(tb, pt);
  a.equal(await hover(pt), false, 'hidden for this private session');
  pw.win.close();
  await tb.waitFor(() => pw.isClosed, 5000);
  t = await openPage(tb, w, url);
  await ready(tb, t);
  a.equal(await hover(t), true, 'the normal window still shows it');
  w.closeTab(t);
});

// A real click and the keyboard. Test windows cannot take the focus, so page input needs the
// window in front: like the typing tests, this runs on CI or locally on request.
const focusOk = process.env.CI === 'true' || process.env.TB_FOCUS_TESTS === '1';
const focusTest = focusOk ? test : (name) => test(`${name} # SKIP set TB_FOCUS_TESTS=1 (takes the keyboard focus)`, async () => {});

focusTest('video: a real click and the keyboard open the menu; the menu starts the download; the player never sees the click', async ({ tb, video, win, sleep, assert: a }) => {
  const w = win();
  freshDir(tb);
  w.win.show();
  if (process.platform === 'darwin') app.focus({ steal: true });
  w.win.focus();
  await sleep(200);
  const t = await openPage(tb, w, `${video.base}/page/file?src=/v/clip.mp4&title=Clicked`);
  await ready(tb, t);
  t.wc.focus();
  // Hover: moving the pointer over the video shows the button.
  const v = await pageJs(t, "(() => { const r = document.getElementById('v').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()");
  t.wc.sendInputEvent({ type: 'mouseMove', x: v.x - 20, y: v.y });
  t.wc.sendInputEvent({ type: 'mouseMove', x: v.x, y: v.y });
  await tb.waitFor(() => pageJs(t, "!!document.querySelector('treebrower-video-download')?.matches(':popover-open')"), 5000);
  const showButton = async () => {
    await kick(t, '#v');
    await tb.waitFor(() => pageJs(t, "!!document.querySelector('treebrower-video-download')?.matches(':popover-open')"), 5000);
    await pageJs(t, "document.getElementById('v').pause()");
    await sleep(400);
  };
  await showButton();
  const b = await pageJs(t, "(() => { const r = document.querySelector('treebrower-video-download').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()");
  t.wc.sendInputEvent({ type: 'mouseMove', x: b.x, y: b.y });
  t.wc.sendInputEvent({ type: 'mouseDown', x: b.x, y: b.y, button: 'left', clickCount: 1 });
  t.wc.sendInputEvent({ type: 'mouseUp', x: b.x, y: b.y, button: 'left', clickCount: 1 });
  await tb.waitFor(() => w.overlay.mode === 'video', 5000);
  a.equal(await pageJs(t, "document.getElementById('v').paused"), true, 'the click did not reach the player');
  const owc = w.overlay.webContents;
  await tb.waitFor(() => owc.executeJavaScript("document.querySelectorAll('.video-item').length").then((n) => n === 1), 8000);
  a.equal(await owc.executeJavaScript("document.querySelector('.video-item .q').textContent"), '360p');
  a.ok((await owc.executeJavaScript("document.querySelector('.video-item').getAttribute('aria-label')")).includes('360p, MP4'));
  // Keyboard: the first choice has the focus; Enter starts the download.
  await tb.waitFor(() => owc.executeJavaScript("document.activeElement?.classList.contains('video-item')"), 3000);
  const known = new Set(tb.ctx.downloads.list(false).map((r) => r.id));
  owc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
  owc.sendInputEvent({ type: 'char', keyCode: '\r' });
  owc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
  const id = await newRow(tb, known);
  await tb.waitFor(() => w.overlay.mode !== 'video' /* closed after Enter */, 3000);
  const row = await finished(tb, id);
  a.equal(row.filename, 'Clicked.mp4');
  a.equal(sha(row.path), sha(fixture(video, 'clip.mp4')));

  // From the keyboard: Tab from the video reaches the button; Enter opens the menu.
  t.wc.focus();
  await pageJs(t, "document.getElementById('v').focus()");
  let reached = false;
  for (let i = 0; i < 20 && !reached; i++) {
    reached = await pageJs(t, "document.activeElement?.tagName === 'TREEBROWER-VIDEO-DOWNLOAD'");
    if (reached) break;
    t.wc.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' });
    t.wc.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' });
    await sleep(80);
  }
  a.ok(reached, 'the button is reachable with Tab');
  t.wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
  t.wc.sendInputEvent({ type: 'char', keyCode: '\r' });
  t.wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
  await tb.waitFor(() => w.overlay.mode === 'video', 5000);
  // Escape closes it and gives the keys back to the page.
  await tb.waitFor(() => owc.executeJavaScript("document.querySelectorAll('.video-item').length").then((n) => n === 1), 8000);
  // The menu takes the focus one frame after it is drawn; keys before that go nowhere.
  await tb.waitFor(() => owc.executeJavaScript("document.activeElement?.classList.contains('video-item')"), 3000);
  owc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  owc.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  await tb.waitFor(() => w.overlay.mode !== 'video' /* closed after Escape */, 3000);
  w.closeTab(t);
  w.win.hide();
});

// Ad and tracker blocker. Uses the real bundled filter engines; the test sites and the real
// ad network hostnames resolve to the local server in adserver.cjs.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { loaded, openLoaded } = require('./helpers.cjs');

const SITE = 'news.adtest.example';
const AD_PARTS = ['googlesyndication.com', 'doubleclick.net'];
const TRACKER_PARTS = ['scorecardresearch.com', 'yandex.ru'];

/** Requests the server saw for one tagged page load. */
function hitsFor(ad, tag) {
  return ad.hits.filter((h) => h.includes(`t=${tag}`));
}
const any = (hits, parts) => hits.filter((h) => parts.some((p) => h.includes(p)));

async function openAds(tb, w, host, tag, activate = true) {
  const t = await openLoaded(tb, w, `http://${host}/ads?t=${tag}`, activate);
  // Blocked requests are counted as they happen; give the last ones a moment.
  await new Promise((r) => setTimeout(r, 300));
  return t;
}

async function engineReady(tb) {
  await tb.waitFor(() => tb.ctx.adblock.state === 'ready', 10000);
}

/**
 * A person's click on a button. The input event goes through the browser exactly as a real
 * click does (that is what the popup rule looks at); test windows cannot take focus, so
 * the page receives the click from script, as a user-activated click.
 */
async function click(wc, id) {
  const r = await wc.executeJavaScript(`(() => { const b = document.getElementById('${id}').getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; })()`);
  wc.sendInputEvent({ type: 'mouseDown', x: r.x, y: r.y, button: 'left', clickCount: 1 });
  wc.sendInputEvent({ type: 'mouseUp', x: r.x, y: r.y, button: 'left', clickCount: 1 });
  await new Promise((res) => setTimeout(res, 50));
  await wc.executeJavaScript(`document.getElementById('${id}').click()`, true);
  await new Promise((res) => setTimeout(res, 100));
}

/** Removes a child's profile; on Windows a just-exited app may still hold a file briefly. */
function cleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* left in the temp folder */
  }
}

/** Launches a separate app instance in bench mode and returns its ad blocker report. */
function launchChild(profile, env) {
  const out = path.join(profile, `adblock-${Date.now()}.json`);
  const child = spawn(process.execPath, [path.join(__dirname, '..', '..')], {
    env: {
      ...process.env, TB_USER_DATA: profile, TB_HIDDEN: '1', TB_TEST_HOOKS: '', TB_NO_RESTORE: '1',
      TB_BENCH_OUT: out, TB_BENCH_SCENARIO: 'adblock', TB_BENCH_SETTLE_MS: '700', TB_BENCH_URL: '', ...env,
    },
    stdio: 'ignore',
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('child timed out')); }, 60000);
    child.once('exit', () => {
      clearTimeout(timer);
      try {
        const r = JSON.parse(fs.readFileSync(out, 'utf8'));
        if (r.error) reject(new Error(r.error));
        else resolve(r.adblock);
      } catch (e) {
        reject(e);
      }
    });
  });
}

test('ad blocker: ads and trackers are blocked, the page and its own files load', async ({ tb, win, ad, assert }) => {
  await engineReady(tb);
  const w = win();
  // Attached to website sessions only, never to the browser UI session.
  assert.equal(tb.ctx.uiSession.getPreloadScripts().length, 0);
  assert.ok(tb.ctx.webSession.getPreloadScripts().some((p) => p.id === 'treebrower-adblock'));
  assert.equal(tb.ctx.adblock.currentMode, 'ads-trackers', 'default mode');

  const t = await openAds(tb, w, SITE, 'b1');
  const hits = hitsFor(ad, 'b1');
  assert.ok(hits.some((h) => h.startsWith(`${SITE}/ads`)), 'the page itself loads');
  assert.ok(hits.some((h) => h.startsWith(`${SITE}/app.js`)), 'its own script loads');
  assert.ok(hits.some((h) => h.startsWith(`${SITE}/logo.gif`)), 'its own image loads');
  assert.deepEqual(any(hits, AD_PARTS), [], 'ad script, frame and image never reach the network');
  assert.deepEqual(any(hits, TRACKER_PARTS), [], 'trackers never reach the network');
  assert.equal(t.adBlocked, 5);
  assert.equal(await t.wc.executeJavaScript('window.appLoaded === true && !window.adScriptLoaded'), true);

  // Cosmetic filtering hides the empty ad space; the article stays.
  let hidden = false;
  for (let i = 0; i < 30 && !hidden; i++) {
    hidden = await t.wc.executeJavaScript("getComputedStyle(document.getElementById('ad-box')).display === 'none'");
    if (!hidden) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(hidden, 'ad space hidden');
  assert.equal(await t.wc.executeJavaScript("getComputedStyle(document.getElementById('content')).display"), 'block');
  // Nothing is exposed to the page by the ad blocker preload.
  assert.equal(await t.wc.executeJavaScript("typeof require + typeof process + typeof ipcRenderer + typeof window.tb"), 'undefinedundefinedundefinedundefined');

  const shield = w.uiState().nav.shield;
  assert.deepEqual(shield, { state: 'on', blocked: 5, site: 'adtest.example' });

  // A new page starts the count again.
  t.navigate(`http://${SITE}/page`);
  await loaded(tb, t, '/page');
  assert.equal(t.adBlocked, 0);
  w.closeTab(t);
});

test('ad blocker: "Ads only" mode lets trackers through, "Ads and trackers" blocks them', async ({ tb, win, ad, assert }) => {
  const w = win();
  tb.ctx.settings.set('adblockMode', 'ads');
  await tb.waitFor(() => tb.ctx.adblock.currentMode === 'ads' && tb.ctx.adblock.state === 'ready', 10000);
  const t = await openAds(tb, w, SITE, 'm1');
  const hits = hitsFor(ad, 'm1');
  assert.deepEqual(any(hits, AD_PARTS), [], 'ads still blocked');
  assert.equal(any(hits, TRACKER_PARTS).length, 2, 'tracker script and pixel load');
  assert.equal(t.adBlocked, 3);
  w.closeTab(t);

  tb.ctx.settings.set('adblockMode', 'ads-trackers');
  await tb.waitFor(() => tb.ctx.adblock.currentMode === 'ads-trackers' && tb.ctx.adblock.state === 'ready', 10000);
  const t2 = await openAds(tb, w, SITE, 'm2');
  assert.deepEqual(any(hitsFor(ad, 'm2'), [...AD_PARTS, ...TRACKER_PARTS]), []);
  assert.equal(t2.adBlocked, 5);
  w.closeTab(t2);
});

test('ad blocker: per-site switch uses the main domain, covers subdomains and reloads', async ({ tb, win, ad, assert }) => {
  const w = win();
  const a = await openAds(tb, w, 'a.adtest.co.uk', 's1');
  assert.equal(a.adBlocked, 5);
  assert.equal(w.uiState().nav.shield.site, 'adtest.co.uk', 'public suffix list: co.uk is a suffix');

  const before = ad.hits.length;
  w.setShieldForSite(false);
  await tb.waitFor(() => ad.hits.length > before && !a.loading, 10000);
  await new Promise((r) => setTimeout(r, 300));
  const after = ad.hits.slice(before).filter((h) => h.includes('t=s1'));
  assert.ok(after.some((h) => h.startsWith(`${SITE}/`) === false && h.includes('ads')), 'the page reloaded');
  assert.equal(any(after, AD_PARTS).length, 3, 'ads load on the allowed site');
  assert.equal(a.adBlocked, 0);
  assert.equal(w.uiState().nav.shield.state, 'off-site');
  assert.deepEqual(tb.ctx.adblock.allowedSites(), ['adtest.co.uk']);
  tb.ctx.db.flush();
  assert.deepEqual(tb.ctx.stores.site.adblockAllowed(), ['adtest.co.uk'], 'saved');

  // Another subdomain of the same site is allowed too; other sites are not.
  const b = await openAds(tb, w, 'b.adtest.co.uk', 's2');
  assert.equal(any(hitsFor(ad, 's2'), AD_PARTS).length, 3);
  assert.equal(b.adBlocked, 0);
  const n = await openAds(tb, w, SITE, 's3');
  assert.deepEqual(any(hitsFor(ad, 's3'), AD_PARTS), []);
  assert.equal(n.adBlocked, 5);
  w.closeTab(n);

  // Turning it back on (from the b subdomain) blocks again after the reload.
  w.setActive(b);
  const mark = ad.hits.length;
  w.setShieldForSite(true);
  await tb.waitFor(() => ad.hits.length > mark && !b.loading, 10000);
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(any(ad.hits.slice(mark), AD_PARTS), []);
  assert.deepEqual(tb.ctx.adblock.allowedSites(), []);
  w.closeTab(a);
  w.closeTab(b);
});

test('ad blocker: the global switch turns all blocking off and on', async ({ tb, win, ad, assert }) => {
  const w = win();
  tb.ctx.settings.set('adblockEnabled', false);
  const t = await openAds(tb, w, SITE, 'g1');
  assert.equal(any(hitsFor(ad, 'g1'), AD_PARTS).length, 3);
  assert.equal(w.uiState().nav.shield.state, 'off');
  tb.ctx.settings.set('adblockEnabled', true);
  t.reload();
  await new Promise((r) => setTimeout(r, 100));
  await loaded(tb, t, 'g1');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(t.adBlocked, 5);
  assert.equal(w.uiState().nav.shield.state, 'on');
  w.closeTab(t);
});

test('ad blocker: private windows block too; sites allowed there are forgotten on close', async ({ tb, ad, sleep, assert }) => {
  const b = tb.ctx.adblock;
  b.setSiteAllowed('adtest.co.uk', true, false); // a normal, saved choice
  const p = tb.openWindow({ isPrivate: true });
  await tb.waitFor(() => p.uiReadyAt > 0, 10000);
  assert.ok(p.webSession.getPreloadScripts().some((s) => s.id === 'treebrower-adblock'));
  const t = await openAds(tb, p, SITE, 'p1');
  assert.deepEqual(any(hitsFor(ad, 'p1'), AD_PARTS), [], 'blocked in a private window');
  assert.equal(t.adBlocked, 5);

  const saved = await openAds(tb, p, 'a.adtest.co.uk', 'p2');
  assert.equal(any(hitsFor(ad, 'p2'), AD_PARTS).length, 3, 'saved allowed sites apply in private windows');
  assert.equal(saved.adBlocked, 0);

  // Allowed inside the private window: only there, and not saved.
  p.setActive(t);
  p.setShieldForSite(false);
  await sleep(300);
  await loaded(tb, t, 'p1');
  assert.equal(b.isAllowed('adtest.example', true), true);
  assert.equal(b.isAllowed('adtest.example', false), false, 'normal windows unaffected');
  tb.ctx.db.flush();
  assert.deepEqual(tb.ctx.stores.site.adblockAllowed(), ['adtest.co.uk'], 'nothing saved from the private window');

  p.close();
  await sleep(800);
  assert.equal(b.isAllowed('adtest.example', true), false, 'forgotten when the private window closed');
  const p2 = tb.openWindow({ isPrivate: true });
  await tb.waitFor(() => p2.uiReadyAt > 0, 10000);
  const t2 = await openAds(tb, p2, SITE, 'p3');
  assert.deepEqual(any(hitsFor(ad, 'p3'), AD_PARTS), []);
  assert.equal(t2.adBlocked, 5);
  p2.close();
  b.setSiteAllowed('adtest.co.uk', false, false);
  await sleep(300);
});

test('ad blocker: a sleeping tab is still protected when it wakes', async ({ tb, win, ad, assert }) => {
  const w = win();
  const t = await openAds(tb, w, SITE, 'z1', false);
  assert.equal(t.adBlocked, 5);
  assert.equal(await t.sleep(), true);
  assert.equal(t.asleep, true);
  assert.equal(t.adBlocked, 0, 'counter released with the page');
  const mark = ad.hits.length;
  w.setActive(t);
  await tb.waitFor(() => ad.hits.length > mark, 10000);
  await loaded(tb, t, 'z1');
  await new Promise((r) => setTimeout(r, 300));
  const woke = ad.hits.slice(mark).filter((h) => h.includes('t=z1'));
  assert.ok(woke.some((h) => h.startsWith(`${SITE}/ads`)), 'reloaded on wake');
  assert.deepEqual(any(woke, [...AD_PARTS, ...TRACKER_PARTS]), []);
  assert.equal(t.adBlocked, 5);
  w.closeTab(t);
});

test('ad blocker: popups without a click and ad popups are blocked; clicked login and payment popups open', async ({ tb, win, sleep, assert }) => {
  const w = win();
  const count = () => w.tabs.length;
  const findTab = (part) => w.tabs.find((x) => x.url.includes(part));

  const auto = await openLoaded(tb, w, `http://${SITE}/popups?auto`);
  // The page opens a popup from a timer; it is counted on the shield when blocked.
  await tb.waitFor(() => auto.adBlocked >= 1, 10000);
  await sleep(300);
  assert.equal(findTab('login.paysite.test/auto'), undefined, 'popup opened by a timer, without a click, is blocked');
  // A script "clicking" the button without any input from the person is blocked too.
  await auto.wc.executeJavaScript("document.getElementById('login').click()", true);
  await sleep(500);
  assert.equal(findTab('login.paysite.test/login'), undefined, 'scripted click without real input is blocked');
  w.closeTab(auto);

  const t = await openLoaded(tb, w, `http://${SITE}/popups`);
  const base = count();
  t.wc.focus();

  await click(t.wc, 'login'); //: window.open after a click
  await tb.waitFor(() => !!findTab('login.paysite.test/login'), 5000);
  w.closeTab(findTab('login.paysite.test/login'));
  w.setActive(t);

  await click(t.wc, 'adpop'); // an ad network popup, even after a click
  await sleep(800);
  assert.equal(findTab('doubleclick.net'), undefined);
  assert.equal(count(), base);

  await click(t.wc, 'blank'); // blank popup sent to an ad network afterwards
  await sleep(1500);
  assert.equal(findTab('doubleclick.net'), undefined, 'closed when it navigated to the ad');
  assert.equal(count(), base);

  await click(t.wc, 'pay'); // blank popup sent to a payment page afterwards
  await tb.waitFor(() => !!findTab('checkout.paysite.test/pay'), 5000);
  w.closeTab(findTab('checkout.paysite.test/pay'));
  w.closeTab(t);
});

test('ad blocker: shield panel shows the count and its switch works', async ({ tb, win, ad, assert }) => {
  const w = win();
  const t = await openAds(tb, w, SITE, 'u1');
  // Hidden test windows get no animation frames, so place the anchor the UI would send.
  const r = { x: 600, y: 40, width: 40, height: 30 };
  w.setAnchors({ omnibox: { x: 100, y: 40, width: 400, height: 30 }, site: r, star: r, shield: r });
  w.toggleShieldPanel();
  assert.equal(w.overlay.mode, 'shield');
  const o = w.overlay.webContents;
  await tb.waitFor(() => !!o && !o.isLoading(), 10000);
  const read = () => o.executeJavaScript(`(() => {
    const sw = document.querySelector('[role=switch]');
    return sw ? { checked: sw.checked, label: sw.parentElement.textContent, status: document.querySelector('.status').textContent } : null;
  })()`);
  let ui = null;
  for (let i = 0; i < 30 && !ui; i++) {
    ui = await read();
    if (!ui) await new Promise((res) => setTimeout(res, 100));
  }
  assert.ok(ui, 'panel rendered');
  assert.equal(ui.checked, true);
  assert.match(ui.label, /adtest\.example/);
  assert.match(ui.status, /5 ads and trackers blocked/);

  // Turning the switch off sends shield:set through the overlay's checked IPC.
  const mark = ad.hits.length;
  await o.executeJavaScript("document.querySelector('[role=switch]').click()");
  await tb.waitFor(() => tb.ctx.adblock.isAllowed('adtest.example', false), 5000);
  await tb.waitFor(() => ad.hits.length > mark && !t.loading, 10000);
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(any(ad.hits.slice(mark), AD_PARTS).length, 3);
  tb.ctx.adblock.setSiteAllowed('adtest.example', false, false);
  w.overlay.hide('shield');
  w.closeTab(t);
});

test('ad blocker: offline first launch blocks with the bundled engine', async ({ ad, assert }) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-adblock-offline-'));
  // The list server is unreachable, and an update is attempted right away.
  const r = await launchChild(profile, {
    TB_BENCH_URL: `http://${SITE}/ads?t=o1`, TB_ADBLOCK_LIST_BASE: 'http://127.0.0.1:9/lists', TB_ADBLOCK_UPDATE_DELAY_MS: '200',
  });
  assert.equal(r.state, 'ready');
  assert.equal(r.source, 'bundled');
  assert.equal(r.blocked, 5);
  assert.equal(r.update, 'failed', 'the update failed and was not used');
  assert.deepEqual(any(hitsFor(ad, 'o1'), AD_PARTS), []);
  const dir = path.join(profile, 'adblock');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  assert.equal(files.some((f) => f.endsWith('.bin') || f.includes('.tmp')), false, `no engine saved: ${files}`);
  cleanup(profile);
});

test('ad blocker: a damaged or other-version saved engine falls back to the bundled one', async ({ ad, assert }) => {
  const bundled = fs.readFileSync(path.join(__dirname, '..', '..', 'resources', 'filters', 'ads-trackers.bin'));
  const otherVersion = Buffer.from(bundled);
  otherVersion[0] = (otherVersion[0] + 1) & 0xff;
  for (const [name, bytes] of [['damaged', Buffer.from('this is not an engine')], ['other-version', otherVersion]]) {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), `tb-adblock-${name}-`));
    fs.mkdirSync(path.join(profile, 'adblock'));
    const file = path.join(profile, 'adblock', 'engine-ads-trackers.bin');
    fs.writeFileSync(file, bytes);
    const tag = `c-${name}`;
    const r = await launchChild(profile, { TB_BENCH_URL: `http://${SITE}/ads?t=${tag}` });
    assert.equal(r.state, 'ready', name);
    assert.equal(r.source, 'bundled', name);
    assert.ok(r.cacheProblem, `${name}: the problem is reported`);
    assert.equal(r.blocked, 5, name);
    assert.deepEqual(any(hitsFor(ad, tag), AD_PARTS), [], name);
    assert.equal(fs.existsSync(file), false, `${name}: the bad file is removed`);
    cleanup(profile);
  }
});

test('ad blocker: the first page at startup waits for the engine instead of loading unprotected', async ({ ad, assert }) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-adblock-startup-'));
  const url = `http://${SITE}/ads?t=h1`;
  const tab = { url, title: 'Ads', pinned: false, muted: false, entries: [{ url, title: 'Ads' }], index: 0, scrollX: 0, scrollY: 0, lastActive: 1 };
  fs.writeFileSync(path.join(profile, 'session.json'), JSON.stringify({ version: 1, savedAt: Date.now(), windows: [{ activeIndex: 0, tabs: [tab] }] }));
  const r = await launchChild(profile, { TB_NO_RESTORE: '' });
  assert.equal(r.url, url, 'restored and loaded at startup');
  assert.equal(r.blocked, 5);
  const hits = hitsFor(ad, 'h1');
  assert.ok(hits.some((h) => h.startsWith(`${SITE}/app.js`)));
  assert.deepEqual(any(hits, [...AD_PARTS, ...TRACKER_PARTS]), [], 'not even the first requests got through');
  cleanup(profile);
});

test('ad blocker: failed and invalid updates keep the working engine; a good one is checked, saved atomically and used', async ({ tb, win, ad, assert }) => {
  const b = tb.ctx.adblock;
  const u = tb.ctx.filterUpdater;
  const dir = path.dirname(b.cachePath());
  const cache = b.cachePath();
  assert.equal(b.source, 'bundled');

  for (const mode of ['500', 'garbage']) {
    ad.state.lists = mode;
    assert.equal(await u.check(true), false, mode);
    assert.equal(u.status, 'failed', mode);
    assert.equal(b.source, 'bundled', `${mode}: still the working engine`);
    assert.equal(b.state, 'ready');
    assert.equal(fs.existsSync(cache), false, `${mode}: nothing saved`);
  }
  // A daily check does nothing right after an attempt.
  assert.equal(await u.check(false), false);

  ad.state.lists = 'ok';
  ad.state.listHeaders.length = 0;
  assert.equal(await u.check(true), true);
  assert.equal(u.status, 'updated');
  assert.equal(b.source, 'cache');
  assert.ok(fs.existsSync(cache), 'saved');
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('.tmp')), [], 'no temporary files left');
  // No user data in update requests: no cookies, referrer or browser user agent.
  assert.ok(ad.state.listHeaders.length > 0);
  for (const h of ad.state.listHeaders) {
    assert.equal(h.cookie, undefined);
    assert.equal(h.referer, undefined);
    assert.equal(h['user-agent'], 'TreeBrower');
  }

  // The new lists are in use: the marker only they block is blocked now.
  const w = win();
  const t = await openAds(tb, w, SITE, 'n1');
  const hits = hitsFor(ad, 'n1');
  assert.equal(hits.some((h) => h.includes('updated-marker')), false);
  assert.deepEqual(any(hits, AD_PARTS), []);
  w.closeTab(t);

  // A $csp filter adds a policy; the site's own policy still applies in full.
  const c = await openLoaded(tb, w, 'http://csp.adtest.example/csp');
  await new Promise((r) => setTimeout(r, 300));
  const r = await c.wc.executeJavaScript('({ inline: window.inlineRan === true, img: window.imgLoaded === true, foreign: window.adScriptLoaded === true })');
  assert.deepEqual(r, { inline: true, img: false, foreign: false }, 'filter policy blocks the image; site policy blocks the foreign script');
  w.closeTab(c);

  // The next launch loads the saved engine without parsing lists.
  await b.load();
  assert.equal(b.source, 'cache');

  // Back to the bundled engine for any later tests.
  fs.rmSync(cache, { force: true });
  fs.rmSync(path.join(dir, 'update.json'), { force: true });
  await b.load();
  assert.equal(b.source, 'bundled');
});

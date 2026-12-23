const { loaded, openLoaded } = require('./helpers.cjs');

const gc = async (sleep) => {
  if (global.gc) global.gc();
  await sleep(300);
  if (global.gc) global.gc();
};

test('sleep: idle background tabs sleep; active, pinned, typed-in and downloading tabs do not', async ({ tb, base, win, sleep, assert }) => {
  const w = win();
  const idle = await openLoaded(tb, w, `${base}/long?idle`, true);
  await idle.wc.executeJavaScript('window.scrollTo(0, 1500); window.scrollY');
  const history2 = idle.url;
  idle.navigate(`${base}/long?idle2`);
  await loaded(tb, idle, 'idle2');
  await idle.wc.executeJavaScript('window.scrollTo(0, 1200); 1');
  const pinned = await openLoaded(tb, w, `${base}/page?pinned`, true);
  w.togglePin(pinned);
  const form = await openLoaded(tb, w, `${base}/form`, true);
  await form.wc.executeJavaScript("document.getElementById('name').value = 'typed text'; 1");
  const busy = await openLoaded(tb, w, `${base}/page?busy`, true);
  busy.downloads = 1; // as the download manager does while a file downloads
  const active = await openLoaded(tb, w, `${base}/page?active`, true);
  for (const t of [idle, pinned, form, busy, active]) t.lastActive = Date.now() - 11 * 60_000;
  tb.ctx.settings.set('sleepMinutes', 10);
  tb.ctx.sleep.setSleepMinutes(10);
  const slept = await tb.ctx.sleep.check(Date.now());
  assert.equal(idle.asleep, true, 'idle tab sleeps');
  assert.equal(idle.view, null, 'its webContents is destroyed');
  assert.equal(pinned.asleep, false, 'pinned');
  assert.equal(form.asleep, false, 'unsaved input');
  assert.equal(busy.asleep, false, 'downloading');
  assert.equal(active.asleep, false, 'active');
  assert.ok(slept >= 1);
  assert.equal(w.uiState().tabs.find((t) => t.id === idle.id).asleep, true);

  // Wake: same page, same scroll position, same back history.
  w.setActive(idle);
  await loaded(tb, idle, 'idle2');
  await sleep(700);
  const y = await idle.wc.executeJavaScript('window.scrollY');
  assert.ok(y > 1000, `scroll restored (got ${y})`);
  assert.equal(idle.canGoBack(), true);
  idle.goBack();
  await loaded(tb, idle, 'idle');
  assert.equal(idle.url, history2);
  busy.downloads = 0;
  for (const t of [idle, pinned, form, busy, active]) { if (t.pinned) w.togglePin(t); w.closeTab(t); }
});

test('sleep: audible and camera tabs never sleep; sleep time 0 disables it', async ({ tb, base, win, assert }) => {
  const w = win();
  const a = await openLoaded(tb, w, `${base}/page?aud`, false);
  const c = await openLoaded(tb, w, `${base}/page?cam`, false);
  a.audible = true;
  c.capturing = true;
  for (const t of [a, c]) t.lastActive = 0;
  await tb.ctx.sleep.check(Date.now());
  assert.equal(a.asleep, false);
  assert.equal(c.asleep, false);
  a.audible = false;
  c.capturing = false;
  tb.ctx.sleep.setSleepMinutes(0);
  await tb.ctx.sleep.check(Date.now());
  assert.equal(a.asleep, false);
  tb.ctx.sleep.setSleepMinutes(10);
  w.closeTab(a);
  w.closeTab(c);
});

test('sleep: low memory puts least recently used tabs to sleep first', async ({ tb, base, win, assert }) => {
  const w = win();
  const SleepManager = tb.ctx.sleep.constructor;
  const tabs = [];
  for (let i = 0; i < 4; i++) tabs.push(await openLoaded(tb, w, `${base}/page?lm${i}`, false));
  const now = Date.now();
  tabs.forEach((t, i) => { t.lastActive = now - (i + 1) * 60_000; }); // lm3 is the oldest
  const low = new SleepManager(() => tb.allTabs(), 0, () => ({ totalKB: 8 * 1048576, availableKB: 100 * 1024 }));
  await low.check(now);
  assert.deepEqual(tabs.map((t) => t.asleep), [false, true, true, true]);
  for (const t of tabs) w.closeTab(t);
});

test('leak: opening and closing 50 tabs returns memory close to the start', async ({ tb, base, win, sleep, assert }) => {
  const w = win();
  await gc(sleep);
  await sleep(2000);
  const before = tb.snapshot();
  const wcBefore = before.webContentsCount;
  for (let i = 0; i < 50; i++) {
    const t = await openLoaded(tb, w, `${base}/long?leak${i}`, true);
    w.closeTab(t);
  }
  await sleep(4000);
  await gc(sleep);
  const after = tb.snapshot();
  console.log(`  # leak test: total working set ${before.totalWorkingSetMB} -> ${after.totalWorkingSetMB} MB, main heap ${before.mainHeapMB} -> ${after.mainHeapMB} MB, webContents ${wcBefore} -> ${after.webContentsCount}, processes ${before.processes.length} -> ${after.processes.length}`);
  assert.equal(after.webContentsCount, wcBefore, 'all webContents destroyed');
  assert.equal(tb.tabsByWebContents.size, w.tabs.length - w.tabs.filter((t) => !t.view).length);
  assert.ok(after.processes.length <= before.processes.length, 'no renderer processes left behind');
  assert.ok(after.totalWorkingSetMB - before.totalWorkingSetMB < 60, 'total memory within 60 MB of start');
  assert.ok(after.mainHeapMB - before.mainHeapMB < 10, 'main JS heap within 10 MB of start');
});

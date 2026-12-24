// Memory on tabs: frames and their processes, shared processes, sleeping tabs, the UI
// label and tooltip, and the shared timer that stops when nothing can be seen.
const { openLoaded } = require('./helpers.cjs');

function capture(tb) {
  const host = tb.ctx.tabMemory.host;
  const orig = host.send;
  const sent = [];
  host.send = (w, u) => { sent.push({ w, u }); return orig(w, u); };
  return { sent, restore: () => { host.send = orig; } };
}

test('tab memory: a tab counts its subframe processes; a shared process is shown on both tabs', async ({ tb, base, win, sleep, assert }) => {
  const w = win();
  const t = await openLoaded(tb, w, `${base}/page?mem1`);
  // A cross-site frame (localhost is another site than 127.0.0.1) runs in its own process.
  const other = base.replace('127.0.0.1', 'localhost');
  await t.wc.executeJavaScript(`new Promise((r) => { const f = document.createElement('iframe'); f.src = '${other}/page?frame'; f.onload = () => r(); document.body.append(f); })`);
  const pids = new Set(t.wc.mainFrame.framesInSubtree.map((f) => f.osProcessId));
  assert.ok(pids.size >= 2, `frames run in ${pids.size} processes`);
  // A popup opened by the page shares its process (after a click, as the popup rule wants).
  t.wc.sendInputEvent({ type: 'mouseDown', x: 5, y: 5, button: 'left', clickCount: 1 });
  t.wc.sendInputEvent({ type: 'mouseUp', x: 5, y: 5, button: 'left', clickCount: 1 });
  await sleep(50);
  await t.wc.executeJavaScript(`window.__p = window.open('/page?mem-popup'); 1`, true);
  await tb.waitFor(() => w.tabs.some((x) => x.url.includes('mem-popup') && x.wc && !x.loading), 10000);
  const popup = w.tabs.find((x) => x.url.includes('mem-popup'));
  const cap = capture(tb);
  tb.ctx.tabMemory.windowClosed(w); // forget what was sent: everything goes out again
  tb.ctx.tabMemory.tick();
  cap.restore();
  const update = cap.sent.find((s) => s.w === w).u;
  const mine = update.tabs.find((m) => m.id === t.id);
  const pop = update.tabs.find((m) => m.id === popup.id);
  assert.ok(mine.kb > 0 && pop.kb > 0);
  // A same-site popup with an opener runs in its opener's process.
  assert.equal(popup.wc.getOSProcessId(), t.wc.getOSProcessId());
  assert.ok(mine.shared >= 1 && pop.shared >= 1, 'both say they share');
  assert.ok(mine.kb > pop.kb, 'the opener also counts its cross-site frame');
  // The total counts each process once: no more than all processes together.
  const all = require('electron').app.getAppMetrics().reduce((s, m) => s + m.memory.workingSetSize, 0);
  assert.ok(tb.ctx.tabMemory.measureTotal() <= all * 1.05 + 1024);
  w.closeTab(popup);
  w.closeTab(t);
});

test('tab memory: the label and tooltip on the tab; sleeping tabs show no number', async ({ tb, base, win, sleep, assert }) => {
  const w = win();
  const t = await openLoaded(tb, w, `${base}/page?mem2`);
  const bg = await openLoaded(tb, w, `${base}/page?mem3`, false);
  tb.ctx.tabMemory.windowClosed(w);
  tb.ctx.tabMemory.tick();
  const read = (id) => w.ui.webContents.executeJavaScript(`(() => { const el = document.querySelector('.tab[data-id="${id}"]'); return el && { mem: el.querySelector('.mem').textContent, hidden: el.querySelector('.mem').hidden, tip: el.title, aria: el.querySelector('.mem').getAttribute('aria-hidden') }; })()`);
  await tb.waitFor(async () => (await read(t.id))?.mem !== '', 5000).catch(() => {});
  let r = await read(t.id);
  assert.match(r.mem, /^\d+ MB$|^\d+\.\d GB$/);
  assert.equal(r.aria, 'true');
  assert.match(r.tip, /\nMemory: \d+ MB/);
  // The label never widens the tab.
  const widths = await w.ui.webContents.executeJavaScript(`[...document.querySelectorAll('.tab')].map((e) => e.getBoundingClientRect().width)`);
  assert.ok(widths.every((x) => x <= 221), `tab widths ${widths}`);
  // Sleeping: no number, and the tooltip says why.
  assert.equal(await bg.sleep(), true);
  tb.ctx.tabMemory.tick();
  await sleep(300);
  r = await read(bg.id);
  assert.equal(r.mem, '');
  assert.equal(r.tip.split('\n')[1], 'Sleeping to save memory');
  // Measuring never wakes a sleeping tab.
  assert.equal(bg.asleep, true);
  // Turned off: labels go, tooltips lose the number.
  tb.ctx.settings.set('showTabMemory', false);
  await sleep(300);
  r = await read(t.id);
  assert.equal(r.mem, '');
  assert.doesNotMatch(r.tip, /Memory:/);
  tb.ctx.settings.set('showTabMemory', true);
  w.closeTab(bg);
  w.closeTab(t);
});

test('tab memory: one timer, stopped when the setting is off or no window is visible', async ({ tb, win, sleep, assert }) => {
  const w = win();
  const m = tb.ctx.tabMemory;
  const wasVisible = w.win.isVisible();
  if (!wasVisible) w.win.showInactive();
  await tb.waitFor(() => w.win.isVisible(), 5000);
  m.refresh();
  assert.equal(m.running, true);
  tb.ctx.settings.set('showTabMemory', false);
  assert.equal(m.running, false);
  tb.ctx.settings.set('showTabMemory', true);
  assert.equal(m.running, true);
  w.win.minimize();
  await tb.waitFor(() => w.win.isMinimized(), 5000).catch(() => {});
  if (w.win.isMinimized()) {
    m.refresh();
    assert.equal(m.running, false, 'minimized: stopped');
    w.win.restore();
    await tb.waitFor(() => !w.win.isMinimized(), 5000);
    m.refresh();
    assert.equal(m.running, true);
  }
  if (!wasVisible) w.win.hide();
  await tb.waitFor(() => !w.win.isVisible() || wasVisible, 5000);
  m.refresh();
  assert.equal(m.running, wasVisible);
});

test('tab memory: websites never see the numbers', async ({ tb, base, win, assert }) => {
  const w = win();
  const t = await openLoaded(tb, w, `${base}/page?mem4`);
  assert.equal(await t.wc.executeJavaScript('typeof tb'), 'undefined');
  const cap = capture(tb);
  tb.ctx.tabMemory.windowClosed(w);
  tb.ctx.tabMemory.tick();
  cap.restore();
  // Every message goes to the window's own UI, never to a tab.
  assert.ok(cap.sent.length > 0);
  assert.ok(cap.sent.every((s) => s.w.ui.webContents !== t.wc));
  w.closeTab(t);
});

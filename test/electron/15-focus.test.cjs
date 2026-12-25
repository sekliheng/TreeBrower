// Typing focus: keys go to whichever view has the keyboard focus, as with a real keyboard
// (the OS sends each key to the focused view). Nothing a view does by itself, such as
// finishing a load or the suggestions overlay appearing, may take the focus.
// These tests need a shown window: hidden windows never get the keyboard focus.
const { app, webContents } = require('electron');
const { loaded, openLoaded } = require('./helpers.cjs');

const SENTENCE = 'the quick brown fox jumps over the lazy dog';

// These tests bring a window to the front and type into it, which would take the keyboard
// from anyone using this computer. They run on CI machines, or locally on request.
const enabled = process.env.CI === 'true' || process.env.TB_FOCUS_TESTS === '1';
const focusTest = enabled ? test : (name) => test(`${name} # SKIP set TB_FOCUS_TESTS=1 (takes the keyboard focus)`, async () => {});

/**
 * Types `text` one key at a time into the focused view of the app. Keys typed while no view
 * has the focus are counted as lost.
 *
 * This machine may be in use, and another app can bring its window to the front during
 * the test. That is not the bug being tested (focus moving between views inside
 * TreeBrower's window), so the window is brought back before the next key; Chromium
 * then restores the focus to the view inside the window that last had it.
 */
async function typeKeys(text, sleep, gap = 12) {
  let lost = 0;
  for (const ch of text) {
    const win = BrowserWindowOf();
    if (win && !win.isFocused()) {
      if (process.platform === 'darwin') app.focus({ steal: true });
      win.focus();
      await sleep(120);
    }
    const wc = webContents.getFocusedWebContents();
    if (process.env.TB_FOCUS_DEBUG) console.log(`# key ${ch} -> ${wc ? wc.getURL() || '(no url)' : 'NONE'}`);
    if (!wc) lost++;
    else {
      const keyCode = ch === ' ' ? 'Space' : ch;
      wc.sendInputEvent({ type: 'keyDown', keyCode });
      wc.sendInputEvent({ type: 'char', keyCode: ch });
      wc.sendInputEvent({ type: 'keyUp', keyCode });
    }
    await sleep(gap);
  }
  return lost;
}

/** The window under test (set by shown()). */
let current = null;
function BrowserWindowOf() {
  return current && !current.isDestroyed() ? current : null;
}

function key(wc, keyCode, modifiers = []) {
  wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
  wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
}

const ui = (w, code) => w.ui.webContents.executeJavaScript(code);
const addressValue = (w) => ui(w, 'document.getElementById("address").value');
const addressFocused = (w) => ui(w, 'document.activeElement === document.getElementById("address") && document.hasFocus()');
/** The view with the keyboard focus inside the window under test. */
async function focusedUrl(sleep) {
  const win = BrowserWindowOf();
  if (win && !win.isFocused()) {
    if (process.platform === 'darwin') app.focus({ steal: true });
    win.focus();
    await sleep(150);
  }
  return webContents.getFocusedWebContents()?.getURL() ?? '';
}

/** Shows the window and gives it the keyboard focus; returns a function that hides it again. */
async function shown(w, sleep) {
  w.win.show();
  if (process.platform === 'darwin') app.focus({ steal: true });
  w.win.focus();
  await sleep(150);
  if (!w.win.isFocused()) throw new Error('the test window could not get the keyboard focus');
  current = w.win;
  return () => {
    current = null;
    w.win.hide();
  };
}

async function expectTyped(w, sleep, assert, what) {
  await sleep(250);
  if (!w.win.isFocused()) {
    if (process.platform === 'darwin') app.focus({ steal: true });
    w.win.focus();
    await sleep(150);
  }
  assert.equal(await addressValue(w), SENTENCE, `${what}: every letter reaches the address bar`);
  assert.equal(await addressFocused(w), true, `${what}: focus stays in the address bar`);
}

focusTest('typing after opening a new tab: every letter stays in the address bar', async ({ tb, win, sleep, assert }) => {
  const w = win();
  const hide = await shown(w, sleep);
  try {
    // First with the suggestions overlay gone, as after its idle minute.
    w.overlay.destroy();
    const t = w.newTab();
    assert.equal(await typeKeys(SENTENCE, sleep), 0);
    await expectTyped(w, sleep, assert, 'new tab, no overlay yet');
    assert.ok(w.overlay.webContents, 'the overlay was created while typing');
    // Again with the overlay alive and the new tab page still loading.
    w.closeTab(t);
    const t2 = w.newTab();
    assert.equal(await typeKeys(SENTENCE, sleep, 4), 0);
    await expectTyped(w, sleep, assert, 'new tab, fast typing');
    // And after the overlay was destroyed for being idle, with the new tab page loaded.
    key(w.ui.webContents, 'Escape');
    key(w.ui.webContents, 'Escape');
    await sleep(100);
    w.overlay.destroy();
    w.focusOmnibox(true);
    await sleep(100);
    assert.equal(await typeKeys(SENTENCE, sleep), 0);
    await expectTyped(w, sleep, assert, 'after the idle overlay was destroyed');
    w.closeTab(t2);
  } finally {
    hide();
  }
});

focusTest('typing right after a window opens (as at startup)', async ({ tb, sleep, assert }) => {
  const hidden = process.env.TB_HIDDEN;
  process.env.TB_HIDDEN = '0';
  let w;
  try {
    w = tb.openWindow();
    // The window appears once its UI has drawn, with the address bar focused.
    await tb.waitFor(() => w.win.isVisible(), 10000);
    if (process.platform === 'darwin') app.focus({ steal: true });
    w.win.focus();
    current = w.win;
    assert.equal(await typeKeys(SENTENCE, sleep), 0);
    await expectTyped(w, sleep, assert, 'new window');
    current = null;
  } finally {
    process.env.TB_HIDDEN = hidden;
    if (w && !w.isClosed) w.win.close();
    await sleep(200);
  }
});

focusTest('typing while the page or a background tab loads', async ({ tb, base, win, sleep, assert }) => {
  const w = win();
  const hide = await shown(w, sleep);
  try {
    // The active page is still loading (its image takes 1.5 s).
    const t = w.openInNewTab(`${base}/slowpage?ms=1500&active`, true);
    await tb.waitFor(() => t.wc && t.loading, 5000);
    w.focusOmnibox(true);
    await sleep(50);
    assert.equal(await typeKeys(SENTENCE, sleep, 35), 0);
    await expectTyped(w, sleep, assert, 'active page loading');
    assert.equal(t.loading, false, 'the page finished loading while typing');
    // A background tab loads while typing in a new tab.
    const n = w.newTab();
    const bg = w.openInNewTab(`${base}/slowpage?ms=800&bg`, false);
    assert.equal(await typeKeys(SENTENCE, sleep, 30), 0);
    await expectTyped(w, sleep, assert, 'background tab loading');
    await tb.waitFor(() => !bg.loading, 5000);
    for (const x of [t, n, bg]) w.closeTab(x);
  } finally {
    hide();
  }
});

focusTest('typing in the new tab page and in website fields while another tab loads', async ({ tb, base, win, sleep, assert }) => {
  const w = win();
  const hide = await shown(w, sleep);
  try {
    const n = w.newTab();
    await tb.waitFor(() => n.wc && !n.loading, 5000);
    n.wc.focus();
    await n.wc.executeJavaScript('document.querySelector("input").focus()');
    w.openInNewTab(`${base}/slowpage?ms=800&bg2`, false);
    assert.equal(await typeKeys(SENTENCE, sleep, 25), 0);
    await sleep(200);
    assert.equal(await n.wc.executeJavaScript('document.querySelector("input").value'), SENTENCE, 'new tab page search box');
    assert.equal(await focusedUrl(sleep), 'treebrower://newtab/');

    const f = await openLoaded(tb, w, `${base}/form?fields`);
    f.wc.focus();
    await f.wc.executeJavaScript('document.getElementById("name").focus()');
    const bg = w.openInNewTab(`${base}/slowpage?ms=800&bg3`, false);
    assert.equal(await typeKeys(SENTENCE, sleep, 25), 0);
    await sleep(200);
    assert.equal(await f.wc.executeJavaScript('document.getElementById("name").value'), SENTENCE, 'website text field');
    await tb.waitFor(() => !bg.loading, 5000);
    for (const t of [...w.tabs]) if (t !== w.tabs[0]) w.closeTab(t);
  } finally {
    hide();
  }
});

focusTest('letters typed right after a tab switch are kept when the switch message arrives late', async ({ tb, win, sleep, assert }) => {
  const w = win();
  const hide = await shown(w, sleep);
  // A real switch whose messages to the UI are held back, as a slow machine delivers them
  // late. Faking the messages instead lets the UI and the main process disagree about
  // which tab is active, and the next real state update undoes the fake.
  const uwc = w.ui.webContents;
  let held = null;
  const hold = () => {
    held = [];
    uwc.send = (ch, ...args) => held.push([ch, args]);
  };
  const release = () => {
    delete uwc.send;
    const h = held;
    held = null;
    for (const [ch, args] of h) uwc.send(ch, ...args);
  };
  try {
    const first = w.active;
    const other = w.openInNewTab('treebrower://newtab/', false);
    await tb.waitFor(() => other.wc && !other.loading, 5000);
    // The address bar has the old tab's text, selected, as after the user typed into it.
    w.focusOmnibox(true);
    await sleep(100);
    await ui(w, "(() => { const a = document.getElementById('address'); a.value = 'old text'; a.select(); return 1; })()");
    // The switch happens now; the letters come after it, but the UI reads them before the
    // messages about the switch.
    hold();
    w.setActive(other);
    await sleep(20);
    assert.equal(await typeKeys('new', sleep, 4), 0);
    await tb.waitFor(async () => (await addressValue(w)) === 'new', 3000);
    await sleep(100);
    assert.ok(held.length > 0, 'the switch sent messages to the UI');
    release();
    await sleep(200);
    assert.equal(await addressValue(w), 'new', 'the letters typed after the switch stay; the old text goes');
    assert.equal(await addressFocused(w), true);
    // Letters typed before a switch do not carry over to the tab switched to.
    await ui(w, "(() => { const a = document.getElementById('address'); a.value = ''; return 1; })()");
    assert.equal(await typeKeys('xyz', sleep, 4), 0);
    await tb.waitFor(async () => (await addressValue(w)) === 'xyz', 3000);
    await sleep(50);
    w.setActive(first);
    await sleep(200);
    assert.ok(!(await addressValue(w)).includes('xyz'), 'typed before the switch: not carried');
    w.closeTab(other);
  } finally {
    if (held) release();
    hide();
  }
});

focusTest('typing in a private window', async ({ tb, sleep, assert }) => {
  const p = tb.openWindow({ isPrivate: true });
  await tb.waitFor(() => p.uiReadyAt > 0, 10000);
  const hide = await shown(p, sleep);
  try {
    p.overlay.destroy();
    p.newTab();
    assert.equal(await typeKeys(SENTENCE, sleep), 0);
    await expectTyped(p, sleep, assert, 'private window');
  } finally {
    hide();
    p.win.close();
    await sleep(200);
  }
});

focusTest('focus still moves where it should: Enter, Escape, arrows, suggestions, find, bookmark editor, shield', async ({ tb, base, win, sleep, assert }) => {
  const w = win();
  const hide = await shown(w, sleep);
  try {
    // Enter goes to the page.
    const t = await openLoaded(tb, w, `${base}/page?focus-a`);
    w.focusOmnibox(true);
    await sleep(80);
    await typeKeys(base.replace('http://', '') + '/page?focus-b', sleep, 4);
    key(w.ui.webContents, 'Return');
    await loaded(tb, t, 'focus-b');
    await sleep(150);
    assert.equal(await focusedUrl(sleep), `${base}/page?focus-b`, 'Enter: the page has the focus');

    // Escape twice: closes suggestions, then gives the focus back to the page.
    w.focusOmnibox(true);
    await sleep(80);
    await typeKeys('focus-', sleep);
    await tb.waitFor(() => w.overlay.mode === 'suggestions', 3000);
    // Arrow keys move through the suggestions; the focus stays in the address bar.
    key(w.ui.webContents, 'Down');
    await sleep(100);
    assert.equal(await addressFocused(w), true, 'arrow keys keep the focus');
    assert.equal(await w.overlay.webContents.executeJavaScript('document.querySelectorAll(".row.selected").length'), 1, 'arrow key selected a suggestion');
    key(w.ui.webContents, 'Escape');
    await sleep(100);
    assert.equal(await addressValue(w), 'focus-');
    assert.equal(await addressFocused(w), true);
    key(w.ui.webContents, 'Escape');
    await sleep(150);
    assert.equal(await focusedUrl(sleep), `${base}/page?focus-b`, 'Escape: back to the page');

    // Clicking a suggestion opens it and focuses the page.
    w.focusOmnibox(true);
    await sleep(80);
    await typeKeys('focus-a', sleep);
    await tb.waitFor(() => w.overlay.mode === 'suggestions' && w.overlay.webContents, 3000);
    const o = w.overlay.webContents;
    await tb.waitFor(async () => o.executeJavaScript('[...document.querySelectorAll(".row .u")].some((u) => u.textContent.includes("/page?focus-a"))'), 3000);
    const r = await o.executeJavaScript('(() => { const rows = [...document.querySelectorAll(".row")]; const row = rows.find((x) => x.querySelector(".u")?.textContent.includes("/page?focus-a")); const b = row.getBoundingClientRect(); return { x: Math.round(b.left + 20), y: Math.round(b.top + b.height / 2) }; })()');
    o.sendInputEvent({ type: 'mouseDown', x: r.x, y: r.y, button: 'left', clickCount: 1 });
    o.sendInputEvent({ type: 'mouseUp', x: r.x, y: r.y, button: 'left', clickCount: 1 });
    await tb.waitFor(() => !w.overlay.mode, 3000);
    await sleep(300);
    assert.equal(await focusedUrl(sleep), `${base}/page?focus-a`, 'clicked suggestion: the page has the focus');

    // Find in page.
    w.openFind();
    await sleep(200);
    assert.equal(await ui(w, 'document.activeElement?.id'), 'find-input');
    assert.equal(await focusedUrl(sleep), 'treebrower://ui/');
    w.closeFind();

    // Bookmark editor and shield panel take the focus in the overlay.
    w.toggleBookmark();
    await tb.waitFor(() => w.overlay.mode === 'bookmark', 3000);
    await sleep(200);
    assert.equal(await focusedUrl(sleep), 'treebrower://overlay/', 'bookmark editor has the focus');
    w.overlay.hide('bookmark');
    w.toggleShieldPanel();
    await tb.waitFor(() => w.overlay.mode === 'shield', 3000);
    await sleep(200);
    assert.equal(await focusedUrl(sleep), 'treebrower://overlay/', 'shield panel has the focus');
    w.overlay.hide('shield');
    w.closeTab(t);
  } finally {
    hide();
  }
});

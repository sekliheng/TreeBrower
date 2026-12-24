// Browser UI: tab strip, toolbar, address bar, bookmarks bar and find bar.
// Renders the state main sends; every action is a message back to main.
import { icon } from '../shared/icons.ts';
import { formatMemoryKB, formatSpeed } from '../../shared/format.ts';
import { tabTooltip, type TabMemory } from '../../shared/tab-memory.ts';
import type { ShieldInfo, SuggestionsPayload, TabInfo, UiState, VideoToolbarInfo } from '../../shared/types.ts';

interface TbApi {
  send(channel: string, payload?: unknown): void;
  on(channel: string, cb: (data: unknown) => void): () => void;
}
const tb = (window as unknown as { tb: TbApi }).tb;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const tabsEl = $('tabs');
const address = $<HTMLInputElement>('address');
const site = $<HTMLButtonElement>('site');
const star = $<HTMLButtonElement>('star');
const zoomBtn = $<HTMLButtonElement>('zoom');
const backBtn = $<HTMLButtonElement>('back');
const fwdBtn = $<HTMLButtonElement>('forward');
const reloadBtn = $<HTMLButtonElement>('reload');
const loadbar = $('loadbar');
const dlBtn = $<HTMLButtonElement>('downloads');
const shieldBtn = $<HTMLButtonElement>('shield');
const videoBtn = $<HTMLButtonElement>('video');
const menuBtn = $<HTMLButtonElement>('menu');
const updateBadge = $('update-badge');
const shieldCount = shieldBtn.querySelector('.count') as HTMLElement;
const bmBar = $('bookmarksbar');
const findbar = $('findbar');
const findInput = $<HTMLInputElement>('find-input');
const findCount = $('find-count');

let state: UiState | null = null;
let isMac = navigator.platform.toLowerCase().includes('mac');

// ------------------------------------------------------------------ static icons
$('newtab').append(icon('plus'));
backBtn.append(icon('back'));
fwdBtn.append(icon('forward'));
reloadBtn.append(icon('reload'));
$('home').append(icon('home'));
star.append(icon('star'));
dlBtn.append(icon('download'));
menuBtn.prepend(icon('menu'));
$('find-prev').append(icon('up'));
$('find-next').append(icon('down'));
$('find-close').append(icon('close'));

// ------------------------------------------------------------------ tabs

const tabEls = new Map<number, HTMLElement>();

function makeTab(t: TabInfo): HTMLElement {
  const el = document.createElement('div');
  el.className = 'tab';
  el.setAttribute('role', 'tab');
  el.dataset.id = String(t.id);
  const fav = document.createElement('span');
  fav.className = 'fav';
  const title = document.createElement('span');
  title.className = 'title';
  // Memory label: the tooltip carries the same number, so screen readers skip this one
  // instead of hearing it change every few seconds.
  const mem = document.createElement('span');
  mem.className = 'mem';
  mem.setAttribute('aria-hidden', 'true');
  const audio = document.createElement('button');
  audio.className = 'icon-btn audio';
  audio.hidden = true;
  const close = document.createElement('button');
  close.className = 'icon-btn close';
  close.setAttribute('aria-label', 'Close tab');
  close.title = 'Close tab';
  close.tabIndex = -1;
  close.append(icon('close'));
  el.append(fav, title, mem, audio, close);

  close.addEventListener('click', (e) => {
    e.stopPropagation();
    tb.send('tab:close', { id: t.id });
  });
  audio.addEventListener('click', (e) => {
    e.stopPropagation();
    tb.send('tab:mute', { id: t.id });
  });
  el.addEventListener('auxclick', (e) => {
    if (e.button === 1) {
      e.preventDefault();
      tb.send('tab:close', { id: t.id });
    }
  });
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    tb.send('tab:menu', { id: t.id, x: e.clientX, y: e.clientY });
  });
  el.addEventListener('pointerdown', (e) => startDrag(e, el, t.id));
  return el;
}

function updateTab(el: HTMLElement, t: TabInfo, active: boolean): void {
  el.classList.toggle('active', active);
  el.classList.toggle('pinned', t.pinned);
  el.classList.toggle('asleep', t.asleep);
  el.setAttribute('aria-selected', String(active));
  const label = t.title || t.url || 'New Tab';
  const title = el.querySelector('.title') as HTMLElement;
  if (title.textContent !== label) title.textContent = label;
  el.dataset.label = label;
  updateTabMemory(el, t.id);

  const fav = el.querySelector('.fav') as HTMLElement;
  const favKey = t.loading ? 'loading' : t.crashed ? 'crashed' : t.favicon ?? (t.url.startsWith('treebrower:') ? 'tree' : 'globe');
  if (fav.dataset.key !== favKey) {
    fav.dataset.key = favKey;
    fav.textContent = '';
    if (t.loading) {
      const s = document.createElement('span');
      s.className = 'spinner';
      fav.append(s);
    } else if (t.crashed) {
      fav.append(icon('warning'));
    } else if (t.favicon) {
      const img = document.createElement('img');
      img.alt = '';
      img.src = t.favicon;
      img.addEventListener('error', () => {
        fav.textContent = '';
        fav.append(icon('globe'));
      }, { once: true });
      fav.append(img);
    } else {
      fav.append(icon(t.url.startsWith('treebrower:') ? 'tree' : 'globe'));
    }
  }

  const audio = el.querySelector('.audio') as HTMLButtonElement;
  const showAudio = t.audible || t.muted;
  audio.hidden = !showAudio || t.pinned && !t.muted && !t.audible;
  const audioKey = t.muted ? 'muted' : 'speaker';
  if (showAudio && audio.dataset.key !== audioKey) {
    audio.dataset.key = audioKey;
    audio.textContent = '';
    audio.append(icon(t.muted ? 'muted' : 'speaker'));
    audio.title = t.muted ? 'Unmute tab' : 'Mute tab';
    audio.setAttribute('aria-label', audio.title);
  }
}

// ------------------------------------------------------------------ memory per tab

let showMemory = false;
const tabMem = new Map<number, TabMemory>();

/** Label and tooltip from the latest reading; a sleeping tab shows no number. */
function updateTabMemory(el: HTMLElement, id: number): void {
  const asleep = el.classList.contains('asleep');
  const m = showMemory && !asleep ? tabMem.get(id) : undefined;
  const text = m && m.kb !== null ? formatMemoryKB(m.kb) : '';
  const mem = el.querySelector('.mem') as HTMLElement;
  if (mem.textContent !== text) mem.textContent = text;
  mem.hidden = text === '';
  const tip = tabTooltip(el.dataset.label ?? '', asleep, showMemory ? tabMem.get(id) : undefined);
  if (el.title !== tip) el.title = tip;
}

tb.on('ui:tab-memory', (d) => {
  const u = d as { show: boolean; tabs: TabMemory[] };
  showMemory = u.show;
  if (!u.show) tabMem.clear();
  for (const m of u.tabs) tabMem.set(m.id, m);
  for (const [id, el] of tabEls) updateTabMemory(el, id);
});

function renderTabs(s: UiState): void {
  const seen = new Set<number>();
  let prev: Element | null = null;
  for (const t of s.tabs) {
    seen.add(t.id);
    let el = tabEls.get(t.id);
    if (!el) {
      el = makeTab(t);
      tabEls.set(t.id, el);
    }
    updateTab(el, t, t.id === s.activeId);
    const expectedNext: Element | null = prev ? prev.nextElementSibling : tabsEl.firstElementChild;
    if (expectedNext !== el && !dragging) tabsEl.insertBefore(el, expectedNext);
    prev = el;
  }
  for (const [id, el] of tabEls) {
    if (!seen.has(id)) {
      el.remove();
      tabEls.delete(id);
      tabMem.delete(id);
    }
  }
  const narrow = tabsEl.clientWidth / Math.max(1, s.tabs.filter((t) => !t.pinned).length) < 90;
  for (const el of tabEls.values()) el.classList.toggle('narrow', narrow);
}

// Click to activate; drag to reorder.
let dragging: { id: number; el: HTMLElement; startX: number; moved: boolean; pointerId: number } | null = null;

function startDrag(e: PointerEvent, el: HTMLElement, id: number): void {
  if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
  tb.send('tab:activate', { id });
  dragging = { id, el, startX: e.clientX, moved: false, pointerId: e.pointerId };
  el.setPointerCapture(e.pointerId);
}

tabsEl.addEventListener('pointermove', (e) => {
  const d = dragging;
  if (!d || e.pointerId !== d.pointerId) return;
  if (!d.moved && Math.abs(e.clientX - d.startX) < 5) return;
  d.moved = true;
  d.el.classList.add('dragging');
  const others = [...tabsEl.children].filter((c) => c !== d.el) as HTMLElement[];
  let before: HTMLElement | null = null;
  for (const o of others) {
    const r = o.getBoundingClientRect();
    if (e.clientX < r.left + r.width / 2) {
      before = o;
      break;
    }
  }
  if (before !== d.el.nextElementSibling) tabsEl.insertBefore(d.el, before);
});

function endDrag(e: PointerEvent): void {
  const d = dragging;
  if (!d || e.pointerId !== d.pointerId) return;
  dragging = null;
  d.el.classList.remove('dragging');
  if (d.moved) {
    const index = [...tabsEl.children].indexOf(d.el);
    tb.send('tab:move', { id: d.id, index });
  }
}
tabsEl.addEventListener('pointerup', endDrag);
tabsEl.addEventListener('pointercancel', endDrag);

$('newtab').addEventListener('click', () => tb.send('tab:new'));

// ------------------------------------------------------------------ toolbar

backBtn.addEventListener('click', () => tb.send('nav:back'));
fwdBtn.addEventListener('click', () => tb.send('nav:forward'));
reloadBtn.addEventListener('click', (e) => {
  if (state?.nav.loading) tb.send('nav:stop');
  else tb.send('nav:reload', e.shiftKey);
});
$('home').addEventListener('click', () => tb.send('nav:home'));
star.addEventListener('click', () => tb.send('bookmark:toggle'));
zoomBtn.addEventListener('click', () => tb.send('zoom:reset'));
dlBtn.addEventListener('click', () => tb.send('page:show', { page: 'downloads' }));
$('menu').addEventListener('click', () => {
  const r = $('menu').getBoundingClientRect();
  tb.send('menu:main', { x: r.left, y: r.bottom + 2 });
});

const SECURITY_LABELS: Record<string, { icon: 'lock' | 'warning' | 'tree' | 'file' | 'search'; text: string; cls: string; title: string }> = {
  secure: { icon: 'lock', text: '', cls: '', title: 'Connection is secure' },
  insecure: { icon: 'warning', text: 'Not secure', cls: 'warn', title: 'Your connection to this site is not secure. Do not enter passwords or card details.' },
  'cert-error': { icon: 'warning', text: 'Certificate error', cls: 'error', title: 'This site’s security certificate is not valid. The page was not loaded.' },
  internal: { icon: 'tree', text: '', cls: '', title: 'TreeBrower page' },
  file: { icon: 'file', text: 'File', cls: '', title: 'You are viewing a local file' },
  none: { icon: 'search', text: '', cls: '', title: '' },
};

function renderToolbar(s: UiState): void {
  const n = s.nav;
  backBtn.disabled = !n.canGoBack;
  fwdBtn.disabled = !n.canGoForward;
  const reloadKey = n.loading ? 'stop' : 'reload';
  if (reloadBtn.dataset.key !== reloadKey) {
    reloadBtn.dataset.key = reloadKey;
    reloadBtn.textContent = '';
    reloadBtn.append(icon(reloadKey));
    reloadBtn.title = n.loading ? 'Stop loading' : 'Reload';
    reloadBtn.setAttribute('aria-label', reloadBtn.title);
  }
  loadbar.hidden = !n.loading;
  // Keep what the user is typing, unless they switched tabs. Page loads, titles, favicons
  // and prompts only change the address while nothing has been typed into it.
  const tabSwitched = lastActiveId !== s.activeId;
  lastActiveId = s.activeId;
  const focused = document.activeElement === address && document.hasFocus();
  if (tabSwitched && editing) {
    editing = false;
    typedSinceFocus = false;
    suggestions = { items: [], selected: -1 };
  }
  // A switch the UI hears of only now: letters typed after it (before this message) stay.
  const carried = focused && tabSwitched ? typedAfter(s.switchedAt) : '';
  if (carried) {
    address.value = carried;
    address.setSelectionRange(carried.length, carried.length);
    address.dispatchEvent(new Event('input'));
  } else if (!focused || tabSwitched) {
    if (address.value !== n.url) address.value = n.url;
  } else if (!typedSinceFocus && address.value !== n.url) {
    // Focused but untouched (a new tab whose state arrived after the focus): show its
    // address, still selected so the first letter replaces it.
    address.value = n.url;
    address.select();
  }

  const sec = SECURITY_LABELS[n.url ? n.security : 'none'] ?? SECURITY_LABELS.none!;
  const secKey = `${sec.icon}|${sec.text}|${sec.cls}`;
  if (site.dataset.key !== secKey) {
    site.dataset.key = secKey;
    site.className = `site no-drag ${sec.cls}`;
    site.textContent = '';
    site.append(icon(sec.icon));
    if (sec.text) {
      const span = document.createElement('span');
      span.textContent = sec.text;
      site.append(span);
    }
  }
  site.title = sec.title;
  site.setAttribute('aria-label', sec.title || 'Address bar');

  star.classList.toggle('on', n.bookmarked);
  star.title = n.bookmarked ? 'Edit bookmark' : 'Bookmark this page';
  star.hidden = !/^(https?|file):/i.test(n.url);
  zoomBtn.hidden = n.zoomPercent === 100;
  zoomBtn.textContent = `${n.zoomPercent}%`;
  zoomBtn.title = `Zoom ${n.zoomPercent}%. Click to reset.`;

  renderShield(n.shield);
  renderVideo(n.video);

  const d = s.downloads;
  dlBtn.classList.toggle('active', d.active > 0);
  const circle = dlBtn.querySelector('circle') as SVGCircleElement;
  const len = 2 * Math.PI * 12;
  circle.style.strokeDasharray = String(len);
  circle.style.strokeDashoffset = String(d.progress < 0 ? len * 0.75 : len * (1 - d.progress));
  let dlLabel = 'Downloads';
  if (d.active > 0) {
    const parts = [`${d.active} in progress`];
    if (d.progress >= 0) parts.push(`${Math.floor(d.progress * 100)}%`);
    if (d.speed > 0) parts.push(formatSpeed(d.speed));
    dlLabel = `Downloads: ${parts.join(', ')}`;
  }
  dlBtn.title = dlLabel;
  dlBtn.setAttribute('aria-label', dlLabel);

  // A newer TreeBrower: a dot with a text label on the menu button, never a popup.
  const update = s.updateVersion;
  updateBadge.hidden = !update;
  const menuLabel = update ? `Menu. TreeBrower ${update} is available.` : 'Menu';
  menuBtn.setAttribute('aria-label', menuLabel);
  menuBtn.title = menuLabel;
}

// ------------------------------------------------------------------ video downloads

function renderVideo(info: VideoToolbarInfo): void {
  videoBtn.hidden = !info;
  if (!info) return;
  if (videoBtn.dataset.state !== info.state) {
    videoBtn.dataset.state = info.state;
    videoBtn.className = `icon-btn video ${info.state}`;
    videoBtn.replaceChildren(icon(info.state === 'ready' ? 'video' : 'video-off'));
  }
  const label = info.state === 'ready'
    ? (info.count > 1 ? `Download a video from this page (${info.count} videos)` : 'Download video from this page')
    : `${info.service} doesn't allow video downloads`;
  videoBtn.title = label;
  videoBtn.setAttribute('aria-label', label);
}

videoBtn.addEventListener('click', () => tb.send('video:open'));

// ------------------------------------------------------------------ ad blocker shield

const SHIELD_LOOK = {
  on: { icon: 'shield', label: (n: number) => `Ad blocker on. ${n === 1 ? '1 item' : `${n} items`} blocked on this page.` },
  'off-site': { icon: 'shield-off', label: () => 'Ad blocker off for this site.' },
  off: { icon: 'shield-off', label: () => 'Ad blocker turned off.' },
  error: { icon: 'warning', label: () => 'Ad blocker could not load. Pages are not being filtered.' },
} as const;

function renderShield(sh: ShieldInfo): void {
  shieldBtn.hidden = sh.state === 'none';
  if (sh.state === 'none') return;
  const look = SHIELD_LOOK[sh.state];
  if (shieldBtn.dataset.state !== sh.state) {
    shieldBtn.dataset.state = sh.state;
    shieldBtn.className = `icon-btn shield ${sh.state}`;
    shieldBtn.querySelector('svg')?.remove();
    shieldBtn.prepend(icon(look.icon));
  }
  shieldCount.textContent = sh.state === 'on' && sh.blocked > 0 ? (sh.blocked > 999 ? '999+' : String(sh.blocked)) : '';
  const label = look.label(sh.blocked);
  shieldBtn.title = label;
  shieldBtn.setAttribute('aria-label', `${label} Open ad blocker panel.`);
}

shieldBtn.addEventListener('click', () => tb.send('shield:open'));
// Count updates for the active tab, sent at most 4 times a second.
tb.on('ui:shield', (d) => {
  const m = d as { tabId: number; shield: ShieldInfo };
  if (!state || m.tabId !== state.activeId) return;
  state.nav.shield = m.shield;
  const wasHidden = shieldBtn.hidden;
  renderShield(m.shield);
  if (wasHidden !== shieldBtn.hidden) queueAnchors();
});

// ------------------------------------------------------------------ address bar

let editing = false;
let lastActiveId = -1;
let suggestions: SuggestionsPayload = { items: [], selected: -1 };
let typed = '';
let inputTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Selects the whole address once focus arrives, so typing replaces it, but never after the
 * user has started typing: selecting then would make the next letter replace their text.
 */
let typedSinceFocus = false;
function selectIfUntouched(): void {
  if (!typedSinceFocus && document.activeElement === address) address.select();
}
address.addEventListener('focus', () => {
  editing = true;
  typedSinceFocus = false;
  requestAnimationFrame(selectIfUntouched);
});
address.addEventListener('blur', () => {
  editing = false;
  if (inputTimer) clearTimeout(inputTimer);
  setTimeout(() => {
    if (document.activeElement !== address) {
      tb.send('omni:close');
      suggestions = { items: [], selected: -1 };
      if (state) address.value = state.nav.url;
    }
  }, 150);
});
/**
 * Keys typed into the address bar in the last few seconds, with the time the OS delivered
 * them. A key pressed right after "new tab" can arrive before the message about the new
 * tab; this tells which letters were meant for it.
 */
const keyLog: { at: number; key: string }[] = [];
function logKey(e: KeyboardEvent): void {
  if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key.length !== 1 && e.key !== 'Backspace') return;
  const at = performance.timeOrigin + e.timeStamp;
  keyLog.push({ at, key: e.key });
  while (keyLog.length > 0 && (keyLog.length > 200 || keyLog[0]!.at < at - 3000)) keyLog.shift();
}
address.addEventListener('keydown', logKey);
/**
 * How far before the switch a key may seem to be and still count as typed after it. The
 * UI's and the main process's clocks start from slightly different origins (about 1 ms
 * apart), and the first letter can follow "new tab" within a fraction of a millisecond.
 * Nobody types a letter for the old tab and switches tabs within this time.
 */
const SWITCH_SLACK_MS = 25;
/** The text typed after `since` (ms, on the key-event clock), replayed from the key log. */
function typedAfter(since: number): string {
  let text = '';
  for (const k of keyLog) {
    if (k.at <= since - SWITCH_SLACK_MS) continue;
    text = k.key === 'Backspace' ? text.slice(0, -1) : text + k.key;
  }
  return text;
}

// Nothing in the browser UI has the focus (for example the moment after a tab closed) and
// a letter is typed: it is meant for the address bar.
document.addEventListener('keydown', (e) => {
  if (document.activeElement !== document.body && document.activeElement !== null) return;
  if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1) return;
  address.focus();
  logKey(e);
});

address.addEventListener('input', () => {
  typedSinceFocus = true;
  typed = address.value;
  suggestions.selected = -1;
  if (inputTimer) clearTimeout(inputTimer);
  // Debounced: one lookup per pause in typing.
  inputTimer = setTimeout(() => tb.send('omni:input', { text: typed }), 60);
});
address.addEventListener('keydown', (e) => {
  const items = suggestions.items;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (items.length === 0) return;
    e.preventDefault();
    const dir = e.key === 'ArrowDown' ? 1 : -1;
    let i = suggestions.selected + dir;
    if (i < -1) i = items.length - 1;
    if (i >= items.length) i = -1;
    suggestions.selected = i;
    address.value = i === -1 ? typed : items[i]!.fill;
    tb.send('omni:select', { index: i });
  } else if (e.key === 'Enter') {
    e.preventDefault();
    if (inputTimer) clearTimeout(inputTimer);
    const newTab = isMac ? e.metaKey : e.ctrlKey || e.altKey;
    if (suggestions.selected >= 0) tb.send('omni:pick', { index: suggestions.selected, newTab });
    else tb.send('nav:go', { text: address.value, newTab });
    suggestions = { items: [], selected: -1 };
    editing = false;
    address.blur();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    if (suggestions.items.length > 0) {
      suggestions = { items: [], selected: -1 };
      tb.send('omni:close');
      address.value = typed;
    } else {
      address.value = state?.nav.url ?? '';
      address.blur();
      tb.send('ui:focus-content');
    }
  }
});

tb.on('omni:suggestions', (data) => {
  const d = data as SuggestionsPayload;
  if (document.activeElement !== address) return;
  suggestions = { items: d.items, selected: -1 };
});
tb.on('ui:omnibox-done', () => {
  suggestions = { items: [], selected: -1 };
  editing = false;
  address.blur();
});
tb.on('ui:focus-omnibox', (data) => {
  const d = data as { tabId?: unknown; byUser?: unknown; at?: unknown } | undefined;
  // The address bar now belongs to this tab: when its state arrives after the user has
  // started typing, it is not a tab switch and must not replace their text.
  const forTab = typeof d?.tabId === 'number' && d.tabId >= 0 ? d.tabId : lastActiveId;
  const otherTab = forTab !== lastActiveId;
  lastActiveId = forTab;
  const wasFocused = document.activeElement === address;
  if (otherTab) {
    // A new tab: what was typed for the previous one does not carry over. Its own address
    // arrives with its state, and shows unless the user has started typing by then.
    editing = false;
    typedSinceFocus = false;
    suggestions = { items: [], selected: -1 };
    // Letters typed after the switch, but read before this message, belong to the new tab.
    const carried = wasFocused && typeof d?.at === 'number' ? typedAfter(d.at) : '';
    address.value = carried;
    if (carried) {
      address.focus();
      address.setSelectionRange(carried.length, carried.length);
      address.dispatchEvent(new Event('input'));
      return;
    }
  }
  address.focus();
  if (d?.byUser === true || otherTab) {
    typedSinceFocus = false;
    address.select();
  } else if (!wasFocused) {
    selectIfUntouched();
  }
});

// ------------------------------------------------------------------ bookmarks bar

let bmKey = '';
function renderBookmarksBar(s: UiState): void {
  bmBar.hidden = !s.showBookmarksBar;
  if (!s.showBookmarksBar) return;
  const key = JSON.stringify(s.bookmarksBar.map((b) => [b.id, b.title, b.favicon ? b.favicon.length : 0]));
  if (key === bmKey) return;
  bmKey = key;
  bmBar.textContent = '';
  if (s.bookmarksBar.length === 0) {
    const empty = document.createElement('span');
    empty.className = 'bm-empty';
    empty.textContent = 'Bookmarks you add appear here.';
    bmBar.append(empty);
    return;
  }
  for (const b of s.bookmarksBar) {
    const btn = document.createElement('button');
    btn.className = 'bm';
    btn.title = `${b.title}\n${b.url}`;
    if (b.favicon) {
      const img = document.createElement('img');
      img.alt = '';
      img.src = b.favicon;
      btn.append(img);
    } else {
      btn.append(icon('globe'));
    }
    const span = document.createElement('span');
    span.textContent = b.title || b.url;
    btn.append(span);
    btn.addEventListener('click', (e) => tb.send('bookmarkbar:open', { id: b.id, newTab: isMac ? e.metaKey : e.ctrlKey }));
    btn.addEventListener('auxclick', (e) => {
      if (e.button === 1) tb.send('bookmarkbar:open', { id: b.id, newTab: true });
    });
    bmBar.append(btn);
  }
}

// ------------------------------------------------------------------ find bar

let findTimer: ReturnType<typeof setTimeout> | null = null;
function renderFind(s: UiState): void {
  findbar.hidden = !s.find.open;
  if (!s.find.open) return;
  const q = findInput.value;
  if (!q) {
    findCount.textContent = '';
    findCount.classList.remove('none');
  } else if (s.find.matches === 0) {
    findCount.textContent = 'No matches';
    findCount.classList.add('none');
  } else {
    findCount.textContent = `${s.find.active} of ${s.find.matches}`;
    findCount.classList.remove('none');
  }
}
findInput.addEventListener('input', () => {
  if (findTimer) clearTimeout(findTimer);
  findTimer = setTimeout(() => tb.send('find:query', { text: findInput.value, forward: true, newSearch: true }), 80);
});
function findStep(forward: boolean): void {
  if (findInput.value) tb.send('find:query', { text: findInput.value, forward, newSearch: false });
}
findInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    findStep(!e.shiftKey);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    tb.send('find:close');
  }
});
$('find-next').addEventListener('click', () => findStep(true));
$('find-prev').addEventListener('click', () => findStep(false));
$('find-close').addEventListener('click', () => tb.send('find:close'));
tb.on('ui:focus-find', (text) => {
  if (typeof text === 'string' && text && !findInput.value) findInput.value = text;
  // This message can arrive before the state that opens the bar; a hidden field cannot
  // take the focus, so show the bar now.
  findbar.hidden = false;
  findInput.focus();
  findInput.select();
  if (findInput.value) tb.send('find:query', { text: findInput.value, forward: true, newSearch: true });
});
tb.on('ui:find-step', (forward) => findStep(forward === true));

// ------------------------------------------------------------------ state

function render(s: UiState): void {
  state = s;
  isMac = s.platform === 'darwin';
  document.body.className = `${s.platform}${s.private ? ' private' : ''}${s.fullscreen ? ' fullscreen' : ''}`;
  const priv = $('private-label');
  if (s.private && priv.hidden) {
    priv.hidden = false;
    priv.textContent = '';
    priv.append(icon('mask'));
    const t = document.createElement('span');
    t.textContent = 'Private';
    priv.append(t);
    priv.title = 'Private window: history, cookies and site data are not saved after you close it.';
  }
  renderTabs(s);
  renderToolbar(s);
  renderBookmarksBar(s);
  renderFind(s);
  queueAnchors();
}

tb.on('ui:state', (d) => render(d as UiState));

// Positions main needs to place overlay popups under the address bar.
let anchorQueued = false;
let lastAnchors = '';
function queueAnchors(): void {
  if (anchorQueued) return;
  anchorQueued = true;
  requestAnimationFrame(() => {
    anchorQueued = false;
    const r = (el: HTMLElement) => {
      const b = el.getBoundingClientRect();
      return { x: b.left, y: b.top, width: b.width, height: b.height };
    };
    const a = { omnibox: r($('omnibox')), site: r(site), star: r(star), shield: r(shieldBtn), video: r(videoBtn) };
    const key = JSON.stringify(a);
    if (key !== lastAnchors) {
      lastAnchors = key;
      tb.send('ui:anchors', a);
    }
  });
}
new ResizeObserver(queueAnchors).observe(document.body);

document.body.className = isMac ? 'darwin' : 'win32';
// Not in requestAnimationFrame: hidden windows get no frames, and main waits for this.
tb.send('ui:ready');
queueAnchors();

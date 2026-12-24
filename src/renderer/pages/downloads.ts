// Downloads: two tabs, Download Manager (files and videos) and Torrents.
// The manager lists every download with progress, speed, time left and its actions, plus
// categories, search, sort, bulk actions, adding a link, a speed limit and a details view.
import { tb, el, dangerButton, iconButton, formatBytes, host, icon, setTitleIcon, VirtualList } from './common.ts';
import { formatSpeed, formatTimeLeft } from '../../shared/format.ts';
import type { IconName } from '../shared/icons.ts';
import { buildTorrentsTab } from './torrents.ts';
import type { DownloadCategory, DownloadDetails, DownloadProblem, DownloadRow } from '../../shared/types.ts';

const PROBLEM_TEXT: Record<DownloadProblem, string> = {
  'no-space': 'Failed – not enough disk space. Free some space, then retry.',
  'no-folder': 'Failed – the download folder is missing. Check it in Settings, then retry.',
  network: 'Failed – network or server problem',
  expired: 'Failed – the download link has expired. Start the download again from its page.',
  server: 'Failed – the server stopped sending the file',
  protected: 'Failed – this video is protected and cannot be downloaded',
  live: 'Failed – this is a live stream; it can be downloaded once it has ended',
  convert: 'Failed – the video could not be joined into one file',
};

const CATEGORIES: { id: DownloadCategory | 'all'; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'video', label: 'Video' },
  { id: 'music', label: 'Music' },
  { id: 'documents', label: 'Documents' },
  { id: 'programs', label: 'Programs' },
  { id: 'compressed', label: 'Compressed' },
  { id: 'other', label: 'Other' },
];

const LIMITS_KB = [0, 256, 512, 1024, 2048, 5120, 10240, 25600, 51200];

type Row = DownloadRow & { exists: boolean };
export type TabId = 'manager' | 'torrents';
interface DownloadsInfo {
  tab: TabId;
  speedLimit: number;
  private: boolean;
  schedule: { enabled: boolean; start: string; stop: string };
}

const root = document.getElementById('root')!;

// ------------------------------------------------------------------ page head and tabs

const head = el('div', 'page-head');
const h1 = el('h1', '', 'Downloads');
setTitleIcon(h1, 'download');
const settingsLink = iconButton('edit', 'Download settings');
settingsLink.addEventListener('click', () => tb.send('page:open', { url: 'treebrower://settings/#downloads', newTab: false }));
head.append(h1, settingsLink);

const tabList = el('div', 'tabs');
tabList.setAttribute('role', 'tablist');
tabList.setAttribute('aria-label', 'Downloads');

interface TabDef {
  id: TabId;
  label: string;
  button: HTMLButtonElement;
  count: HTMLSpanElement;
  panel: HTMLElement;
  shown(): void;
}
const tabs: TabDef[] = [];

function addTab(id: TabId, label: string): HTMLElement {
  const button = el('button', 'tab');
  button.id = `tab-${id}`;
  button.setAttribute('role', 'tab');
  button.setAttribute('aria-controls', `panel-${id}`);
  const count = el('span', 'count');
  button.append(el('span', '', label), count);
  const panel = el('section', 'panel');
  panel.id = `panel-${id}`;
  panel.setAttribute('role', 'tabpanel');
  panel.setAttribute('aria-labelledby', button.id);
  panel.tabIndex = -1;
  const def: TabDef = { id, label, button, count, panel, shown: () => {} };
  tabs.push(def);
  button.addEventListener('click', () => selectTab(id, true));
  tabList.append(button);
  return panel;
}

let current: TabId = 'manager';
function selectTab(id: TabId, save: boolean, focus = false): void {
  current = id;
  for (const t of tabs) {
    const on = t.id === id;
    t.button.setAttribute('aria-selected', String(on));
    t.button.tabIndex = on ? 0 : -1;
    t.panel.hidden = !on;
    if (on) {
      if (focus) t.button.focus();
      t.shown();
    }
  }
  if (location.hash !== `#${id}`) history.replaceState(null, '', `#${id}`);
  if (save) void tb.invoke('downloads:set-tab', { tab: id });
}

tabList.addEventListener('keydown', (e) => {
  const i = tabs.findIndex((t) => t.id === current);
  let next = -1;
  if (e.key === 'ArrowRight') next = (i + 1) % tabs.length;
  else if (e.key === 'ArrowLeft') next = (i - 1 + tabs.length) % tabs.length;
  else if (e.key === 'Home') next = 0;
  else if (e.key === 'End') next = tabs.length - 1;
  if (next < 0) return;
  e.preventDefault();
  selectTab(tabs[next]!.id, true, true);
});

function setCount(id: TabId, active: number): void {
  const t = tabs.find((x) => x.id === id);
  if (!t) return;
  t.count.textContent = active > 0 ? String(active) : '';
  t.count.hidden = active === 0;
  t.button.setAttribute('aria-label', active > 0 ? `${t.label}, ${active} active` : t.label);
}

// ------------------------------------------------------------------ Download Manager

const manager = addTab('manager', 'Download Manager');
const privateNote = el('p', 'note', 'Private window: downloads made here are not saved in the download list after the window closes. The files stay on disk.');
privateNote.hidden = true;

// Add a link and the overall speed limit.
const addRow = el('form', 'toolbar-row add-form');
const linkInput = el('input', 'field');
linkInput.type = 'url';
linkInput.placeholder = 'Paste a link to download (https://…)';
linkInput.spellcheck = false;
linkInput.setAttribute('aria-label', 'Link to download');
const addBtn = iconButton('plus', 'Download');
addBtn.type = 'submit';
const addStatus = el('span', 'status');
addStatus.setAttribute('aria-live', 'polite');
const limitSel = el('select', 'field narrow');
limitSel.setAttribute('aria-label', 'Speed limit for all downloads');
addRow.append(linkInput, addBtn, limitSel);
addRow.addEventListener('submit', (e) => {
  e.preventDefault();
  let url = linkInput.value.trim();
  if (!url) return;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url}`;
  if (!/^https?:\/\//i.test(url)) {
    addStatus.textContent = 'Only http and https links can be downloaded.';
    return;
  }
  void tb.invoke<boolean>('downloads:add', { url }).then(
    (ok) => {
      addStatus.textContent = ok ? 'Download started.' : 'That link could not be downloaded.';
      if (ok) linkInput.value = '';
    },
    () => (addStatus.textContent = 'That link is not valid.'),
  );
});

function fillLimits(kb: number): void {
  limitSel.textContent = '';
  const values = LIMITS_KB.includes(kb) ? LIMITS_KB : [...LIMITS_KB, kb].sort((a, b) => a - b);
  for (const v of values) {
    const o = el('option', '', v === 0 ? 'No speed limit' : `Limit ${formatBytes(v * 1024)}/s`);
    o.value = String(v);
    o.selected = v === kb;
    limitSel.append(o);
  }
}
limitSel.addEventListener('change', () => void tb.invoke('downloads:global-limit', { kbps: Number(limitSel.value) }));

// Categories, search and sort.
const filterRow = el('div', 'toolbar-row');
const cats = el('div', 'chips');
cats.setAttribute('role', 'group');
cats.setAttribute('aria-label', 'Category');
let category: DownloadCategory | 'all' = 'all';
const catButtons = new Map<string, HTMLButtonElement>();
for (const c of CATEGORIES) {
  const b = el('button', 'chip', c.label);
  b.type = 'button';
  b.setAttribute('aria-pressed', String(c.id === category));
  b.addEventListener('click', () => {
    category = c.id;
    for (const [id, x] of catButtons) x.setAttribute('aria-pressed', String(id === category));
    render();
  });
  catButtons.set(c.id, b);
  cats.append(b);
}
const searchBox = el('label', 'search');
const searchInput = el('input');
searchInput.type = 'search';
searchInput.placeholder = 'Search downloads';
searchInput.setAttribute('aria-label', 'Search downloads');
searchBox.append(icon('search'), searchInput);
searchInput.addEventListener('input', () => render());
const sortSel = el('select', 'field narrow');
sortSel.setAttribute('aria-label', 'Sort');
for (const [v, t] of [['new', 'Newest first'], ['old', 'Oldest first'], ['name', 'Name'], ['size', 'Largest first']] as const) {
  const o = el('option', '', t);
  o.value = v;
  sortSel.append(o);
}
sortSel.addEventListener('change', () => render());
filterRow.append(cats, sortSel);

// Bulk actions.
const bulkRow = el('div', 'toolbar-row');
const bulk = (label: string, name: IconName, action: string): HTMLButtonElement => {
  const b = iconButton(name, label);
  b.addEventListener('click', () => void tb.invoke('downloads:bulk', { action }).then(load));
  return b;
};
const pauseAll = bulk('Pause all', 'pause', 'pause');
const resumeAll = bulk('Resume all', 'play', 'resume');
const retryAll = bulk('Retry failed', 'reload', 'retry');
const cancelAll = bulk('Cancel all', 'stop', 'cancel');
const clear = dangerButton('Clear finished');
clear.title = 'Remove finished downloads from this list. Files stay on disk.';
clear.addEventListener('click', () => void tb.invoke('downloads:clear').then(load));
const spacer = el('span', 'grow');
bulkRow.append(searchBox, pauseAll, resumeAll, retryAll, cancelAll, spacer, clear);

const wrap = el('div', 'list-wrap');
const scroller = el('div', 'scroller dl-scroller');
scroller.tabIndex = -1;
scroller.setAttribute('role', 'region');
scroller.setAttribute('aria-label', 'Download list');
wrap.append(scroller);
const empty = el('div', 'empty');
manager.append(privateNote, addRow, addStatus, filterRow, bulkRow, wrap, empty);

const CATEGORY_ICON: Record<DownloadCategory, IconName> = {
  video: 'play', music: 'speaker', documents: 'file', programs: 'warning', compressed: 'folder', other: 'file',
};

function action(id: number, a: string): void {
  void tb.invoke('downloads:action', { id, action: a }).then(load);
}

function button(name: IconName, label: string, a: string, id: number): HTMLButtonElement {
  const b = iconButton(name, label);
  b.dataset.fk = `${id}:${a}`;
  b.addEventListener('click', () => action(id, a));
  return b;
}

let schedule: DownloadsInfo['schedule'] = { enabled: false, start: '', stop: '' };

function progressLine(d: Row): string {
  if (d.segments && d.segments.total > 0) {
    // Video: the size is an estimate until the end; progress counts the pieces.
    const pct = Math.floor((d.segments.done / d.segments.total) * 100);
    return `${formatBytes(d.received)} of about ${formatBytes(d.total)} (${pct}%)`;
  }
  const pct = d.total > 0 ? Math.floor((d.received / d.total) * 100) : null;
  return `${formatBytes(d.received)}${d.total > 0 ? ` of ${formatBytes(d.total)} (${pct}%)` : ''}`;
}

function rowEl(d: Row): HTMLElement {
  const item = el('div', 'dl');
  const ficon = el('span', 'ficon');
  ficon.append(icon(d.kind === 'video' ? 'play' : CATEGORY_ICON[d.category]));
  const info = el('div', 'info');
  const name = el('span', `name${d.state === 'completed' && !d.exists ? ' gone' : ''}`, d.filename);
  name.title = d.path;
  const meta = el('span', 'meta');
  const actions = el('div', 'actions');

  switch (d.state) {
    case 'queued':
    case 'progressing':
    case 'paused': {
      const parts: string[] = [];
      if (d.state === 'queued') {
        parts.push(d.waiting === 'schedule' ? `Waiting for the schedule (${schedule.start}–${schedule.stop})` : 'Waiting in the queue');
        if (d.received > 0) parts.push(progressLine(d));
      } else {
        parts.push(`${d.state === 'paused' ? 'Paused – ' : ''}${progressLine(d)}`);
      }
      if (d.state === 'progressing' && d.speed > 0) {
        parts.push(formatSpeed(d.speed));
        const left = d.total > 0 ? formatTimeLeft(d.total - d.received, d.speed) : null;
        if (left) parts.push(left);
      }
      if (d.state === 'progressing' && d.connections > 1) parts.push(`${d.connections} connections`);
      if (d.speedLimit > 0) parts.push(`limit ${formatSpeed(d.speedLimit)}`);
      if (d.notice === 'restarted') parts.push('Started over: the website could not continue the earlier download');
      if (d.notice === 'changed') parts.push('Started over: the file changed on the server');
      parts.push(host(d.url));
      meta.textContent = parts.join(' · ');
      const bar = el('progress');
      bar.max = 1;
      bar.setAttribute('aria-label', `${d.filename} progress`);
      if (d.segments && d.segments.total > 0) bar.value = d.segments.done / d.segments.total;
      else if (d.total > 0) bar.value = d.received / d.total;
      else if (d.state === 'progressing') bar.removeAttribute('value');
      else bar.value = 0;
      info.append(name, bar, meta);
      if (d.state === 'queued') actions.append(button('play', 'Start now', 'start-now', d.id));
      if (d.state === 'paused') actions.append(button('play', 'Resume', 'resume', d.id));
      else actions.append(button('pause', 'Pause', 'pause', d.id));
      actions.append(button('stop', 'Cancel', 'cancel', d.id));
      break;
    }
    case 'completed': {
      const parts = [d.exists ? formatBytes(d.total || d.received) : 'File deleted or moved'];
      if (d.exists && d.shaState === 'ok') parts.push('SHA-256 matches');
      if (d.exists && d.shaState === 'checking') parts.push('Checking SHA-256…');
      if (d.notice === 'folder-fallback' && d.exists) parts.push('Saved to your Downloads folder: the chosen folder could not be used');
      if (d.exists) parts.push(host(d.url));
      if (d.exists && d.shaState === 'mismatch') {
        meta.className = 'meta problem';
        meta.append(icon('warning'), document.createTextNode(`SHA-256 does not match · ${parts.join(' · ')}`));
      } else meta.textContent = parts.join(' · ');
      info.append(name, meta);
      if (d.exists) actions.append(button('open', 'Open', 'open', d.id), button('folder', 'Show in folder', 'show', d.id));
      break;
    }
    case 'cancelled':
    case 'interrupted': {
      meta.className = 'meta problem';
      const why = d.state === 'cancelled' ? 'Cancelled' : PROBLEM_TEXT[d.problem ?? 'network'];
      const got = d.received > 0 && d.state === 'interrupted' ? ` · ${progressLine(d)}` : '';
      meta.append(icon('warning'), document.createTextNode(`${why}${got}`));
      info.append(name, meta);
      if (d.state === 'interrupted' && d.canResume) actions.append(button('play', 'Resume', 'resume', d.id));
      else actions.append(button('reload', 'Retry', 'retry', d.id));
      break;
    }
  }
  const more = iconButton('info', 'Details');
  more.dataset.fk = `${d.id}:details`;
  more.addEventListener('click', () => openDetails(d.id, more.dataset.fk!));
  actions.append(more);
  if (d.state === 'completed' || d.state === 'cancelled' || d.state === 'interrupted') {
    const rm = dangerButton('Remove');
    rm.title = 'Remove from list. The file is not deleted.';
    rm.dataset.fk = `${d.id}:remove`;
    rm.addEventListener('click', () => action(d.id, 'remove'));
    actions.append(rm);
  }
  item.append(ficon, info, actions);
  return item;
}

const list = new VirtualList<Row>(scroller, 72, rowEl);
let rows: Row[] = [];

function visibleRows(): Row[] {
  const q = searchInput.value.trim().toLowerCase();
  const out = rows.filter((r) => {
    if (category !== 'all' && r.category !== category) return false;
    if (q && !r.filename.toLowerCase().includes(q) && !host(r.url).toLowerCase().includes(q)) return false;
    return true;
  });
  const size = (r: Row) => r.total || r.received;
  switch (sortSel.value) {
    case 'old':
      out.sort((a, b) => a.startTime - b.startTime || a.id - b.id);
      break;
    case 'name':
      out.sort((a, b) => a.filename.localeCompare(b.filename, undefined, { numeric: true, sensitivity: 'base' }));
      break;
    case 'size':
      out.sort((a, b) => size(b) - size(a));
      break;
    default:
      out.sort((a, b) => b.startTime - a.startTime || b.id - a.id);
  }
  return out;
}

function render(): void {
  const shown = visibleRows();
  list.setItems(shown);
  wrap.hidden = shown.length === 0;
  empty.hidden = shown.length > 0;
  empty.textContent = rows.length === 0
    ? 'Files you download appear here. Paste a link above to add one.'
    : 'No downloads match.';
  const running = rows.filter((r) => r.state === 'progressing' || r.state === 'queued');
  pauseAll.disabled = running.length === 0;
  cancelAll.disabled = !rows.some((r) => r.state === 'progressing' || r.state === 'queued' || r.state === 'paused');
  resumeAll.disabled = !rows.some((r) => r.state === 'paused');
  retryAll.disabled = !rows.some((r) => r.state === 'interrupted');
  setCount('manager', running.length);
}

async function load(): Promise<void> {
  rows = await tb.invoke<Row[]>('downloads:list');
  render();
  if (dialog.open && detailsId !== null) void refreshDetails();
}

// ------------------------------------------------------------------ details dialog

const dialog = el('dialog', 'details');
dialog.setAttribute('aria-labelledby', 'details-title');
const dTitle = el('h2', '', '');
dTitle.id = 'details-title';
const dBody = el('div', 'details-body');
const dClose = iconButton('close', 'Close');
dClose.addEventListener('click', () => closeDetails());
const dHead = el('div', 'details-head');
dHead.append(dTitle, dClose);
dialog.append(dHead, dBody);
root.append(dialog);
let detailsId: number | null = null;
let returnFocus = '';
/**
 * Closes the details and puts the focus back on the button that opened them. Done here, not
 * only in the dialog's close event: Chromium holds that event back while the page is hidden.
 */
function closeDetails(): void {
  if (dialog.open) dialog.close();
  if (detailsId === null) return;
  detailsId = null;
  if (!list.focusKey(returnFocus)) scroller.focus();
}
dialog.addEventListener('cancel', (e) => {
  e.preventDefault();
  closeDetails();
});
dialog.addEventListener('close', () => closeDetails());

// Controls that keep their state (and focus) across refreshes.
const dLimit = el('select', 'field narrow');
dLimit.setAttribute('aria-label', 'Speed limit for this download');
dLimit.addEventListener('change', () => {
  if (detailsId !== null) void tb.invoke('downloads:limit', { id: detailsId, kbps: Number(dLimit.value) }).then(load);
});
const shaForm = el('form', 'sha-form');
const shaInput = el('input', 'field');
shaInput.placeholder = 'Expected SHA-256 (optional)';
shaInput.spellcheck = false;
shaInput.setAttribute('aria-label', 'Expected SHA-256');
const shaBtn = iconButton('search', 'Check');
shaBtn.type = 'submit';
shaForm.append(shaInput, shaBtn);
const shaStatus = el('p', 'status');
shaStatus.setAttribute('aria-live', 'polite');
shaForm.addEventListener('submit', (e) => {
  e.preventDefault();
  if (detailsId === null) return;
  const want = shaInput.value.trim();
  if (want && !/^[0-9a-f]{64}$/i.test(want)) {
    shaStatus.textContent = 'A SHA-256 has 64 characters, 0–9 and a–f.';
    return;
  }
  void tb.invoke('downloads:verify', { id: detailsId, expected: want }).then(load);
});
const dParts = el('div', 'parts');
const dFacts = el('dl', 'facts');
const limBox = el('div', 'setting');
limBox.append(el('span', '', 'Speed limit'), dLimit);
const shaBox = el('div', 'sha');
const shaHash = el('code', 'hash');
shaBox.append(el('h3', '', 'SHA-256 check'), shaHash, shaForm, shaStatus);
dBody.append(dFacts, dParts, limBox, shaBox);

function fact(term: string, value: string): void {
  dFacts.append(el('dt', '', term), el('dd', '', value));
}

function fillDetailLimit(bytesPerSec: number): void {
  const kb = Math.round(bytesPerSec / 1024);
  if (document.activeElement === dLimit && dLimit.value === String(kb)) return;
  dLimit.textContent = '';
  const values = LIMITS_KB.includes(kb) ? LIMITS_KB : [...LIMITS_KB, kb].sort((a, b) => a - b);
  for (const v of values) {
    const o = el('option', '', v === 0 ? 'No limit' : `${formatBytes(v * 1024)}/s`);
    o.value = String(v);
    o.selected = v === kb;
    dLimit.append(o);
  }
}

async function refreshDetails(): Promise<void> {
  const id = detailsId;
  if (id === null) return;
  const row = rows.find((r) => r.id === id);
  const d = await tb.invoke<DownloadDetails | null>('downloads:details', { id });
  if (!row || !d || detailsId !== id) {
    if (dialog.open && !row) closeDetails();
    return;
  }
  dTitle.textContent = row.filename;
  dFacts.textContent = '';
  fact('Link', d.url);
  if (d.source && d.source !== d.url) fact('From', d.source);
  fact('Saved as', row.path);
  fact('Size', row.total > 0 ? formatBytes(row.total) : 'Unknown');
  fact('Method', d.engine === 'parts' ? 'TreeBrower, in several parts' : d.engine === 'video' ? 'TreeBrower video download' : 'Chromium, one connection');
  if (d.segments) fact('Segments', `${d.segments.done} of ${d.segments.total}`);
  fact('Started', new Date(row.startTime).toLocaleString());

  dParts.textContent = '';
  if (d.parts.length > 0) {
    dParts.append(el('h3', '', `Parts (${d.parts.filter((p) => p.active).length} active)`));
    const ul = el('ol', 'part-list');
    for (const p of d.parts) {
      const size = p.end - p.start + 1;
      const done = Math.min(size, p.pos - p.start);
      const li = el('li');
      const bar = el('progress');
      bar.max = 1;
      bar.value = size > 0 ? done / size : 1;
      const label = `${formatBytes(p.start)}–${formatBytes(p.end + 1)}: ${Math.floor((done / Math.max(1, size)) * 100)}%${p.active && p.speed > 0 ? ` · ${formatSpeed(p.speed)}` : done >= size ? ' · done' : ''}`;
      bar.setAttribute('aria-label', label);
      li.append(bar, el('span', '', label));
      ul.append(li);
    }
    dParts.append(ul);
  }

  const running = row.state === 'progressing' || row.state === 'paused' || row.state === 'queued';
  limBox.hidden = !running;
  if (running) fillDetailLimit(row.speedLimit);
  const canCheck = row.state === 'completed' && row.exists;
  shaBox.hidden = !canCheck;
  if (canCheck) {
    shaHash.textContent = row.sha256;
    shaHash.hidden = !row.sha256;
    shaStatus.textContent =
      row.shaState === 'checking' ? 'Checking…'
      : row.shaState === 'ok' ? 'Matches the expected SHA-256.'
      : row.shaState === 'mismatch' ? 'Does not match the expected SHA-256. The file may be damaged or different.'
      : row.shaState === 'error' ? 'The file could not be read.'
      : row.sha256 ? 'SHA-256 of the file is shown above.' : '';
    if (row.shaState === 'mismatch') shaStatus.prepend(icon('warning'));
    shaBtn.disabled = row.shaState === 'checking';
  }
}

function openDetails(id: number, from: string): void {
  detailsId = id;
  returnFocus = from;
  shaInput.value = rows.find((r) => r.id === id)?.expectedSha256 ?? '';
  shaStatus.textContent = '';
  limBox.hidden = shaBox.hidden = true;
  void refreshDetails().then(() => {
    if (!dialog.open && detailsId === id) dialog.showModal();
  });
}

// ------------------------------------------------------------------ start

// ------------------------------------------------------------------ Torrents

const torrents = buildTorrentsTab(addTab('torrents', 'Torrents'), { setCount: (n) => setCount('torrents', n), root });

root.append(head, tabList, ...tabs.map((t) => t.panel));
tabs.find((t) => t.id === 'manager')!.shown = () => render();
tabs.find((t) => t.id === 'torrents')!.shown = () => torrents.shown();

function tabFromHash(): TabId | null {
  const h = location.hash.slice(1);
  return tabs.some((t) => t.id === h) ? (h as TabId) : null;
}

async function start(): Promise<void> {
  const info = await tb.invoke<DownloadsInfo>('downloads:info');
  schedule = info.schedule;
  privateNote.hidden = !info.private;
  fillLimits(info.speedLimit);
  const initial = tabFromHash() ?? (tabs.some((t) => t.id === info.tab) ? info.tab : 'manager');
  selectTab(initial, false);
  await Promise.all([load(), torrents.load()]);
}

window.addEventListener('hashchange', () => {
  const t = tabFromHash();
  if (t && t !== current) selectTab(t, true);
});
tb.on('downloads:changed', () => {
  void load();
  void torrents.load();
});
tb.on('settings:changed', () => {
  void tb.invoke<DownloadsInfo>('downloads:info').then((info) => {
    schedule = info.schedule;
    if (document.activeElement !== limitSel) fillLimits(info.speedLimit);
    render();
  });
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    void load();
    void torrents.load();
  }
});
void start();

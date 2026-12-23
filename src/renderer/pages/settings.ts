// Settings: search engine, homepage, theme, download folder, tab sleeping, bookmarks bar,
// ad blocker, site permissions, clear browsing data and About.
import { tb, el, dangerButton, iconButton, icon, setTitleIcon } from './common.ts';
import type { AdblockInfo, Settings, SitePermission } from '../../shared/types.ts';

interface SettingsData {
  settings: Settings;
  engines: { id: string; name: string }[];
  sleepChoices: number[];
  permissions: SitePermission[];
  isPrivate: boolean;
  versions: { app: string; electron: string; chromium: string; node: string };
}

const root = document.getElementById('root')!;
const PERM_LABEL: Record<string, string> = { camera: 'Camera', microphone: 'Microphone', geolocation: 'Location', notifications: 'Notifications' };

function card(title: string, iconName: Parameters<typeof icon>[0], id?: string): HTMLElement {
  const s = el('section', 'card');
  if (id) s.id = id;
  const h = el('h2', '', title);
  h.prepend(icon(iconName));
  s.append(h);
  return s;
}

function setting(label: string, help: string | null, control: HTMLElement): HTMLElement {
  const row = el('div', 'setting');
  const l = el('div', 'label');
  l.append(el('span', '', label));
  if (help) l.append(el('small', '', help));
  row.append(l, control);
  return row;
}

async function save(key: keyof Settings, value: unknown, status: HTMLElement): Promise<void> {
  try {
    await tb.invoke('settings:set', { key, value });
    status.textContent = 'Saved.';
  } catch {
    status.textContent = 'That value is not valid.';
  }
}

function render(d: SettingsData): void {
  const s = d.settings;
  const head = el('div', 'page-head');
  const h1 = el('h1', '', 'Settings');
  setTitleIcon(h1, 'tree');
  head.append(h1);

  // General
  const general = card('General', 'globe');
  const status = el('div', 'status');
  status.setAttribute('aria-live', 'polite');

  const engine = el('select', 'field');
  engine.setAttribute('aria-label', 'Search engine');
  for (const e of d.engines) {
    const o = el('option', '', e.name);
    o.value = e.id;
    o.selected = e.id === s.searchEngine;
    engine.append(o);
  }
  engine.addEventListener('change', () => void save('searchEngine', engine.value, status));

  const home = el('input', 'field');
  home.value = s.homepage === 'treebrower://newtab/' ? '' : s.homepage;
  home.placeholder = 'New tab page';
  home.spellcheck = false;
  home.setAttribute('aria-label', 'Homepage');
  home.addEventListener('change', () => {
    let v = home.value.trim();
    if (v && !/^[a-z][a-z0-9+.-]*:/i.test(v)) v = `https://${v}`;
    void save('homepage', v, status);
  });

  const theme = el('div', 'radio-group');
  theme.setAttribute('role', 'radiogroup');
  theme.setAttribute('aria-label', 'Theme');
  for (const [v, t] of [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']] as const) {
    const lab = el('label');
    const r = el('input');
    r.type = 'radio';
    r.name = 'theme';
    r.value = v;
    r.checked = s.theme === v;
    r.addEventListener('change', () => void save('theme', v, status));
    lab.append(r, document.createTextNode(t));
    theme.append(lab);
  }

  const bbar = el('label', 'check');
  const bcheck = el('input');
  bcheck.type = 'checkbox';
  bcheck.checked = s.showBookmarksBar;
  bcheck.addEventListener('change', () => void save('showBookmarksBar', bcheck.checked, status));
  bbar.append(bcheck, document.createTextNode('Show'));

  general.append(
    setting('Search engine', 'Used by the address bar and the new tab page.', engine),
    setting('Homepage', 'Opened by the Home button. Leave empty for the new tab page.', home),
    setting('Theme', null, theme),
    setting('Bookmarks bar', null, bbar),
    status,
  );

  // Downloads
  const dl = card('Downloads', 'download');
  const pathBox = el('div', 'radio-group');
  const path = el('span', 'path', s.downloadDir);
  path.title = s.downloadDir;
  const change = iconButton('folder', 'Change…');
  change.addEventListener('click', async () => {
    const r = await tb.invoke<Settings>('settings:pick-download-dir');
    path.textContent = r.downloadDir;
    path.title = r.downloadDir;
  });
  pathBox.append(path, change);
  dl.append(setting('Download folder', null, pathBox));

  // Performance
  const perf = card('Memory', 'clock');
  const sleepSel = el('select', 'field');
  sleepSel.setAttribute('aria-label', 'Tab sleep time');
  for (const m of d.sleepChoices) {
    const o = el('option', '', m === 0 ? 'Never' : m < 60 ? `After ${m} minutes` : `After ${m / 60} hour${m > 60 ? 's' : ''}`);
    o.value = String(m);
    o.selected = m === s.sleepMinutes;
    sleepSel.append(o);
  }
  const perfStatus = el('div', 'status');
  sleepSel.addEventListener('change', () => void save('sleepMinutes', Number(sleepSel.value), perfStatus));
  perf.append(
    setting('Sleep background tabs', 'Frees the memory of tabs you have not used for a while. They reload when you click them. Pinned tabs and tabs playing audio, recording or downloading never sleep.', sleepSel),
    perfStatus,
  );

  // Ad blocker
  const adblock = card('Ad blocker', 'shield', 'adblock');
  const adBody = el('div');
  adblock.append(adBody);
  void tb.invoke<AdblockInfo>('adblock:get').then((info) => renderAdblock(adBody, info, d.isPrivate));

  // Permissions
  const perms = card('Site permissions', 'lock');
  if (d.permissions.length === 0) {
    perms.append(el('p', 'muted', 'Sites have to ask before using your camera, microphone, location or notifications. Your answers will appear here.'));
  } else {
    const table = el('table', 'perms');
    const hr = el('tr');
    for (const t of ['Site', 'Permission', 'Status', '']) hr.append(el('th', '', t));
    table.append(hr);
    for (const p of d.permissions) {
      const tr = el('tr');
      const status2 = el('span', `badge${p.allowed ? ' allowed' : ''}`);
      status2.append(icon(p.allowed ? 'lock' : 'stop'), document.createTextNode(p.allowed ? 'Allowed' : 'Blocked'));
      const reset = el('button', 'btn', 'Reset');
      reset.setAttribute('aria-label', `Reset ${PERM_LABEL[p.permission]} for ${p.origin}`);
      reset.addEventListener('click', async () => {
        await tb.invoke('perms:reset', { origin: p.origin, permission: p.permission });
        void load();
      });
      const site = el('td', '', p.origin);
      const perm = el('td', '', PERM_LABEL[p.permission] ?? p.permission);
      const st = el('td');
      st.append(status2);
      const act = el('td');
      act.append(reset);
      tr.append(site, perm, st, act);
      table.append(tr);
    }
    perms.append(table);
  }

  // Clear data
  const clear = card('Clear browsing data', 'trash', 'clear');
  const kinds: [string, string, boolean][] = [
    ['history', 'Browsing history', true],
    ['cookies', 'Cookies and site data (signs you out of most sites)', false],
    ['cache', 'Cached images and files', true],
    ['downloads', 'Download list (files stay on disk)', false],
    ['permissions', 'Site permissions', false],
    ['zoom', 'Saved zoom levels', false],
  ];
  const checks = el('div');
  const boxes: HTMLInputElement[] = [];
  for (const [k, t, on] of kinds) {
    const lab = el('label', 'check');
    const c = el('input');
    c.type = 'checkbox';
    c.value = k;
    c.checked = on;
    boxes.push(c);
    lab.append(c, document.createTextNode(t));
    const row = el('div', 'setting');
    row.append(lab);
    checks.append(row);
  }
  const range = el('select', 'field');
  range.setAttribute('aria-label', 'Time range');
  for (const [v, t] of [['hour', 'Last hour'], ['day', 'Last 24 hours'], ['week', 'Last 7 days'], ['month', 'Last 4 weeks'], ['all', 'All time']]) {
    const o = el('option', '', t);
    o.value = v!;
    range.append(o);
  }
  const note = el('small', 'muted', 'History and the download list are cleared for the chosen time. Cookies, site data and cache are always cleared for all time.');
  const clearStatus = el('div', 'status');
  clearStatus.setAttribute('aria-live', 'polite');
  const go = dangerButton('Clear data…');
  const confirmBox = el('div', 'confirm');
  confirmBox.hidden = true;
  go.addEventListener('click', () => {
    const chosen = boxes.filter((b) => b.checked).map((b) => b.value);
    if (chosen.length === 0) {
      clearStatus.textContent = 'Choose at least one kind of data.';
      return;
    }
    confirmBox.replaceChildren();
    const cancel = el('button', 'btn', 'Cancel');
    const ok = dangerButton('Delete permanently');
    cancel.addEventListener('click', () => { confirmBox.hidden = true; });
    ok.addEventListener('click', async () => {
      ok.disabled = true;
      await tb.invoke('data:clear', { kinds: chosen, range: range.value });
      confirmBox.hidden = true;
      clearStatus.textContent = 'Browsing data cleared.';
    });
    confirmBox.append(icon('warning'), el('span', '', 'The selected data will be deleted and cannot be recovered.'), cancel, ok);
    confirmBox.hidden = false;
  });
  clear.append(checks, setting('Time range', null, range), note, confirmBox, go, clearStatus);

  // About
  const about = card('About TreeBrower', 'info', 'about');
  const ab = el('div', 'about');
  const logo = el('img');
  logo.src = '/shared/logo-mark.svg';
  logo.alt = 'TreeBrower logo';
  const dlist = el('dl');
  for (const [k, v] of [['TreeBrower', d.versions.app], ['Chromium', d.versions.chromium], ['Electron', d.versions.electron], ['Node.js', d.versions.node]]) {
    dlist.append(el('dt', '', k!), el('dd', '', v!));
  }
  ab.append(logo, dlist);
  about.append(ab);

  const page = [head, general, adblock, dl, perf, perms];
  if (!d.isPrivate) page.push(clear);
  page.push(about);
  root.replaceChildren(...page);
  if (d.isPrivate) document.body.dataset.private = '1';
  if (location.hash) document.querySelector(location.hash)?.scrollIntoView();
}

function when(ms: number): string {
  if (!ms) return 'unknown';
  return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function renderAdblock(box: HTMLElement, a: AdblockInfo, isPrivate: boolean): void {
  const status = el('div', 'status');
  status.setAttribute('aria-live', 'polite');
  const set = async (key: 'adblockEnabled' | 'adblockMode', value: unknown) => {
    try {
      await tb.invoke('settings:set', { key, value });
    } catch {
      status.textContent = 'That value is not valid.';
      return;
    }
    const focused = document.activeElement instanceof HTMLInputElement ? document.activeElement.value + document.activeElement.type : '';
    renderAdblock(box, await tb.invoke<AdblockInfo>('adblock:get'), isPrivate);
    // Keep keyboard focus on the control that was just used.
    for (const i of box.querySelectorAll('input')) if (i.value + i.type === focused) i.focus();
    const st = box.querySelector('.status:last-child');
    if (st) st.textContent = 'Saved.';
  };

  const onLabel = el('label', 'check');
  const on = el('input');
  on.type = 'checkbox';
  on.checked = a.enabled;
  on.addEventListener('change', () => void set('adblockEnabled', on.checked));
  onLabel.append(on, document.createTextNode('Block ads and trackers'));

  const mode = el('div', 'radio-group');
  mode.setAttribute('role', 'radiogroup');
  mode.setAttribute('aria-label', 'What to block');
  for (const [v, t] of [['ads', 'Ads only'], ['ads-trackers', 'Ads and trackers']] as const) {
    const lab = el('label');
    const r = el('input');
    r.type = 'radio';
    r.name = 'adblock-mode';
    r.value = v;
    r.checked = a.mode === v;
    r.disabled = !a.enabled;
    r.addEventListener('change', () => void set('adblockMode', v));
    lab.append(r, document.createTextNode(t));
    mode.append(lab);
  }

  // Allowed sites
  const list = el('div', 'allowed');
  if (a.allowed.length === 0) {
    list.append(el('p', 'muted', 'No sites. Use the shield button in the toolbar to turn blocking off for a site.'));
  } else {
    const ul = el('ul', 'allowed-list');
    ul.setAttribute('aria-label', 'Sites where ads are allowed');
    for (const site of a.allowed) {
      const li = el('li');
      const remove = dangerButton('Remove');
      remove.setAttribute('aria-label', `Remove ${site}: block ads on it again`);
      remove.addEventListener('click', async () => {
        renderAdblock(box, await tb.invoke<AdblockInfo>('adblock:allow', { site, allowed: false }), isPrivate);
      });
      li.append(el('span', 'site', site), remove);
      ul.append(li);
    }
    list.append(ul);
  }
  const addRow = el('form', 'add-site');
  const input = el('input', 'field');
  input.placeholder = 'example.com';
  input.spellcheck = false;
  input.setAttribute('aria-label', 'Site to allow ads on');
  const add = iconButton('plus', 'Allow site');
  add.type = 'submit';
  const addStatus = el('div', 'status');
  addStatus.setAttribute('aria-live', 'polite');
  addRow.append(input, add);
  addRow.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!input.value.trim()) return;
    try {
      renderAdblock(box, await tb.invoke<AdblockInfo>('adblock:allow', { site: input.value.trim(), allowed: true }), isPrivate);
    } catch {
      addStatus.textContent = 'That is not a website address.';
    }
  });

  // Filter lists
  const lists = el('div', 'lists');
  const from = a.source === 'cache' ? 'downloaded update' : a.source === 'bundled' ? 'built into TreeBrower' : 'none';
  const line = el('p', '', `Filter lists from ${when(a.listsTime)} (${from}).`);
  lists.append(line);
  if (a.engine === 'error') {
    const p = el('p', 'warn');
    p.append(icon('warning'), el('span', '', 'The filter lists could not be loaded. Pages are not being filtered.'));
    lists.append(p);
  }
  if (a.cacheProblem) {
    const p = el('p', 'warn');
    p.append(icon('warning'), el('span', '', 'The saved filter lists were damaged or out of date, so the built-in lists are used until the next update.'));
    lists.append(p);
  }
  const upd = el('div', 'radio-group');
  const now = iconButton('reload', a.update === 'updating' ? 'Updating…' : 'Update now');
  now.disabled = a.update === 'updating' || !a.enabled;
  const updStatus = el('span', 'muted');
  updStatus.setAttribute('aria-live', 'polite');
  if (a.update === 'failed') {
    updStatus.replaceChildren(icon('warning'), el('span', '', ` Update failed; the current lists are kept. ${a.updateError ?? ''}`));
  } else if (a.update === 'updated') {
    updStatus.textContent = 'Updated.';
  } else if (a.lastAttempt) {
    updStatus.textContent = `Last checked ${when(a.lastAttempt)}.`;
  }
  now.addEventListener('click', async () => {
    now.disabled = true;
    now.lastElementChild!.textContent = 'Updating…';
    renderAdblock(box, await tb.invoke<AdblockInfo>('adblock:update'), isPrivate);
  });
  upd.append(now, updStatus);
  lists.append(upd);

  box.replaceChildren(
    setting('Ad blocker', 'Blocks ad scripts, frames, images and popups, and hides the empty spaces they leave.', onLabel),
    setting('What to block', 'Ads and trackers also blocks requests that follow you across sites.', mode),
    setting('Allowed sites', isPrivate
      ? 'Ads are not blocked on these sites or their subdomains. Sites you add here are saved, even in a private window.'
      : 'Ads are not blocked on these sites or their subdomains.', list),
    addRow,
    addStatus,
    setting('Filter lists', 'Updated automatically once a day in the background.', lists),
    status,
  );
}

async function load(): Promise<void> {
  render(await tb.invoke<SettingsData>('settings:get'));
}

// Refresh the ad blocker section when its state changes (update finished, shield used).
tb.on('adblock:changed', () => {
  const box = document.querySelector('#adblock > div');
  if (!box) return;
  void tb.invoke<AdblockInfo>('adblock:get').then((info) => {
    const cur = document.querySelector('#adblock > div');
    if (cur instanceof HTMLElement && !cur.contains(document.activeElement)) renderAdblock(cur, info, !!document.body.dataset.private);
  });
});

window.addEventListener('hashchange', () => document.querySelector(location.hash)?.scrollIntoView());
void load();

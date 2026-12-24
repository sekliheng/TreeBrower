// Settings: search engine, homepage, theme, download folder, tab sleeping, bookmarks bar,
// ad blocker, site permissions, clear browsing data and About.
import { tb, el, dangerButton, iconButton, icon, setTitleIcon, formatBytes } from './common.ts';
import { formatMemoryKB } from '../../shared/format.ts';
import type { AdblockInfo, Settings, SitePermission, UpdateInfo, UpdateInstallResult, UpdateProblem } from '../../shared/types.ts';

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
  const dlStatus = el('div', 'status');
  dlStatus.setAttribute('aria-live', 'polite');

  const maxActive = el('select', 'field');
  maxActive.setAttribute('aria-label', 'Downloads at the same time');
  for (let n = 1; n <= 10; n++) {
    const o = el('option', '', String(n));
    o.value = String(n);
    o.selected = n === s.downloadsMaxActive;
    maxActive.append(o);
  }
  maxActive.addEventListener('change', () => void save('downloadsMaxActive', Number(maxActive.value), dlStatus));

  const limit = el('select', 'field');
  limit.setAttribute('aria-label', 'Download speed limit');
  const limits = [0, 256, 512, 1024, 2048, 5120, 10240, 25600, 51200];
  if (!limits.includes(s.downloadSpeedLimit)) limits.push(s.downloadSpeedLimit);
  for (const kb of limits.sort((a, b) => a - b)) {
    const o = el('option', '', kb === 0 ? 'No limit' : `${formatBytes(kb * 1024)}/s`);
    o.value = String(kb);
    o.selected = kb === s.downloadSpeedLimit;
    limit.append(o);
  }
  limit.addEventListener('change', () => void save('downloadSpeedLimit', Number(limit.value), dlStatus));

  const sched = el('div', 'radio-group');
  const schedLab = el('label', 'check');
  const schedOn = el('input');
  schedOn.type = 'checkbox';
  schedOn.checked = s.downloadScheduleEnabled;
  schedLab.append(schedOn, document.createTextNode('From'));
  const time = (value: string, label: string): HTMLInputElement => {
    const t = el('input', 'field time');
    t.type = 'time';
    t.value = value;
    t.required = true;
    t.setAttribute('aria-label', label);
    return t;
  };
  const start = time(s.downloadScheduleStart, 'Queue start time');
  const stop = time(s.downloadScheduleStop, 'Queue stop time');
  const syncSched = (): void => {
    start.disabled = stop.disabled = !schedOn.checked;
  };
  syncSched();
  schedOn.addEventListener('change', () => {
    syncSched();
    void save('downloadScheduleEnabled', schedOn.checked, dlStatus);
  });
  start.addEventListener('change', () => start.value && void save('downloadScheduleStart', start.value, dlStatus));
  stop.addEventListener('change', () => stop.value && void save('downloadScheduleStop', stop.value, dlStatus));
  sched.append(schedLab, start, el('span', '', 'to'), stop);

  // Download button on videos, and the sites where it is hidden.
  const vidLabel = el('label', 'check');
  const vidCheck = el('input');
  vidCheck.type = 'checkbox';
  vidCheck.checked = s.showVideoButton;
  vidCheck.addEventListener('change', () => void save('showVideoButton', vidCheck.checked, dlStatus));
  vidLabel.append(vidCheck, document.createTextNode('Show'));
  const hiddenBox = el('div', 'allowed');
  const renderHidden = (sites: string[]): void => {
    if (sites.length === 0) {
      hiddenBox.replaceChildren(el('p', 'muted', 'None. Choose "Hide button on this site" in a video\'s download menu to add one.'));
      return;
    }
    const ul = el('ul', 'allowed-list');
    ul.setAttribute('aria-label', 'Sites where the video download button is hidden');
    for (const site of sites) {
      const li = el('li');
      const remove = el('button', 'btn', 'Show again');
      remove.setAttribute('aria-label', `Show the video download button on ${site} again`);
      remove.addEventListener('click', async () => renderHidden(await tb.invoke<string[]>('video:unhide', { site })));
      li.append(el('span', 'site', site), remove);
      ul.append(li);
    }
    hiddenBox.replaceChildren(ul);
  };
  void tb.invoke<string[]>('video:hidden').then(renderHidden);

  dl.id = 'downloads';
  dl.append(
    setting('Download folder', null, pathBox),
    setting('Downloads at the same time', 'Others wait in the queue.', maxActive),
    setting('Speed limit', 'For all downloads together. Each download can also have its own limit.', limit),
    setting('Schedule', 'Queued downloads run only in this time window, while TreeBrower is open. "Start now" skips it.', sched),
    setting('Download button on videos', 'Shown on videos that can be downloaded. Never on protected (DRM) or live videos, or on services whose terms forbid downloads.', vidLabel),
    setting('Video button hidden on', null, hiddenBox),
    dlStatus,
  );

  // Torrents
  const tor = card('Torrents', 'download', 'torrents');
  const torStatus = el('div', 'status');
  torStatus.setAttribute('aria-live', 'polite');
  const select = (label: string, options: [number | string, string][], value: number | string, key: keyof Settings, asNumber: boolean): HTMLSelectElement => {
    const sel = el('select', 'field');
    sel.setAttribute('aria-label', label);
    if (!options.some(([v]) => v === value)) options.push([value, typeof value === 'number' ? `${formatBytes(value * 1024)}/s` : String(value)]);
    for (const [v, t] of options) {
      const o = el('option', '', t);
      o.value = String(v);
      o.selected = v === value;
      sel.append(o);
    }
    sel.addEventListener('change', () => void save(key, asNumber ? Number(sel.value) : sel.value, torStatus));
    return sel;
  };
  const speedOptions = (none: string): [number, string][] => [[0, none], ...[128, 256, 512, 1024, 2048, 5120, 10240, 25600].map((kb): [number, string] => [kb, `${formatBytes(kb * 1024)}/s`])];
  const torMax = select('Torrents downloading at the same time', Array.from({ length: 10 }, (_x, i): [number, string] => [i + 1, String(i + 1)]), s.torrentMaxActive, 'torrentMaxActive', true);
  const torDown = select('Torrent download speed limit', speedOptions('No limit'), s.torrentDownloadLimit, 'torrentDownloadLimit', true);
  const torUp = select('Torrent upload speed limit', speedOptions('No limit'), s.torrentUploadLimit, 'torrentUploadLimit', true);
  const seedBox = el('div', 'radio-group');
  const seedMode = select('When a finished torrent stops uploading', [['ratio', 'At a ratio of'], ['finished', 'When it finishes downloading'], ['forever', 'Keep seeding until paused']], s.torrentSeedMode, 'torrentSeedMode', false);
  const ratio = el('input', 'field narrow');
  ratio.type = 'number';
  ratio.min = '0.1';
  ratio.max = '100';
  ratio.step = '0.1';
  ratio.value = (s.torrentSeedRatio / 100).toFixed(1);
  ratio.setAttribute('aria-label', 'Seeding ratio');
  ratio.disabled = s.torrentSeedMode !== 'ratio';
  seedMode.addEventListener('change', () => (ratio.disabled = seedMode.value !== 'ratio'));
  ratio.addEventListener('change', () => {
    const n = Math.round(Number(ratio.value) * 100);
    if (Number.isFinite(n) && n >= 10 && n <= 10_000) void save('torrentSeedRatio', n, torStatus);
    else torStatus.textContent = 'Choose a ratio from 0.1 to 100.';
  });
  seedBox.append(seedMode, ratio);
  const upnpLabel = el('label', 'check');
  const upnp = el('input');
  upnp.type = 'checkbox';
  upnp.checked = s.torrentUpnp;
  upnp.addEventListener('change', () => void save('torrentUpnp', upnp.checked, torStatus));
  upnpLabel.append(upnp, document.createTextNode('Use UPnP'));
  const magnetBox = el('div', 'radio-group');
  const magnetState = el('span', 'muted', '');
  const magnetBtn = el('button', 'btn', 'Make TreeBrower the magnet link app');
  magnetBtn.type = 'button';
  const showMagnet = (isDefault: boolean): void => {
    magnetState.textContent = isDefault ? 'TreeBrower opens magnet links.' : 'Another app, or none, opens magnet links.';
    magnetBtn.hidden = isDefault;
  };
  void tb.invoke<boolean>('torrents:magnet-app').then(showMagnet);
  magnetBtn.addEventListener('click', async () => {
    const ok = await tb.invoke<boolean>('torrents:make-magnet-app');
    showMagnet(ok);
    torStatus.textContent = ok ? 'Magnet links now open in TreeBrower.' : 'The system did not allow the change. You can choose the app for magnet links in the system settings.';
  });
  magnetBox.append(magnetState, magnetBtn);
  tor.append(
    setting('Torrents at the same time', 'Others wait in the queue. Seeding torrents do not count.', torMax),
    setting('Download speed limit', 'For all torrents together.', torDown),
    setting('Upload speed limit', 'For all torrents together. A limit keeps uploads from slowing down downloads and browsing.', torUp),
    setting('Stop seeding', 'Seeding uploads a finished torrent to others. A ratio of 1.0 uploads as much as was downloaded.', seedBox),
    setting('Port forwarding', 'Asks your router to forward the torrent port (UPnP), so more peers can connect.', upnpLabel),
    setting('Magnet links', 'TreeBrower never makes this change on its own.', magnetBox),
    el('p', 'muted', 'Torrents are not anonymous: other people in a torrent can see your IP address. Only download content you have the right to download and share.'),
    torStatus,
  );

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
  const memLabel = el('label', 'check');
  const memCheck = el('input');
  memCheck.type = 'checkbox';
  memCheck.checked = s.showTabMemory;
  memCheck.addEventListener('change', () => void save('showTabMemory', memCheck.checked, perfStatus));
  memLabel.append(memCheck, document.createTextNode('Show'));
  // Not a live region: the total changes every few seconds and must not be read out each time.
  const total = el('div', 'mem-total', '');
  const showTotal = (kb: unknown) => {
    if (typeof kb === 'number' && kb > 0) total.textContent = `TreeBrower is using ${formatMemoryKB(kb)} in total.`;
  };
  void tb.invoke<number>('settings:memory').then(showTotal);
  tb.on('memory:total', showTotal);
  perf.append(
    setting('Sleep background tabs', 'Frees the memory of tabs you have not used for a while. They reload when you click them. Pinned tabs and tabs playing audio, recording or downloading never sleep.', sleepSel),
    setting('Show memory usage on tabs', 'Each tab shows the memory its processes use. Tabs of the same site can share a process; the tooltip says when they do.', memLabel),
    total,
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

  // About and updates
  const about = card('About TreeBrower', 'info', 'about');
  const ab = el('div', 'about');
  const logo = el('img');
  logo.src = '/shared/logo-mark.svg';
  logo.alt = 'TreeBrower logo';
  const facts = el('div', 'about-text');
  facts.append(el('p', 'version', `TreeBrower ${d.versions.app}`));
  const dlist = el('dl');
  for (const [k, v] of [['Chromium', d.versions.chromium], ['Electron', d.versions.electron], ['Node.js', d.versions.node]]) {
    dlist.append(el('dt', '', k!), el('dd', '', v!));
  }
  facts.append(dlist);
  ab.append(logo, facts);
  const updBox = el('div', 'update');
  updBox.id = 'update';
  const autoLabel = el('label', 'check');
  const auto = el('input');
  auto.type = 'checkbox';
  auto.checked = s.autoCheckUpdates;
  const autoStatus = el('div', 'status');
  autoStatus.setAttribute('aria-live', 'polite');
  auto.addEventListener('change', () => void save('autoCheckUpdates', auto.checked, autoStatus));
  autoLabel.append(auto, document.createTextNode('Check automatically'));
  about.append(
    ab,
    updBox,
    setting('Updates', 'Once a day in the background. Nothing is downloaded until you choose to.', autoLabel),
    autoStatus,
  );
  void tb.invoke<UpdateInfo>('update:get').then((info) => renderUpdate(updBox, info));

  const page = [head, general, adblock, dl, tor, perf, perms];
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

// ------------------------------------------------------------------ updates

const PROBLEM_TITLE: Record<UpdateProblem, string> = {
  offline: 'Could not check for updates',
  'rate-limit': 'GitHub is not answering update checks right now',
  'bad-response': 'Unexpected answer from GitHub',
  'no-installer': 'No installer for this computer',
  download: 'The update could not be downloaded',
  verify: 'The update could not be verified',
  install: 'The installer could not be opened',
};

/** Running downloads that the install would stop, while the user decides. */
let installWarning = 0;

function action(label: string, name: string, primary = false): HTMLButtonElement {
  const b = el('button', primary ? 'btn primary' : 'btn', label);
  b.dataset.action = name;
  return b;
}

async function updateCall(box: HTMLElement, channel: string, payload?: unknown): Promise<void> {
  try {
    renderUpdate(box, await tb.invoke<UpdateInfo>(channel, payload));
  } catch {
    /* the page is closing */
  }
}

function renderUpdate(box: HTMLElement, u: UpdateInfo): void {
  // While downloading, only the progress changes: keep the Cancel button (and its focus).
  if (u.status === 'downloading' && box.dataset.status === 'downloading' && u.progress) {
    const bar = box.querySelector('progress');
    const text = box.querySelector('.progress-text');
    if (bar && text) {
      bar.max = u.progress.total;
      bar.value = u.progress.received;
      text.textContent = `${formatBytes(u.progress.received)} of ${formatBytes(u.progress.total)}`;
      return;
    }
  }
  const focused = box.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.action ?? '' : null;
  box.dataset.status = u.status;
  if (u.status !== 'ready') installWarning = 0;

  const status = el('p', 'update-status');
  status.setAttribute('role', 'status');
  const detail = el('div', 'update-detail');
  const actions = el('div', 'update-actions');
  const latest = u.latest;
  const when = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

  switch (u.status) {
    case 'idle':
      actions.append(action('Check for updates', 'check'));
      break;
    case 'checking': {
      status.textContent = 'Checking for updates…';
      const b = action('Checking…', 'check');
      b.disabled = true;
      actions.append(b);
      break;
    }
    case 'up-to-date':
      status.append(icon('info'), el('span', '', 'TreeBrower is up to date.'));
      if (u.lastCheck) detail.append(el('p', 'muted', `Last checked ${when(u.lastCheck)}.`));
      actions.append(action('Check for updates', 'check'));
      break;
    case 'available':
      if (!latest) break;
      status.append(icon('download'), el('span', '', `Version ${latest.version} is available.`));
      detail.append(el('p', 'muted', `You have ${u.current}.${latest.published ? ` Released ${new Date(latest.published).toLocaleDateString(undefined, { dateStyle: 'medium' })}.` : ''} Download size ${formatBytes(latest.size)}.`));
      if (latest.notes) {
        // Plain text only: textContent, never HTML.
        const notes = el('pre', 'notes', latest.notes);
        notes.tabIndex = 0;
        notes.setAttribute('aria-label', `Release notes for version ${latest.version}`);
        detail.append(notes);
      }
      if (u.dismissed) detail.append(el('p', 'muted', 'The reminder on the menu button is hidden for this version.'));
      actions.append(action('Download update', 'download', true));
      if (!u.dismissed) actions.append(action('Later', 'later'));
      break;
    case 'downloading': {
      if (!latest) break;
      status.textContent = `Downloading TreeBrower ${latest.version}…`;
      const bar = el('progress');
      bar.max = u.progress?.total || latest.size;
      bar.value = u.progress?.received ?? 0;
      bar.setAttribute('aria-label', 'Download progress');
      detail.append(bar, el('p', 'muted progress-text', `${formatBytes(u.progress?.received ?? 0)} of ${formatBytes(bar.max)}`));
      actions.append(action('Cancel', 'cancel'));
      break;
    }
    case 'ready': {
      if (!latest) break;
      status.append(icon('download'), el('span', '', `Version ${latest.version} is ready to install.`));
      detail.append(el('p', 'muted', 'The download was verified against the checksum GitHub publishes for it.'));
      if (u.platform === 'mac') {
        const steps = el('ol', 'steps');
        for (const t of [
          'Click Open installer. A Finder window with TreeBrower opens.',
          'Quit TreeBrower (TreeBrower menu, Quit TreeBrower). Your tabs are saved.',
          'Drag TreeBrower into the Applications folder and choose Replace.',
          'Open TreeBrower from Applications. If macOS asks whether to open an app downloaded from the internet, choose Open.',
        ]) steps.append(el('li', '', t));
        detail.append(steps);
      } else {
        detail.append(el('p', '', 'TreeBrower saves your tabs, closes, and starts the installer. Your tabs open again after the update.'));
      }
      if (installWarning > 0) {
        const warn = el('div', 'confirm');
        warn.append(
          icon('warning'),
          el('span', '', `${installWarning === 1 ? '1 download is' : `${installWarning} downloads are`} still running. ${u.platform === 'win' ? 'Installing now stops them.' : 'Quitting TreeBrower to replace it stops them.'}`),
          action('Wait', 'wait'),
          action(u.platform === 'win' ? 'Install anyway' : 'Open anyway', 'install-anyway', true),
        );
        detail.append(warn);
      }
      actions.append(action(u.platform === 'win' ? 'Restart and install' : 'Open installer', 'install', true));
      break;
    }
    case 'error': {
      const e = u.error;
      if (!e) break;
      status.classList.add('warn');
      status.append(icon('warning'), el('span', '', PROBLEM_TITLE[e.kind]));
      detail.append(el('p', '', e.message));
      const link = el('a', '', 'Open the releases page on GitHub');
      link.href = u.releasesUrl;
      link.dataset.action = 'releases';
      link.addEventListener('click', (ev) => {
        ev.preventDefault();
        tb.send('page:open', { url: u.releasesUrl, newTab: true });
      });
      detail.append(el('p', '', ''));
      detail.lastElementChild!.append(link);
      actions.append(action('Try again', 'retry'));
      break;
    }
  }

  actions.addEventListener('click', (ev) => void onUpdateAction(box, (ev.target as HTMLElement).closest('button')?.dataset.action));
  detail.addEventListener('click', (ev) => {
    const a = (ev.target as HTMLElement).closest('button')?.dataset.action;
    if (a === 'wait' || a === 'install-anyway') void onUpdateAction(box, a);
  });
  box.replaceChildren(status, detail, actions);
  if (focused !== null) {
    // Keep keyboard focus in the section: on the same control, or on its first button.
    const same = focused ? box.querySelector<HTMLElement>(`[data-action="${focused}"]`) : null;
    const target = same && !(same as HTMLButtonElement).disabled ? same : box.querySelector<HTMLElement>('button:not(:disabled), a');
    target?.focus();
  }
}

async function onUpdateAction(box: HTMLElement, name: string | undefined): Promise<void> {
  switch (name) {
    case 'check': return updateCall(box, 'update:check');
    case 'download': return updateCall(box, 'update:download');
    case 'cancel': return updateCall(box, 'update:cancel');
    case 'later': return updateCall(box, 'update:later');
    case 'retry': return updateCall(box, 'update:retry');
    case 'wait':
      installWarning = 0;
      return updateCall(box, 'update:get');
    case 'install':
    case 'install-anyway': {
      try {
        const r = await tb.invoke<UpdateInstallResult>('update:install', { confirmed: name === 'install-anyway' });
        installWarning = r.runningDownloads;
        renderUpdate(box, r.info);
      } catch {
        /* the app is quitting */
      }
      return;
    }
    default:
  }
}

tb.on('update:changed', () => {
  const box = document.getElementById('update');
  if (box) void updateCall(box, 'update:get');
});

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

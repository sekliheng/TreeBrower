// Overlay popups: address-bar suggestions, permission prompts, the bookmark editor, the ad
// blocker panel and the video download menu.
import { icon, type IconName } from '../shared/icons.ts';
import type { BookmarkEditPayload, OverlayPayload, PermissionPrompt, ShieldPayload, SuggestionsPayload, VideoMenuItem, VideoMenuPayload } from '../../shared/types.ts';

interface TbApi {
  send(channel: string, payload?: unknown): void;
  on(channel: string, cb: (data: unknown) => void): () => void;
}
const tb = (window as unknown as { tb: TbApi }).tb;
const card = document.getElementById('card')!;
const isMac = navigator.platform.toLowerCase().includes('mac');

const KIND_ICON: Record<string, IconName> = { search: 'search', url: 'globe', history: 'clock', bookmark: 'star' };

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function renderSuggestions(d: SuggestionsPayload): void {
  const list = el('div', 'suggestions');
  list.setAttribute('role', 'listbox');
  d.items.forEach((s, i) => {
    const row = el('div', `row${i === d.selected ? ' selected' : ''}`);
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(i === d.selected));
    const ic = el('span', 'ic');
    ic.append(icon(KIND_ICON[s.kind] ?? 'globe'));
    row.append(ic, el('span', 't', s.title));
    if (s.kind === 'history' || s.kind === 'bookmark') row.append(el('span', 'u', s.url));
    // mousedown, not click: the address bar must keep focus until the pick is sent.
    row.addEventListener('mousedown', (e) => {
      e.preventDefault();
      tb.send('omni:pick', { index: i, newTab: e.button === 1 || (isMac ? e.metaKey : e.ctrlKey) });
    });
    list.append(row);
  });
  card.replaceChildren(list);
}

function renderPermission(p: PermissionPrompt): void {
  const panel = el('div', 'panel');
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Permission request');
  const h = el('h2');
  h.append(icon('info'), el('span', '', 'Permission request'));
  const msg = el('p');
  msg.append(el('span', 'origin', p.origin), document.createTextNode(` wants to ${p.what}.`));
  const note = el('p', 'muted', 'Your choice is remembered for this site. You can change it in Settings.');
  const actions = el('div', 'actions');
  const block = el('button', 'btn', 'Block');
  const allow = el('button', 'btn primary', 'Allow');
  block.addEventListener('click', () => tb.send('perm:respond', { id: p.id, allow: false }));
  allow.addEventListener('click', () => tb.send('perm:respond', { id: p.id, allow: true }));
  actions.append(block, allow);
  panel.append(h, msg, note, actions);
  card.replaceChildren(panel);
}

function renderBookmark(b: BookmarkEditPayload): void {
  const panel = el('div', 'panel');
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Edit bookmark');
  const h = el('h2');
  h.append(icon('star'), el('span', '', 'Bookmark'));
  const nameL = el('label', '', 'Name');
  const name = el('input', 'field');
  name.value = b.title;
  name.maxLength = 1024;
  nameL.append(name);
  const urlL = el('label', '', 'Address');
  const url = el('input', 'field');
  url.value = b.url;
  url.spellcheck = false;
  urlL.append(url);
  const actions = el('div', 'actions');
  const remove = el('button', 'btn danger left');
  remove.append(icon('trash'), el('span', '', 'Remove bookmark'));
  const done = el('button', 'btn primary', 'Done');
  const save = () => tb.send('bookmark:save', { id: b.id, title: name.value, url: url.value.trim() });
  remove.addEventListener('click', () => tb.send('bookmark:remove', { id: b.id }));
  done.addEventListener('click', save);
  panel.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); save(); }
    if (e.key === 'Escape') { e.preventDefault(); tb.send('overlay:close'); }
  });
  actions.append(remove, done);
  panel.append(h, nameL, urlL, actions);
  card.replaceChildren(panel);
  requestAnimationFrame(() => { name.focus(); name.select(); });
}

// The ad blocker panel. Count updates arrive while it is open, so it is built once and
// then updated in place, keeping keyboard focus where it is.
let shieldUi: { root: HTMLElement; status: HTMLElement; sw: HTMLInputElement; swLabel: HTMLElement; note: HTMLElement; h: HTMLElement } | null = null;

function shieldStatus(p: ShieldPayload): string {
  switch (p.state) {
    case 'on': return p.blocked === 1 ? '1 ad or tracker blocked on this page.' : `${p.blocked} ads and trackers blocked on this page.`;
    case 'off-site': return 'Blocking is off for this site. Ads and trackers are allowed here.';
    case 'off': return 'The ad blocker is turned off for all sites. Turn it on in ad blocker settings.';
    case 'error': return 'The filter lists could not be loaded, so pages are not being filtered.';
    default: return '';
  }
}

function renderShield(p: ShieldPayload): void {
  if (!shieldUi || !card.contains(shieldUi.root)) {
    const root = el('div', 'panel shield-panel');
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', 'Ad blocker');
    const h = el('h2');
    const status = el('p', 'status');
    status.setAttribute('aria-live', 'polite');
    const row = el('label', 'switch-row');
    const swLabel = el('span');
    const sw = el('input');
    sw.type = 'checkbox';
    sw.setAttribute('role', 'switch');
    row.append(swLabel, sw);
    sw.addEventListener('change', () => tb.send('shield:set', { blocking: sw.checked }));
    const note = el('p', 'muted');
    const actions = el('div', 'actions');
    const settings = el('button', 'btn link left', 'Ad blocker settings');
    settings.addEventListener('click', () => tb.send('shield:settings'));
    const done = el('button', 'btn', 'Done');
    done.addEventListener('click', () => tb.send('overlay:close'));
    actions.append(settings, done);
    root.append(h, status, row, note, actions);
    root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); tb.send('overlay:close'); }
    });
    card.replaceChildren(root);
    shieldUi = { root, status, sw, swLabel, note, h };
    requestAnimationFrame(() => sw.focus());
  }
  const u = shieldUi;
  u.h.replaceChildren(icon(p.state === 'error' ? 'warning' : p.state === 'on' ? 'shield' : 'shield-off'), el('span', '', 'Ad blocker'));
  u.status.textContent = shieldStatus(p);
  u.swLabel.textContent = `Block ads and trackers on ${p.site ?? 'this site'}`;
  u.sw.checked = p.state === 'on' || p.state === 'error';
  u.sw.disabled = p.state === 'off' || p.state === 'error';
  u.note.textContent = p.private
    ? 'In a private window this choice is forgotten when you close it. Changing it reloads the page.'
    : 'Applies to all pages of this site. Changing it reloads the page.';
}

// The video download menu. Choices are buttons in one list: arrow keys move between them,
// Enter picks, Escape closes. Only tokens go back to main.
const PROBLEM: Record<string, string> = {
  protected: 'This video is protected (encrypted), so it cannot be downloaded.',
  live: 'This is a live stream that is still running. It can be downloaded once it has ended, if the site keeps it.',
  unsupported: 'TreeBrower cannot download this kind of video.',
  error: 'The video details could not be read. Try again in a moment.',
};

function sizeText(i: VideoMenuItem): string {
  if (!i.size) return '';
  const b = i.size;
  const n = b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e6 ? `${Math.round(b / 1e6)} MB` : `${Math.max(1, Math.round(b / 1e3))} KB`;
  return i.estimated ? `about ${n}` : n;
}

function renderVideo(p: VideoMenuPayload): void {
  const root = el('div', 'panel video-panel');
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', 'Download video');
  const h = el('h2');
  h.append(icon(p.state === 'blocked' ? 'video-off' : 'video'), el('span', '', 'Download video'));
  root.append(h);
  const buttons: HTMLButtonElement[] = [];
  if (p.state === 'loading') {
    const msg = el('p', 'muted', 'Checking the video…');
    msg.setAttribute('role', 'status');
    root.append(msg);
  } else if (p.state === 'blocked') {
    root.append(el('p', '', `${p.service ?? 'This site'} doesn't allow video downloads.`));
    root.append(el('p', 'muted', 'TreeBrower does not download videos from services whose terms forbid it.'));
  } else if (p.state === 'none' || p.groups.length === 0) {
    root.append(el('p', '', 'No downloadable video was found on this page.'));
  } else {
    root.append(el('p', 'video-title', p.title));
    if (p.uncertain) root.append(el('p', 'muted', 'TreeBrower found more than one video and cannot tell which one is playing. Pick one:'));
    const list = el('div', 'video-list');
    list.setAttribute('role', 'group');
    list.setAttribute('aria-label', 'Qualities');
    for (const g of p.groups) {
      if (g.name) list.append(el('div', 'video-group', g.name));
      if (g.problem) {
        const row = el('p', 'video-problem');
        row.append(icon('warning'), el('span', '', PROBLEM[g.problem] ?? PROBLEM.unsupported!));
        list.append(row);
        continue;
      }
      for (const i of g.items) {
        const b = el('button', 'video-item');
        b.type = 'button';
        b.append(el('span', 'q', i.label), el('span', 'f', i.format), el('span', 's', sizeText(i)));
        const size = sizeText(i);
        b.setAttribute('aria-label', `${g.name ? `${g.name}, ` : ''}${i.label}, ${i.format}${size ? `, ${size}` : ''}`);
        b.addEventListener('click', () => tb.send('video:choose', { token: i.token }));
        buttons.push(b);
        list.append(b);
      }
    }
    root.append(list);
  }
  const actions = el('div', 'actions');
  if (p.state !== 'blocked' && p.state !== 'loading') {
    const hide = el('button', 'btn link left', 'Hide button on this site');
    hide.addEventListener('click', () => tb.send('video:hide-site'));
    actions.append(hide);
  }
  const close = el('button', 'btn', 'Close');
  close.addEventListener('click', () => tb.send('overlay:close'));
  actions.append(close);
  root.append(actions);
  root.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); tb.send('overlay:close'); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0 || buttons.length === 0) return;
    e.preventDefault();
    buttons[(i + (e.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length]!.focus();
  });
  card.replaceChildren(root);
  requestAnimationFrame(() => (buttons[0] ?? close).focus());
}

tb.on('overlay:show', (data) => {
  const p = data as OverlayPayload;
  if (p.mode !== 'shield') shieldUi = null;
  if (p.mode === 'suggestions') renderSuggestions(p.data);
  else if (p.mode === 'permission') renderPermission(p.data);
  else if (p.mode === 'shield') renderShield(p.data);
  else if (p.mode === 'video') renderVideo(p.data);
  else renderBookmark(p.data);
  card.hidden = false;
});

tb.on('overlay:hide', () => {
  shieldUi = null;
  card.hidden = true;
  card.replaceChildren();
});


// Overlay popups: address-bar suggestions, permission prompts and the bookmark editor.
import { icon, type IconName } from '../shared/icons.ts';
import type { BookmarkEditPayload, OverlayPayload, PermissionPrompt, ShieldPayload, SuggestionsPayload } from '../../shared/types.ts';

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

tb.on('overlay:show', (data) => {
  const p = data as OverlayPayload;
  if (p.mode !== 'shield') shieldUi = null;
  if (p.mode === 'suggestions') renderSuggestions(p.data);
  else if (p.mode === 'permission') renderPermission(p.data);
  else if (p.mode === 'shield') renderShield(p.data);
  else renderBookmark(p.data);
  card.hidden = false;
});

tb.on('overlay:hide', () => {
  shieldUi = null;
  card.hidden = true;
  card.replaceChildren();
});


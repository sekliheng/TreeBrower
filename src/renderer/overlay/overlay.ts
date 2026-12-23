// Overlay popups: address-bar suggestions, permission prompts and the bookmark editor.
import { icon, type IconName } from '../shared/icons.ts';
import type { BookmarkEditPayload, OverlayPayload, PermissionPrompt, SuggestionsPayload } from '../../shared/types.ts';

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

tb.on('overlay:show', (data) => {
  const p = data as OverlayPayload;
  if (p.mode === 'suggestions') renderSuggestions(p.data);
  else if (p.mode === 'permission') renderPermission(p.data);
  else renderBookmark(p.data);
  card.hidden = false;
});

tb.on('overlay:hide', () => {
  card.hidden = true;
  card.replaceChildren();
});


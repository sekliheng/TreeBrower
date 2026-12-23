// Bookmarks: add, edit, remove, search.
import { tb, el, dangerButton, iconButton, favicon, host, openUrl, icon, VirtualList, setTitleIcon } from './common.ts';
import type { Bookmark } from '../../shared/types.ts';

const root = document.getElementById('root')!;
const head = el('div', 'page-head');
const h1 = el('h1', '', 'Bookmarks');
setTitleIcon(h1, 'star');
const search = el('div', 'search');
const q = el('input');
q.type = 'search';
q.placeholder = 'Search bookmarks';
q.setAttribute('aria-label', 'Search bookmarks');
search.append(icon('search'), q);
head.append(h1, search);

const form = el('form', 'add-form');
const nameIn = el('input', 'field');
nameIn.placeholder = 'Name';
nameIn.setAttribute('aria-label', 'Bookmark name');
const urlIn = el('input', 'field');
urlIn.placeholder = 'https://example.com';
urlIn.setAttribute('aria-label', 'Bookmark address');
urlIn.spellcheck = false;
const addBtn = iconButton('plus', 'Add bookmark', 'btn primary');
addBtn.type = 'submit';
form.append(nameIn, urlIn, addBtn);
const status = el('div', 'status');
status.setAttribute('aria-live', 'polite');

const wrap = el('div', 'list-wrap');
const scroller = el('div', 'scroller');
const empty = el('div', 'empty');
empty.hidden = true;
wrap.append(scroller, empty);
root.append(head, form, status, wrap);

let all: Bookmark[] = [];
let editingId: number | null = null;

function normalizeUrl(s: string): string | null {
  const t = s.trim();
  if (!t) return null;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(t) ? t : `https://${t}`);
    return ['http:', 'https:', 'file:'].includes(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}

const list = new VirtualList<Bookmark>(scroller, 44, (b) => {
  const item = el('div', 'item');
  if (editingId === b.id) {
    item.classList.add('editing');
    const n = el('input', 'field');
    n.value = b.title;
    n.setAttribute('aria-label', 'Name');
    const u = el('input', 'field');
    u.value = b.url;
    u.spellcheck = false;
    u.setAttribute('aria-label', 'Address');
    const save = el('button', 'btn primary', 'Save');
    const cancel = el('button', 'btn', 'Cancel');
    const doSave = async () => {
      const url = normalizeUrl(u.value);
      if (!url) {
        status.textContent = 'That address is not valid. Use an http or https address.';
        return;
      }
      await tb.invoke('bookmarks:update', { id: b.id, title: n.value, url });
      editingId = null;
      status.textContent = 'Bookmark saved.';
      await load();
    };
    save.addEventListener('click', doSave);
    cancel.addEventListener('click', () => { editingId = null; render(); });
    item.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void doSave();
      if (e.key === 'Escape') { editingId = null; render(); }
    });
    item.append(n, u, save, cancel);
    requestAnimationFrame(() => n.focus());
    return item;
  }
  const main = el('div', 'main');
  const a = el('a', 'title', b.title || b.url);
  a.href = b.url;
  a.title = b.url;
  a.addEventListener('click', (e) => { e.preventDefault(); openUrl(b.url, e); });
  a.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); openUrl(b.url, e); } });
  main.append(a, el('span', 'host', host(b.url)));
  const actions = el('div', 'actions');
  const edit = iconButton('edit', 'Edit');
  edit.addEventListener('click', () => { editingId = b.id; render(); });
  const del = dangerButton('Delete');
  del.setAttribute('aria-label', `Delete bookmark ${b.title || b.url}`);
  del.addEventListener('click', async () => {
    await tb.invoke('bookmarks:remove', { id: b.id });
    status.textContent = `Deleted “${b.title || b.url}”.`;
    await load();
  });
  actions.append(edit, del);
  item.append(favicon(b.favicon, b.url), main, actions);
  return item;
});

function render(): void {
  const t = q.value.trim().toLowerCase();
  const shown = t ? all.filter((b) => b.title.toLowerCase().includes(t) || b.url.toLowerCase().includes(t)) : all;
  list.setItems(shown);
  empty.hidden = shown.length > 0;
  scroller.hidden = shown.length === 0;
  empty.textContent = t ? 'No bookmarks match your search.' : 'No bookmarks yet. Add one above, or press the star in the address bar.';
}

async function load(): Promise<void> {
  all = await tb.invoke<Bookmark[]>('bookmarks:list');
  render();
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = normalizeUrl(urlIn.value);
  if (!url) {
    status.textContent = 'Enter a valid http or https address.';
    urlIn.focus();
    return;
  }
  await tb.invoke('bookmarks:add', { title: nameIn.value || url, url });
  nameIn.value = '';
  urlIn.value = '';
  status.textContent = 'Bookmark added.';
  await load();
});
q.addEventListener('input', render);
tb.on('bookmarks:changed', () => { if (editingId === null) void load(); });
void load();

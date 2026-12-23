// New tab page: the logo, a search box and the user's bookmarks. No network requests.
import { tb, el, favicon, openUrl, icon } from './common.ts';
import type { Bookmark } from '../../shared/types.ts';

document.body.classList.add('newtab');
const root = document.getElementById('root')!;
root.className = 'nt';

const logo = el('img', 'logo');
logo.src = '/shared/logo-mark.svg';
logo.alt = 'TreeBrower';

const form = el('form');
const box = el('div', 'search');
const input = el('input');
input.type = 'text';
input.spellcheck = false;
input.autocomplete = 'off';
input.setAttribute('aria-label', 'Search or enter address');
box.append(icon('search'), input);
form.append(box);
form.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = input.value.trim();
  if (text) tb.send('page:search', { text });
});

const tiles = el('div', 'tiles');
tiles.setAttribute('aria-label', 'Bookmarks');
root.append(logo, form, tiles);

function renderTiles(list: Bookmark[]): void {
  tiles.replaceChildren();
  if (list.length === 0) {
    tiles.append(el('p', 'hint', 'Bookmarks you add appear here.'));
    return;
  }
  for (const b of list) {
    const a = el('a', 'tile');
    a.href = b.url;
    a.title = `${b.title}\n${b.url}`;
    const fb = el('span', 'fav-box');
    fb.append(favicon(b.favicon, b.url));
    a.append(fb, el('span', '', b.title || b.url));
    a.addEventListener('click', (e) => {
      e.preventDefault();
      openUrl(b.url, e);
    });
    a.addEventListener('auxclick', (e) => {
      if (e.button === 1) {
        e.preventDefault();
        openUrl(b.url, e);
      }
    });
    tiles.append(a);
  }
}

async function load(): Promise<void> {
  const d = await tb.invoke<{ bookmarks: Bookmark[]; engine: string }>('newtab:data');
  input.placeholder = `Search ${d.engine} or type an address`;
  renderTiles(d.bookmarks);
}
tb.on('bookmarks:changed', () => void load());
void load();

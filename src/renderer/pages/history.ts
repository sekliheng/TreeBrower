// History: list by date, search, delete one entry, clear by time range.
import { tb, el, dangerButton, host, openUrl, icon, dayLabel, timeLabel, VirtualList, setTitleIcon } from './common.ts';
import type { HistoryRow } from '../../shared/types.ts';

type Row = { kind: 'day'; label: string } | { kind: 'item'; row: HistoryRow };

const root = document.getElementById('root')!;
const head = el('div', 'page-head');
const h1 = el('h1', '', 'History');
setTitleIcon(h1, 'clock');
const search = el('div', 'search');
const q = el('input');
q.type = 'search';
q.placeholder = 'Search history';
q.setAttribute('aria-label', 'Search history');
search.append(icon('search'), q);
head.append(h1, search);

const bar = el('div', 'toolbar-row');
const range = el('select', 'field');
range.setAttribute('aria-label', 'Time range to clear');
for (const [v, t] of [['hour', 'Last hour'], ['day', 'Last 24 hours'], ['week', 'Last 7 days'], ['month', 'Last 4 weeks'], ['all', 'All time']]) {
  const o = el('option', '', t);
  o.value = v!;
  range.append(o);
}
const clearBtn = dangerButton('Clear history…');
bar.append(range, clearBtn);
const confirmBox = el('div', 'confirm');
confirmBox.hidden = true;

const wrap = el('div', 'list-wrap');
const scroller = el('div', 'scroller');
scroller.setAttribute('role', 'list');
const empty = el('div', 'empty');
empty.hidden = true;
wrap.append(scroller, empty);
root.append(head, bar, confirmBox, wrap);

let rows: HistoryRow[] = [];
let done = false;
let loading = false;
let generation = 0;

const list = new VirtualList<Row>(scroller, 40, (r) => {
  if (r.kind === 'day') {
    const d = el('div', 'day', r.label);
    d.setAttribute('role', 'heading');
    return d;
  }
  const h = r.row;
  const item = el('div', 'item');
  item.setAttribute('role', 'listitem');
  const time = el('span', 'time', timeLabel(h.visitTime));
  const fav = el('span', 'fav');
  fav.append(icon('globe'));
  const main = el('div', 'main');
  const a = el('a', 'title', h.title || h.url);
  a.href = h.url;
  a.title = h.url;
  a.addEventListener('click', (e) => { e.preventDefault(); openUrl(h.url, e); });
  a.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); openUrl(h.url, e); } });
  main.append(a, el('span', 'host', host(h.url)));
  const actions = el('div', 'actions');
  const del = dangerButton('Delete');
  del.setAttribute('aria-label', `Delete ${h.title || h.url} from history`);
  del.addEventListener('click', async () => {
    await tb.invoke('history:delete', { id: h.id });
    rows = rows.filter((x) => x.id !== h.id);
    rebuild();
  });
  actions.append(del);
  item.append(time, fav, main, actions);
  return item;
});
list.onNearEnd = () => void more();

function rebuild(): void {
  const out: Row[] = [];
  let lastDay = '';
  for (const r of rows) {
    const d = dayLabel(r.visitTime);
    if (d !== lastDay) {
      out.push({ kind: 'day', label: d });
      lastDay = d;
    }
    out.push({ kind: 'item', row: r });
  }
  list.setItems(out);
  empty.hidden = rows.length > 0;
  scroller.hidden = rows.length === 0;
  empty.textContent = q.value.trim() ? 'No history matches your search.' : 'Pages you visit appear here.';
}

async function more(): Promise<void> {
  if (loading || done) return;
  loading = true;
  const gen = generation;
  const before = rows.length ? rows[rows.length - 1]!.visitTime : undefined;
  const page = await tb.invoke<HistoryRow[]>('history:query', { text: q.value.trim() || undefined, before, limit: 200 });
  loading = false;
  if (gen !== generation) return;
  if (page.length < 200) done = true;
  rows = rows.concat(page);
  rebuild();
}

function reset(): void {
  generation++;
  rows = [];
  done = false;
  loading = false;
  void more();
}

let timer: ReturnType<typeof setTimeout> | null = null;
q.addEventListener('input', () => {
  if (timer) clearTimeout(timer);
  timer = setTimeout(reset, 150);
});

clearBtn.addEventListener('click', () => {
  const label = range.options[range.selectedIndex]!.text.toLowerCase();
  confirmBox.replaceChildren();
  const msg = el('span', '', `Permanently delete your browsing history from ${label === 'all time' ? 'all time' : `the ${label}`}? This cannot be undone.`);
  const cancel = el('button', 'btn', 'Cancel');
  const ok = dangerButton('Delete history');
  cancel.addEventListener('click', () => { confirmBox.hidden = true; });
  ok.addEventListener('click', async () => {
    await tb.invoke('history:clear', { range: range.value });
    confirmBox.hidden = true;
    reset();
  });
  confirmBox.append(icon('warning'), msg, cancel, ok);
  confirmBox.hidden = false;
});

reset();

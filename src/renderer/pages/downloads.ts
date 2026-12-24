// Downloads: progress, speed, time left, pause, resume, retry, cancel, open, show in folder.
import { tb, el, dangerButton, iconButton, formatBytes, host, icon, setTitleIcon, VirtualList } from './common.ts';
import { formatSpeed, formatTimeLeft } from '../../shared/format.ts';
import type { DownloadProblem, DownloadRow } from '../../shared/types.ts';

const PROBLEM_TEXT: Record<DownloadProblem, string> = {
  'no-space': 'Failed – not enough disk space. Free some space, then retry.',
  'no-folder': 'Failed – the download folder is missing. Check it in Settings, then retry.',
  network: 'Failed – network or server problem',
  expired: 'Failed – the download link has expired. Start the download again from its page.',
  server: 'Failed – the server stopped sending the file',
};

type Row = DownloadRow & { exists: boolean };

const root = document.getElementById('root')!;
const head = el('div', 'page-head');
const h1 = el('h1', '', 'Downloads');
setTitleIcon(h1, 'download');
const clear = dangerButton('Clear list');
clear.title = 'Remove finished downloads from this list. Files stay on disk.';
head.append(h1, clear);
const wrap = el('div', 'list-wrap');
const scroller = el('div', 'scroller');
wrap.append(scroller);
const empty = el('div', 'empty', 'Files you download appear here.');
root.append(head, wrap, empty);

function action(id: number, a: string): void {
  void tb.invoke('downloads:action', { id, action: a }).then(load);
}

function rowEl(d: Row): HTMLElement {
  const item = el('div', 'dl');
  const ficon = el('span', 'ficon');
  ficon.append(icon('file'));
  const info = el('div', 'info');
  const name = el('span', `name${d.state === 'completed' && !d.exists ? ' gone' : ''}`, d.filename);
  name.title = d.path;
  const meta = el('span', 'meta');
  const actions = el('div', 'actions');

  switch (d.state) {
    case 'progressing':
    case 'paused': {
      const pct = d.total > 0 ? Math.floor((d.received / d.total) * 100) : null;
      const parts = [`${d.state === 'paused' ? 'Paused – ' : ''}${formatBytes(d.received)}${d.total > 0 ? ` of ${formatBytes(d.total)} (${pct}%)` : ''}`];
      if (d.state === 'progressing' && d.speed > 0) {
        parts.push(formatSpeed(d.speed));
        const left = d.total > 0 ? formatTimeLeft(d.total - d.received, d.speed) : null;
        if (left) parts.push(left);
      }
      if (d.notice === 'restarted') parts.push('Started over: the website could not continue the earlier download');
      parts.push(host(d.url));
      meta.textContent = parts.join(' · ');
      const bar = el('progress');
      bar.max = 1;
      if (d.total > 0) bar.value = d.received / d.total;
      else bar.removeAttribute('value');
      info.append(name, bar, meta);
      if (d.state === 'paused') {
        const r = iconButton('play', 'Resume');
        r.addEventListener('click', () => action(d.id, 'resume'));
        actions.append(r);
      } else {
        const p = iconButton('pause', 'Pause');
        p.addEventListener('click', () => action(d.id, 'pause'));
        actions.append(p);
      }
      const c = iconButton('stop', 'Cancel');
      c.addEventListener('click', () => action(d.id, 'cancel'));
      actions.append(c);
      break;
    }
    case 'completed': {
      meta.textContent = d.exists ? `${formatBytes(d.total || d.received)} · ${host(d.url)}` : 'File deleted or moved';
      info.append(name, meta);
      if (d.notice === 'folder-fallback' && d.exists) {
        const note = el('span', 'meta', 'Saved to your Downloads folder: the chosen folder could not be used.');
        info.append(note);
      }
      if (d.exists) {
        const o = iconButton('open', 'Open');
        o.addEventListener('click', () => action(d.id, 'open'));
        const s = iconButton('folder', 'Show in folder');
        s.addEventListener('click', () => action(d.id, 'show'));
        actions.append(o, s);
      }
      break;
    }
    case 'cancelled':
    case 'interrupted': {
      meta.className = 'meta problem';
      const why = d.state === 'cancelled' ? 'Cancelled' : PROBLEM_TEXT[d.problem ?? 'network'];
      meta.append(icon('warning'), document.createTextNode(`${why}${d.received > 0 && d.state === 'interrupted' ? ` · ${formatBytes(d.received)}${d.total > 0 ? ` of ${formatBytes(d.total)}` : ''}` : ''}`));
      info.append(name, meta);
      if (d.state === 'interrupted' && d.canResume) {
        const r = iconButton('play', 'Resume');
        r.addEventListener('click', () => action(d.id, 'resume'));
        actions.append(r);
      } else {
        const r = iconButton('reload', 'Retry');
        r.addEventListener('click', () => action(d.id, 'retry'));
        actions.append(r);
      }
      break;
    }
  }
  if (d.state !== 'progressing' && d.state !== 'paused') {
    const rm = dangerButton('Remove');
    rm.title = 'Remove from list. The file is not deleted.';
    rm.addEventListener('click', () => action(d.id, 'remove'));
    actions.append(rm);
  }
  item.append(ficon, info, actions);
  return item;
}

const list = new VirtualList<Row>(scroller, 72, rowEl);
async function load(): Promise<void> {
  const rows = await tb.invoke<Row[]>('downloads:list');
  list.setItems(rows);
  wrap.hidden = rows.length === 0;
  empty.hidden = rows.length > 0;
}

clear.addEventListener('click', () => void tb.invoke('downloads:clear').then(load));
tb.on('downloads:changed', () => void load());
void load();

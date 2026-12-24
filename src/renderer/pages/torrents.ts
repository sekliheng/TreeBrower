// Downloads page, Torrents tab: the list, adding a magnet link or .torrent file, and the
// dialog that shows a torrent's files before anything downloads.
import { tb, el, dangerButton, iconButton, formatBytes, icon, VirtualList } from './common.ts';
import { formatSpeed, formatTimeLeft } from '../../shared/format.ts';
import type { IconName } from '../shared/icons.ts';
import type { TorrentPreview, TorrentPreviewFile, TorrentProblem, TorrentRow, TorrentsInfo } from '../../shared/types.ts';

const PROBLEM_TEXT: Record<TorrentProblem, string> = {
  'no-space': 'Stopped – not enough disk space. Free some space, then retry.',
  'no-folder': 'Stopped – the folder is missing. Retry to create it again.',
  'no-peers': 'No peers found yet – still looking',
  helper: 'Stopped – the torrent helper stopped working. Retry to start it again.',
  error: 'Stopped – the torrent could not be written. Retry, or remove it.',
};

const NOTICE = 'Before you use torrents: other people in a torrent can see your IP address. While a torrent downloads, and after it finishes, TreeBrower also uploads its pieces to others. Only download content you have the right to download and share.';

export interface TorrentsTabHooks {
  setCount(active: number): void;
  /** Where dialogs go (outside the panel, so they cover the page). */
  root: HTMLElement;
}

export interface TorrentsTab {
  load(): Promise<void>;
  shown(): void;
}

export function buildTorrentsTab(panel: HTMLElement, hooks: TorrentsTabHooks): TorrentsTab {
  let info: TorrentsInfo | null = null;

  const notice = el('div', 'note');
  const noticeText = el('span', '', NOTICE);
  const noticeOk = el('button', 'btn', 'I understand');
  noticeOk.type = 'button';
  noticeOk.addEventListener('click', () => void tb.invoke('torrents:notice-seen').then(load));
  notice.append(icon('info'), noticeText, noticeOk);
  notice.hidden = true;

  const privateNote = el('p', 'note');
  privateNote.append(icon('warning'), el('span', '', 'Private window: torrents are not anonymous. Other people in a torrent still see your IP address. Torrents added here are forgotten when the last private window closes; the files stay on disk.'));
  privateNote.hidden = true;

  const helperNote = el('div', 'note');
  helperNote.setAttribute('role', 'alert');
  helperNote.hidden = true;

  // Adding: a magnet link, a .torrent file from disk, or one dropped on the tab.
  const addRow = el('form', 'toolbar-row add-form');
  const magnetInput = el('input', 'field');
  magnetInput.type = 'text';
  magnetInput.placeholder = 'Paste a magnet link (magnet:?xt=…)';
  magnetInput.spellcheck = false;
  magnetInput.setAttribute('aria-label', 'Magnet link');
  const addBtn = iconButton('plus', 'Add');
  addBtn.type = 'submit';
  const fileBtn = iconButton('folder', 'Open .torrent file…');
  fileBtn.type = 'button';
  addRow.append(magnetInput, addBtn, fileBtn);
  const status = el('span', 'status');
  status.setAttribute('aria-live', 'polite');
  addRow.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = magnetInput.value.trim();
    if (!text) return;
    if (!/^magnet:\?/i.test(text)) {
      status.textContent = 'That is not a magnet link. Magnet links start with "magnet:?".';
      return;
    }
    void tb.invoke<boolean>('torrents:add-magnet', { text }).then(
      (ok) => {
        status.textContent = ok ? 'Getting the list of files…' : 'That magnet link is not valid.';
        if (ok) magnetInput.value = '';
        void load();
      },
      () => (status.textContent = 'That magnet link is not valid.'),
    );
  });
  fileBtn.addEventListener('click', () => {
    void tb.invoke<boolean>('torrents:pick-file').then(() => load());
  });

  const dropHint = el('p', 'hint', 'You can also drop a .torrent file on this page.');

  // Torrents waiting for a file list or for a choice.
  const pendingList = el('ul', 'pending-list');
  pendingList.setAttribute('aria-label', 'Torrents being opened');

  const wrap = el('div', 'list-wrap');
  const scroller = el('div', 'scroller dl-scroller');
  scroller.tabIndex = -1;
  scroller.setAttribute('role', 'region');
  scroller.setAttribute('aria-label', 'Torrent list');
  wrap.append(scroller);
  const empty = el('div', 'empty', 'Torrents you add appear here. Paste a magnet link, open a .torrent file, or drop one on this page.');

  panel.append(notice, privateNote, helperNote, addRow, status, dropHint, pendingList, wrap, empty);

  // Drop a .torrent file: its bytes go to TreeBrower, never a path.
  panel.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    panel.classList.add('dropping');
  });
  panel.addEventListener('dragleave', (e) => {
    if (e.target === panel) panel.classList.remove('dropping');
  });
  panel.addEventListener('drop', (e) => {
    e.preventDefault();
    panel.classList.remove('dropping');
    const files = [...(e.dataTransfer?.files ?? [])].slice(0, 5);
    for (const f of files) {
      if (!/\.torrent$/i.test(f.name)) {
        status.textContent = `${f.name} is not a .torrent file.`;
        continue;
      }
      if (f.size > 10 * 1024 * 1024) {
        status.textContent = `${f.name} is larger than 10 MB, too large for a torrent file.`;
        continue;
      }
      void f.arrayBuffer().then((buf) => tb.invoke('torrents:open-bytes', { name: f.name, bytes: new Uint8Array(buf) })).then(
        () => load(),
        () => (status.textContent = `${f.name} could not be opened.`),
      );
    }
  });

  function act(id: number, a: string): void {
    void tb.invoke('torrents:action', { id, action: a }).then(load);
  }

  function button(name: IconName, label: string, a: string, id: number): HTMLButtonElement {
    const b = iconButton(name, label);
    b.dataset.fk = `t${id}:${a}`;
    b.addEventListener('click', () => act(id, a));
    return b;
  }

  function ratio(t: TorrentRow): string {
    return t.size > 0 ? (t.uploaded / t.size).toFixed(2) : '0.00';
  }

  function rowEl(t: TorrentRow): HTMLElement {
    const item = el('div', 'dl');
    const ficon = el('span', 'ficon');
    ficon.append(icon('download'));
    const infoEl = el('div', 'info');
    const name = el('span', 'name', t.name);
    name.title = t.folder;
    const meta = el('span', 'meta');
    const actions = el('div', 'actions');
    const pct = t.size > 0 ? Math.floor((t.done / t.size) * 100) : 0;
    const amount = `${formatBytes(t.done)} of ${formatBytes(t.size)} (${pct}%)`;
    const parts: string[] = [];
    const problem = t.problem && t.problem !== 'no-peers' ? t.problem : null;
    switch (t.state) {
      case 'queued':
        parts.push('Waiting in the queue', amount);
        break;
      case 'downloading':
        parts.push(amount);
        if (t.downSpeed > 0) parts.push(`↓ ${formatSpeed(t.downSpeed)}`);
        if (t.upSpeed > 0) parts.push(`↑ ${formatSpeed(t.upSpeed)}`);
        parts.push(`${t.peers} ${t.peers === 1 ? 'peer' : 'peers'}`);
        {
          const left = t.eta >= 0 ? formatTimeLeft(t.size - t.done, t.downSpeed) : null;
          if (left) parts.push(left);
        }
        break;
      case 'seeding':
        parts.push(`Seeding – ${formatBytes(t.size)}`, `↑ ${formatSpeed(t.upSpeed)}`, `${t.peers} ${t.peers === 1 ? 'peer' : 'peers'}`, `ratio ${ratio(t)}`);
        break;
      case 'paused':
        parts.push(`Paused – ${amount}`);
        break;
      case 'finished':
        parts.push(`Finished – ${formatBytes(t.size)}`, `ratio ${ratio(t)}`);
        break;
      case 'error':
        break;
    }
    if (t.selected < t.files) parts.push(`${t.selected} of ${t.files} files`);
    if (t.privateTorrent) parts.push('private torrent');
    if (problem || t.state === 'error') {
      meta.className = 'meta problem';
      meta.append(icon('warning'), document.createTextNode([PROBLEM_TEXT[problem ?? 'error'], ...parts].join(' · ')));
    } else if (t.problem === 'no-peers') {
      meta.textContent = [...parts, PROBLEM_TEXT['no-peers']].join(' · ');
    } else {
      meta.textContent = parts.join(' · ');
    }
    const bar = el('progress');
    bar.max = 1;
    bar.value = t.size > 0 ? t.done / t.size : 0;
    bar.setAttribute('aria-label', `${t.name} progress, ${pct}%`);
    infoEl.append(name, bar, meta);

    if (t.state === 'downloading' || t.state === 'seeding' || t.state === 'queued') actions.append(button('pause', 'Pause', 'pause', t.id));
    if (t.state === 'paused') actions.append(button('play', 'Resume', 'resume', t.id));
    if (t.state === 'error' || problem === 'helper') actions.append(button('reload', 'Retry', 'retry', t.id));
    actions.append(button('folder', 'Show in folder', 'show', t.id));
    const rm = dangerButton('Remove');
    rm.title = 'Remove from the list. The files stay on disk.';
    rm.dataset.fk = `t${t.id}:remove`;
    rm.addEventListener('click', () => act(t.id, 'remove'));
    const del = dangerButton('Delete files');
    del.title = 'Remove from the list and delete the downloaded files';
    del.dataset.fk = `t${t.id}:delete`;
    del.addEventListener('click', () => confirmDelete(t));
    actions.append(rm, del);
    item.append(ficon, infoEl, actions);
    return item;
  }

  const list = new VirtualList<TorrentRow>(scroller, 72, rowEl);

  // ---------------------------------------------------------------- delete confirmation

  const confirmDialog = el('dialog', 'details delete-torrent');
  confirmDialog.setAttribute('aria-labelledby', 'tconfirm-title');
  const cTitle = el('h2', '', 'Delete downloaded files?');
  cTitle.id = 'tconfirm-title';
  const cHead = el('div', 'details-head');
  cHead.append(cTitle);
  const cBody = el('div', 'details-body');
  const cText = el('p', 'confirm-text');
  const cButtons = el('div', 'dialog-buttons');
  const cCancel = el('button', 'btn', 'Cancel');
  cCancel.type = 'button';
  const cDelete = dangerButton('Delete files');
  cButtons.append(cCancel, cDelete);
  cBody.append(cText, cButtons);
  confirmDialog.append(cHead, cBody);
  hooks.root.append(confirmDialog);
  let confirmId: number | null = null;
  let confirmReturn = '';
  function closeConfirm(): void {
    if (confirmDialog.open) confirmDialog.close();
    if (confirmId === null) return;
    confirmId = null;
    if (!list.focusKey(confirmReturn)) scroller.focus();
  }
  function confirmDelete(t: TorrentRow): void {
    confirmId = t.id;
    confirmReturn = `t${t.id}:delete`;
    cText.textContent = '';
    cText.append(icon('warning'), document.createTextNode(` "${t.name}" is removed from the list and its ${t.selected === 1 ? 'file is' : `${t.selected} files are`} deleted from ${t.folder}. This cannot be undone.`));
    confirmDialog.showModal();
    cCancel.focus();
  }
  cCancel.addEventListener('click', closeConfirm);
  confirmDialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    closeConfirm();
  });
  cDelete.addEventListener('click', () => {
    const id = confirmId;
    closeConfirm();
    if (id !== null) act(id, 'delete');
  });

  // ---------------------------------------------------------------- add dialog

  const addDialog = el('dialog', 'details add-torrent');
  addDialog.setAttribute('aria-labelledby', 'tadd-title');
  const aTitle = el('h2', '');
  aTitle.id = 'tadd-title';
  const aHead = el('div', 'details-head');
  aHead.append(aTitle);
  const aBody = el('div', 'details-body');
  const aFacts = el('dl', 'facts');
  const aFolderRow = el('div', 'folder-row');
  const aFolder = el('span', 'folder-path');
  const aChange = el('button', 'btn', 'Change…');
  aChange.type = 'button';
  aFolderRow.append(aFolder, aChange);
  const aWarn = el('p', 'note');
  aWarn.setAttribute('role', 'alert');
  const aNotice = el('p', 'note');
  aNotice.append(icon('info'), el('span', '', NOTICE));
  const aPrivate = el('p', 'note');
  aPrivate.append(icon('info'), el('span', '', 'This is a private torrent: TreeBrower finds peers only through its trackers (no DHT, peer exchange or local discovery).'));
  const aFilesHead = el('div', 'files-head');
  const aAll = el('button', 'btn', 'Select all');
  aAll.type = 'button';
  const aNone = el('button', 'btn', 'Select none');
  aNone.type = 'button';
  const aCount = el('span', 'status');
  aCount.setAttribute('aria-live', 'polite');
  aFilesHead.append(el('h3', '', 'Files'), aAll, aNone, aCount);
  const aFiles = el('div', 'scroller file-scroller');
  aFiles.setAttribute('role', 'group');
  aFiles.setAttribute('aria-label', 'Files to download');
  const aButtons = el('div', 'dialog-buttons');
  const aCancel = el('button', 'btn', 'Cancel');
  aCancel.type = 'button';
  const aStart = el('button', 'btn primary', 'Download');
  aStart.type = 'button';
  aButtons.append(aCancel, aStart);
  aBody.append(aFacts, aFolderRow, aWarn, aPrivate, aNotice, aFilesHead, aFiles, aButtons);
  addDialog.append(aHead, aBody);
  hooks.root.append(addDialog);

  let preview: TorrentPreview | null = null;
  const chosen = new Set<number>();
  const fileList = new VirtualList<TorrentPreviewFile>(aFiles, 30, (f) => {
    const label = el('label', 'file-row');
    const box = el('input');
    box.type = 'checkbox';
    box.checked = chosen.has(f.index);
    box.dataset.fk = `f${f.index}`;
    box.addEventListener('change', () => {
      if (box.checked) chosen.add(f.index);
      else chosen.delete(f.index);
      updateChoice();
    });
    const name = el('span', 'file-name', f.path);
    name.title = f.path;
    label.append(box, name, el('span', 'file-size', formatBytes(f.length)));
    return label;
  });

  function fact(term: string, value: string): void {
    aFacts.append(el('dt', '', term), el('dd', '', value));
  }

  function updateChoice(): void {
    if (!preview) return;
    const size = preview.files.filter((f) => chosen.has(f.index)).reduce((s, f) => s + f.length, 0);
    aCount.textContent = `${chosen.size} of ${preview.files.length} files, ${formatBytes(size)}`;
    const tooBig = preview.free >= 0 && size > preview.free;
    aWarn.textContent = '';
    if (preview.problem) aWarn.append(icon('warning'), document.createTextNode(` ${preview.problem}`));
    else if (tooBig) aWarn.append(icon('warning'), document.createTextNode(` Not enough free space: the chosen files need ${formatBytes(size)}, and ${formatBytes(preview.free)} is free.`));
    aWarn.hidden = !preview.problem && !tooBig;
    aStart.disabled = chosen.size === 0 || !!preview.problem;
    aStart.textContent = info && !info.noticeSeen ? 'I understand, download' : 'Download';
  }

  function fillPreview(p: TorrentPreview, fresh: boolean): void {
    const sameTorrent = preview?.token === p.token;
    preview = p;
    if (fresh || !sameTorrent) {
      chosen.clear();
      for (const f of p.files) chosen.add(f.index);
    }
    aTitle.textContent = p.name;
    aFacts.textContent = '';
    fact('Total size', `${formatBytes(p.size)} in ${p.files.length} ${p.files.length === 1 ? 'file' : 'files'}`);
    fact('Free space', p.free >= 0 ? formatBytes(p.free) : 'Unknown');
    aFolder.textContent = `Save in: ${p.folder}`;
    aFolder.title = p.folder;
    aPrivate.hidden = !p.privateTorrent;
    aNotice.hidden = !!info?.noticeSeen;
    fileList.setItems(p.files);
    updateChoice();
  }

  let returnFocus: HTMLElement | null = null;
  function openAdd(p: TorrentPreview): void {
    returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    fillPreview(p, true);
    addDialog.showModal();
    aStart.focus();
  }
  function closeAdd(): void {
    if (addDialog.open) addDialog.close();
    preview = null;
    if (returnFocus && returnFocus.isConnected) returnFocus.focus();
    else scroller.focus();
    returnFocus = null;
  }
  aAll.addEventListener('click', () => {
    if (!preview) return;
    for (const f of preview.files) chosen.add(f.index);
    fileList.setItems(preview.files);
    updateChoice();
  });
  aNone.addEventListener('click', () => {
    if (!preview) return;
    chosen.clear();
    fileList.setItems(preview.files);
    updateChoice();
  });
  aChange.addEventListener('click', () => {
    if (preview) void tb.invoke('torrents:pick-folder', { token: preview.token }).then(load);
  });
  aCancel.addEventListener('click', () => {
    const p = preview;
    closeAdd();
    if (p) void tb.invoke('torrents:dismiss', { token: p.token }).then(load);
  });
  addDialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    aCancel.click();
  });
  aStart.addEventListener('click', () => {
    const p = preview;
    if (!p || chosen.size === 0) return;
    const files = [...chosen].sort((a, b) => a - b);
    const seen = info?.noticeSeen ? Promise.resolve() : tb.invoke('torrents:notice-seen');
    void seen
      .then(() => tb.invoke<boolean>('torrents:confirm', { token: p.token, files }))
      .then((ok) => {
        closeAdd();
        status.textContent = ok ? `${p.name} added.` : `${p.name} could not be added.`;
        void load();
      });
  });

  // ---------------------------------------------------------------- render

  function renderPending(): void {
    pendingList.textContent = '';
    for (const p of info?.pending ?? []) {
      if (p.state === 'ready') continue;
      const li = el('li', `pending ${p.state}`);
      if (p.state === 'resolving') {
        li.append(el('span', 'spinner'), el('span', 'pending-text', `Getting the list of files for ${p.label}…`));
      } else {
        li.append(icon('warning'), el('span', 'pending-text', p.error ?? `${p.label} could not be opened.`));
      }
      const b = el('button', 'btn', p.state === 'resolving' ? 'Cancel' : 'Dismiss');
      b.type = 'button';
      b.addEventListener('click', () => void tb.invoke('torrents:dismiss', { token: p.token }).then(load));
      li.append(b);
      pendingList.append(li);
    }
    pendingList.hidden = pendingList.childElementCount === 0;
  }

  function render(): void {
    if (!info) return;
    notice.hidden = info.noticeSeen;
    privateNote.hidden = !info.private;
    helperNote.textContent = '';
    if (info.helper === 'failed') {
      helperNote.append(icon('warning'), el('span', '', 'The torrent helper stopped working several times in a row. Choose Retry on a torrent to start it again.'));
    }
    helperNote.hidden = info.helper !== 'failed';
    renderPending();
    list.setItems(info.rows);
    wrap.hidden = info.rows.length === 0;
    empty.hidden = info.rows.length > 0;
    // A file list that just arrived opens the dialog; one already open stays as it is.
    const ready = info.pending.find((p) => p.state === 'ready' && p.preview);
    if (addDialog.open && preview) {
      const same = info.pending.find((p) => p.token === preview!.token);
      if (!same?.preview) closeAdd();
      else fillPreview(same.preview, false);
    } else if (ready?.preview && !panel.hidden) {
      openAdd(ready.preview);
    }
  }

  async function load(): Promise<void> {
    info = await tb.invoke<TorrentsInfo>('torrents:info');
    hooks.setCount(info.rows.filter((r) => r.state === 'downloading' || r.state === 'queued').length + info.pending.filter((p) => p.state === 'resolving').length);
    render();
  }

  return {
    load,
    shown() {
      void load();
    },
  };
}

// Browser commands, shared by keyboard shortcuts, the app menu and the toolbar menu.
import { app } from 'electron';
import { NEW_TAB_URL } from '../shared/url.ts';
import { ctx } from './context.ts';
import { openWindow, type BrowserWindowCtl } from './window.ts';

export type Command =
  | 'new-tab' | 'new-window' | 'new-private-window' | 'close-tab' | 'close-window' | 'reopen-tab'
  | 'focus-omnibox' | 'reload' | 'hard-reload' | 'stop' | 'back' | 'forward' | 'home'
  | 'find' | 'find-next' | 'find-prev' | 'bookmark' | 'toggle-bookmarks-bar' | 'print'
  | 'history' | 'downloads' | 'bookmarks' | 'settings' | 'about' | 'clear-data' | 'check-updates'
  | 'zoom-in' | 'zoom-out' | 'zoom-reset' | 'next-tab' | 'prev-tab'
  | 'tab-1' | 'tab-2' | 'tab-3' | 'tab-4' | 'tab-5' | 'tab-6' | 'tab-7' | 'tab-8' | 'tab-9'
  | 'toggle-fullscreen' | 'escape' | 'blocked' | 'quit';

/** Open an internal page, reusing a tab that already shows it. */
export function openInternal(win: BrowserWindowCtl, url: string): void {
  const existing = win.tabs.find((t) => t.url.split('#')[0] === url.split('#')[0]);
  if (existing) {
    win.setActive(existing);
    if (url.includes('#')) existing.navigate(url);
    return;
  }
  const t = win.active;
  if (t && t.url === NEW_TAB_URL && !t.canGoBack()) t.navigate(url);
  else win.openInNewTab(url, true);
}

/** Runs a command. Returns false when the key should go on to the page. */
export function runCommand(win: BrowserWindowCtl, cmd: Command): boolean {
  const tab = win.active;
  switch (cmd) {
    case 'blocked': return true;
    case 'new-tab': win.newTab(); return true;
    case 'new-window': openWindow(); return true;
    case 'new-private-window': openWindow({ isPrivate: true }); return true;
    case 'close-tab': if (tab) win.closeTab(tab); return true;
    case 'close-window': win.close(); return true;
    case 'reopen-tab': win.reopenClosedTab(); return true;
    case 'focus-omnibox': win.focusOmnibox(); return true;
    case 'reload': tab?.reload(); return true;
    case 'hard-reload': tab?.reload(true); return true;
    case 'stop': tab?.stop(); return true;
    case 'back': tab?.goBack(); return true;
    case 'forward': tab?.goForward(); return true;
    case 'home': win.goHome(); return true;
    case 'find': win.openFind(); return true;
    case 'find-next':
    case 'find-prev':
      if (!win.isFindOpen) win.openFind();
      else win.ui.webContents.send('ui:find-step', cmd === 'find-next');
      return true;
    case 'bookmark': win.toggleBookmark(); return true;
    case 'toggle-bookmarks-bar':
      ctx.settings.set('showBookmarksBar', !ctx.settings.get('showBookmarksBar'));
      return true;
    case 'print': tab?.wc?.print(); return true;
    case 'history': openInternal(win, 'treebrower://history/'); return true;
    case 'downloads': openInternal(win, 'treebrower://downloads/'); return true;
    case 'bookmarks': openInternal(win, 'treebrower://bookmarks/'); return true;
    case 'settings': openInternal(win, 'treebrower://settings/'); return true;
    case 'about': openInternal(win, 'treebrower://settings/#about'); return true;
    case 'check-updates':
      openInternal(win, 'treebrower://settings/#about');
      void ctx.updates.check(false);
      return true;
    case 'clear-data': openInternal(win, 'treebrower://settings/#clear'); return true;
    case 'zoom-in': tab?.zoom(1); return true;
    case 'zoom-out': tab?.zoom(-1); return true;
    case 'zoom-reset': tab?.zoom(0); return true;
    case 'next-tab': win.cycleTab(1); return true;
    case 'prev-tab': win.cycleTab(-1); return true;
    case 'toggle-fullscreen': win.win.setFullScreen(!win.win.isFullScreen()); return true;
    case 'quit': app.quit(); return true;
    case 'escape':
      if (win.exitHtmlFullscreen()) return true;
      if (win.overlay.mode === 'suggestions' || win.overlay.mode === 'bookmark') {
        win.hideSuggestions();
        win.overlay.hide('bookmark');
        return false;
      }
      if (win.isFindOpen) { win.closeFind(); return true; }
      if (tab?.loading) { tab.stop(); return false; }
      return false;
    default: {
      const m = /^tab-(\d)$/.exec(cmd);
      if (m) { win.selectTabIndex(Number(m[1])); return true; }
      return false;
    }
  }
}

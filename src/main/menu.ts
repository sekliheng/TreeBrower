// Native menus: the macOS application menu, the toolbar "⋮" menu and the tab menu.
// Browser commands are dispatched by shortcuts.ts, so menu items show their shortcut
// without registering it again (registerAccelerator: false).
import { app, Menu, type MenuItemConstructorOptions } from 'electron';
import { IS_MAC } from './env.ts';
import { runCommand, type Command } from './commands.ts';
import { focusedWindow, openWindow, type BrowserWindowCtl } from './window.ts';
import type { Tab } from './tab.ts';
import { ctx } from './context.ts';
import { internalPageOf, viewSourceUrl } from '../shared/url.ts';

function cmdItem(label: string, cmd: Command, accelerator?: string, win?: BrowserWindowCtl): MenuItemConstructorOptions {
  return {
    label,
    ...(accelerator ? { accelerator, registerAccelerator: false } : {}),
    click: () => {
      const w = win ?? focusedWindow();
      if (w) runCommand(w, cmd);
      else if (cmd === 'check-updates' || cmd === 'about' || cmd === 'settings') runCommand(openWindow(), cmd);
      else if (cmd === 'new-tab' || cmd === 'new-window') openWindow();
      else if (cmd === 'new-private-window') openWindow({ isPrivate: true });
    },
  };
}

export function installAppMenu(): void {
  if (!IS_MAC) {
    Menu.setApplicationMenu(null);
    return;
  }
  const template: MenuItemConstructorOptions[] = [
    {
      label: 'TreeBrower',
      submenu: [
        cmdItem('About TreeBrower', 'about'),
        cmdItem('Check for Updates…', 'check-updates'),
        { type: 'separator' },
        cmdItem('Settings…', 'settings', 'Cmd+,'),
        cmdItem('Clear Browsing Data…', 'clear-data', 'Cmd+Shift+Backspace'),
        { type: 'separator' },
        { role: 'hide', label: 'Hide TreeBrower' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit', label: 'Quit TreeBrower' },
      ],
    },
    {
      label: 'File',
      submenu: [
        cmdItem('New Tab', 'new-tab', 'Cmd+T'),
        cmdItem('New Window', 'new-window', 'Cmd+N'),
        cmdItem('New Private Window', 'new-private-window', 'Cmd+Shift+N'),
        cmdItem('Reopen Closed Tab', 'reopen-tab', 'Cmd+Shift+T'),
        cmdItem('Open Location…', 'focus-omnibox', 'Cmd+L'),
        { type: 'separator' },
        cmdItem('Close Tab', 'close-tab', 'Cmd+W'),
        cmdItem('Close Window', 'close-window', 'Cmd+Shift+W'),
        { type: 'separator' },
        cmdItem('Print…', 'print', 'Cmd+P'),
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'pasteAndMatchStyle' },
        { role: 'delete' }, { role: 'selectAll' }, { type: 'separator' },
        cmdItem('Find…', 'find', 'Cmd+F'),
        cmdItem('Find Next', 'find-next', 'Cmd+G'),
        cmdItem('Find Previous', 'find-prev', 'Cmd+Shift+G'),
      ],
    },
    {
      label: 'View',
      submenu: [
        cmdItem('Reload Page', 'reload', 'Cmd+R'),
        cmdItem('Hard Reload', 'hard-reload', 'Cmd+Shift+R'),
        { type: 'separator' },
        cmdItem('Actual Size', 'zoom-reset', 'Cmd+0'),
        cmdItem('Zoom In', 'zoom-in', 'Cmd+Plus'),
        cmdItem('Zoom Out', 'zoom-out', 'Cmd+-'),
        { type: 'separator' },
        cmdItem('Always Show Bookmarks Bar', 'toggle-bookmarks-bar', 'Cmd+Shift+B'),
        { role: 'togglefullscreen' },
        { type: 'separator' },
        {
          label: 'Developer',
          submenu: [
            cmdItem('View Page Source', 'view-source', 'Cmd+Alt+U'),
            cmdItem('Developer Tools', 'devtools', 'Cmd+Alt+I'),
          ],
        },
      ],
    },
    {
      label: 'History',
      submenu: [
        cmdItem('Back', 'back', 'Cmd+['),
        cmdItem('Forward', 'forward', 'Cmd+]'),
        cmdItem('Home', 'home'),
        { type: 'separator' },
        cmdItem('Show All History', 'history', 'Cmd+Y'),
      ],
    },
    {
      label: 'Bookmarks',
      submenu: [
        cmdItem('Bookmark This Page…', 'bookmark', 'Cmd+D'),
        cmdItem('Show All Bookmarks', 'bookmarks', 'Cmd+Shift+O'),
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        cmdItem('Show Next Tab', 'next-tab', 'Ctrl+Tab'),
        cmdItem('Show Previous Tab', 'prev-tab', 'Ctrl+Shift+Tab'),
        cmdItem('Downloads', 'downloads', 'Cmd+Shift+J'),
        { type: 'separator' },
        { role: 'front' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** The toolbar "⋮" menu (the only menu on Windows). */
export function popupMainMenu(win: BrowserWindowCtl, x: number, y: number): void {
  const mod = IS_MAC ? 'Cmd' : 'Ctrl';
  const zoom = Math.round((win.active?.zoomFactor ?? 1) * 100);
  const webTab = win.active?.kind === 'web' || (win.active?.asleep === true && !internalPageOf(win.active.url));
  const template: MenuItemConstructorOptions[] = [
    cmdItem('New Tab', 'new-tab', `${mod}+T`, win),
    cmdItem('New Window', 'new-window', `${mod}+N`, win),
    cmdItem('New Private Window', 'new-private-window', `${mod}+Shift+N`, win),
    { type: 'separator' },
    cmdItem('History', 'history', IS_MAC ? 'Cmd+Y' : 'Ctrl+H', win),
    cmdItem('Downloads', 'downloads', IS_MAC ? 'Cmd+Shift+J' : 'Ctrl+J', win),
    cmdItem('Bookmarks', 'bookmarks', `${mod}+Shift+O`, win),
    cmdItem('Show Bookmarks Bar', 'toggle-bookmarks-bar', `${mod}+Shift+B`, win),
    { type: 'separator' },
    cmdItem('Zoom In', 'zoom-in', `${mod}+Plus`, win),
    cmdItem(`Zoom Out (${zoom}%)`, 'zoom-out', `${mod}+-`, win),
    cmdItem('Actual Size', 'zoom-reset', `${mod}+0`, win),
    { type: 'separator' },
    cmdItem('Find…', 'find', `${mod}+F`, win),
    cmdItem('Print…', 'print', `${mod}+P`, win),
    { type: 'separator' },
    { ...cmdItem('View Page Source', 'view-source', IS_MAC ? 'Cmd+Alt+U' : 'Ctrl+U', win), enabled: webTab && !!viewSourceUrl(win.active!.url) },
    { ...cmdItem('Developer Tools', 'devtools', IS_MAC ? 'Cmd+Alt+I' : 'Ctrl+Shift+I', win), enabled: webTab },
    { type: 'separator' },
    cmdItem('Settings', 'settings', IS_MAC ? 'Cmd+,' : undefined, win),
    cmdItem('Clear Browsing Data…', 'clear-data', `${mod}+Shift+Delete`, win),
    cmdItem(ctx.updates.badge ? `Update Available: TreeBrower ${ctx.updates.badge}…` : 'Check for Updates…', 'check-updates', undefined, win),
    cmdItem('About TreeBrower', 'about', undefined, win),
  ];
  if (!IS_MAC) template.push({ type: 'separator' }, { label: 'Exit', click: () => app.quit() });
  Menu.buildFromTemplate(template).popup({ window: win.win, x: Math.round(x), y: Math.round(y) });
}

export function popupTabMenu(win: BrowserWindowCtl, tab: Tab, x: number, y: number): void {
  const mod = IS_MAC ? 'Cmd' : 'Ctrl';
  const template: MenuItemConstructorOptions[] = [
    { label: 'New Tab to the Right', click: () => win.addTab({ index: win.tabs.indexOf(tab) + 1 }) },
    { type: 'separator' },
    { label: 'Reload', click: () => tab.reload() },
    { label: 'Duplicate', click: () => win.duplicateTab(tab) },
    { label: tab.pinned ? 'Unpin' : 'Pin', click: () => win.togglePin(tab) },
    { label: tab.muted ? 'Unmute Site' : 'Mute Site', click: () => tab.setMuted(!tab.muted) },
    { type: 'separator' },
    { label: 'Close Tab', accelerator: `${mod}+W`, registerAccelerator: false, click: () => win.closeTab(tab) },
    { label: 'Close Other Tabs', enabled: win.tabs.length > 1, click: () => win.closeOtherTabs(tab) },
    {
      label: 'Reopen Closed Tab',
      accelerator: `${mod}+Shift+T`,
      registerAccelerator: false,
      enabled: win.closedTabs.length > 0,
      click: () => win.reopenClosedTab(),
    },
  ];
  Menu.buildFromTemplate(template).popup({ window: win.win, x: Math.round(x), y: Math.round(y) });
}

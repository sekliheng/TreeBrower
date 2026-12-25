// One browser window: a BaseWindow holding the UI view (tab strip and toolbar), the
// active tab's view, and the overlay view on top.
import {
  BaseWindow, Menu, WebContentsView, clipboard, nativeTheme, screen,
  type BaseWindowConstructorOptions, type HandlerDetails, type Session, type View, type WebContents,
  type WindowOpenHandlerResponse, type MenuItemConstructorOptions,
} from 'electron';
import { ctx } from './context.ts';
import { DEVTOOLS_ENABLED, IS_MAC, IS_WIN, LAYOUT, PRELOAD_UI } from './env.ts';
import { registerSender, sendTo, unregisterSender } from './ipc.ts';
import { Overlay, type Rect } from './overlay.ts';
import { Tab, tabsByWebContents, type TabOptions } from './tab.ts';
import { handleShortcut } from './shortcuts.ts';
import { openExternalWithConfirm } from './security.ts';
import { buildSuggestions } from './omnibox.ts';
import {
  NEW_TAB_URL, displayUrl, getScheme, internalPageOf, isBlockedUrl, parseInput, searchUrl, viewSourceUrl,
} from '../shared/url.ts';
import type { SavedTab, SavedWindow } from '../shared/session.ts';
import type { Suggestion, UiState, VideoMenuPayload } from '../shared/types.ts';
import { VideoService } from './video/service.ts';
import { siteOfUrl } from '../shared/site.ts';

const MAX_CLOSED_TABS = 25;

export const THEME = {
  light: { bg: '#FFFFFF', bgAlt: '#F6F1F1', text: '#231B1C' },
  dark: { bg: '#1B1718', bgAlt: '#120F10', text: '#F3ECEC' },
  privateStrip: '#3B0F13',
};

export interface WindowOptions {
  isPrivate?: boolean;
  saved?: SavedWindow;
  /** Open these URLs (already validated) instead of a new tab page. */
  urls?: string[];
}

export interface Anchors {
  omnibox: Rect;
  site: Rect;
  star: Rect;
  shield: Rect;
  video: Rect;
}

/** Shield count updates reach the toolbar at most 4 times a second. */
const SHIELD_UPDATE_MS = 250;

let nextWindowId = 1;

export class BrowserWindowCtl {
  static readonly all = new Map<number, BrowserWindowCtl>();
  static lastFocused: BrowserWindowCtl | null = null;

  readonly id = nextWindowId++;
  readonly win: BaseWindow;
  readonly ui: WebContentsView;
  readonly isPrivate: boolean;
  readonly webSession: Session;
  readonly uiSession: Session;
  readonly overlay: Overlay;

  tabs: Tab[] = [];
  active: Tab | null = null;
  closedTabs: SavedTab[] = [];
  isClosed = false;
  closing = false;

  private attached = new Set<View>();
  private htmlFullscreenTab: Tab | null = null;
  private enteredFullscreenForHtml = false;
  /** The tab that just left page fullscreen, until the window's own fullscreen has ended. */
  private leftHtmlFullscreen: Tab | null = null;
  /** The page left fullscreen while the window was still on its way in: leave once it is in. */
  private leaveWhenEntered = false;
  /**
   * Whether the window has finished getting into fullscreen, from its own events. On macOS
   * `isFullScreen()` can say either while the window is animating, and a request to leave
   * during the animation is lost.
   */
  private windowFullscreen = false;
  private findOpen = false;
  private findText = '';
  private findResult = { active: 0, matches: 0 };
  private stateQueued = false;
  private uiReady = false;
  private anchors: Anchors | null = null;
  private suggestions: Suggestion[] = [];
  private readonly privateZoom = new Map<string, number>();
  private showTimer: ReturnType<typeof setTimeout> | null = null;
  private shieldTimer: ReturnType<typeof setTimeout> | null = null;
  readonly createdAt = performance.now();
  uiReadyAt = 0;

  constructor(opts: WindowOptions = {}) {
    this.isPrivate = opts.isPrivate ?? false;
    this.webSession = this.isPrivate ? ctx.privateSession() : ctx.webSession;
    this.uiSession = ctx.uiSession;

    const saved = opts.saved;
    const bounds = saved?.bounds && isOnScreen(saved.bounds) ? saved.bounds : defaultBounds();
    const winOpts: BaseWindowConstructorOptions = {
      ...bounds,
      minWidth: 520,
      minHeight: 360,
      show: false,
      title: 'TreeBrower',
      backgroundColor: this.stripColor(),
    };
    if (IS_MAC) {
      winOpts.titleBarStyle = 'hidden';
      winOpts.trafficLightPosition = { x: 14, y: 13 };
    } else {
      winOpts.titleBarStyle = 'hidden';
      winOpts.titleBarOverlay = { color: this.stripColor(), symbolColor: this.stripText(), height: LAYOUT.tabStrip };
    }
    this.win = new BaseWindow(winOpts);
    if (!IS_MAC) this.win.setMenuBarVisibility(false);
    if (saved?.maximized) this.win.maximize();

    this.ui = new WebContentsView({
      webPreferences: {
        session: this.uiSession,
        preload: PRELOAD_UI,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        devTools: DEVTOOLS_ENABLED,
        spellcheck: false,
        backgroundThrottling: true,
        focusOnNavigation: false,
      },
    });
    this.ui.setBackgroundColor(this.stripColor());
    const uiWc = this.ui.webContents;
    registerSender(uiWc, 'ui', this.id);
    this.attachShortcuts(uiWc);
    uiWc.setWindowOpenHandler(() => ({ action: 'deny' }));
    uiWc.on('will-navigate', (e) => e.preventDefault());
    uiWc.on('render-process-gone', () => {
      if (!this.isClosed) uiWc.reload();
    });
    this.win.contentView.addChildView(this.ui);
    uiWc.loadURL('treebrower://ui/').catch(() => {});
    this.showTimer = setTimeout(() => this.revealWindow(), 2000);

    this.overlay = new Overlay(this);
    this.bindWindowEvents();
    BrowserWindowCtl.all.set(this.id, this);
    BrowserWindowCtl.lastFocused = this;

    if (saved) {
      for (const t of saved.tabs) this.tabs.push(new Tab(this, { saved: t }));
      this.setActive(this.tabs[saved.activeIndex] ?? this.tabs[0]!);
    } else if (opts.urls && opts.urls.length > 0) {
      for (const url of opts.urls) this.tabs.push(new Tab(this, { url }));
      this.setActive(this.tabs[0]!);
    } else {
      this.newTab();
    }
    this.layout();
  }

  // ---------------------------------------------------------------- window

  private bindWindowEvents(): void {
    const w = this.win;
    w.on('resize', () => this.layout());
    w.on('focus', () => {
      BrowserWindowCtl.lastFocused = this;
    });
    const saveBounds = () => ctx.sessionStore.schedule();
    w.on('moved', saveBounds);
    w.on('resized', saveBounds);
    w.on('maximize', () => { this.layout(); saveBounds(); });
    w.on('unmaximize', () => { this.layout(); saveBounds(); });
    w.on('enter-full-screen', () => {
      this.windowFullscreen = true;
      if (this.leaveWhenEntered && !this.htmlFullscreenTab) w.setFullScreen(false);
      this.leaveWhenEntered = false;
      this.layout();
      this.scheduleState();
    });
    w.on('leave-full-screen', () => {
      this.windowFullscreen = false;
      if (this.htmlFullscreenTab) this.exitHtmlFullscreen();
      this.layout();
      this.finishHtmlFullscreenExit();
      this.scheduleState();
    });
    w.on('app-command', (_e, cmd) => {
      if (cmd === 'browser-backward') this.active?.goBack();
      else if (cmd === 'browser-forward') this.active?.goForward();
    });
    w.on('swipe', (_e, dir) => {
      if (dir === 'left') this.active?.goBack();
      else if (dir === 'right') this.active?.goForward();
    });
    // The tab memory timer runs only while some window can be seen.
    const visibility = () => ctx.tabMemory.refresh();
    for (const ev of ['show', 'hide', 'minimize', 'restore'] as const) w.on(ev as 'show', visibility);
    w.on('close', () => this.onClose());
    w.on('closed', () => this.onClosed());
  }

  /** Called by the UI after its first render: the window appears with its chrome drawn. */
  uiDidRender(): void {
    if (this.uiReady) return;
    this.uiReady = true;
    this.uiReadyAt = performance.now();
    this.sendStateNow();
    this.revealWindow();
    // Memory labels sent before the UI could listen were lost: send them all again.
    ctx.tabMemory.windowClosed(this);
  }

  private revealWindow(): void {
    if (this.showTimer) {
      clearTimeout(this.showTimer);
      this.showTimer = null;
    }
    if (this.isClosed || this.win.isVisible()) return;
    if (process.env.TB_HIDDEN === '1') return;
    // Focus the address bar before the window appears, so the first key typed into the
    // new window already lands there.
    const ntp = this.active?.url === NEW_TAB_URL;
    if (ntp) this.focusOmnibox();
    this.win.show();
    if (ntp) this.ui.webContents.focus();
  }

  isVisible(): boolean {
    return !this.isClosed && this.win.isVisible() && !this.win.isMinimized();
  }

  private onClose(): void {
    if (this.closing) return;
    // The last normal window is saved as it closes, so it reopens next launch.
    if (!this.isPrivate && !ctx.quitting) {
      const others = [...BrowserWindowCtl.all.values()].filter((w) => w !== this && !w.isPrivate && !w.closing);
      if (others.length === 0) ctx.sessionStore.saveNow();
    }
    this.closing = true;
    if (!ctx.quitting) ctx.sessionStore.schedule();
  }

  private onClosed(): void {
    this.isClosed = true;
    this.closing = true;
    if (this.showTimer) clearTimeout(this.showTimer);
    if (this.shieldTimer) clearTimeout(this.shieldTimer);
    this.shieldTimer = null;
    for (const t of this.tabs) {
      ctx.permissions.cancelForTab(t);
      t.destroy();
    }
    this.tabs = [];
    this.active = null;
    this.htmlFullscreenTab = null;
    this.attached.clear();
    this.overlay.destroy();
    const uiWc = this.ui.webContents;
    if (!uiWc.isDestroyed()) {
      unregisterSender(uiWc);
      uiWc.close();
    }
    this.closedTabs = [];
    BrowserWindowCtl.all.delete(this.id);
    if (BrowserWindowCtl.lastFocused === this) BrowserWindowCtl.lastFocused = [...BrowserWindowCtl.all.values()].at(-1) ?? null;
    if (this.isPrivate) onPrivateWindowClosed();
    ctx.tabMemory.windowClosed(this);
  }

  close(): void {
    if (!this.isClosed) this.win.close();
  }

  focus(): void {
    if (this.isClosed) return;
    if (this.win.isMinimized()) this.win.restore();
    this.win.show();
    this.win.focus();
  }

  // ---------------------------------------------------------------- theme

  isDark(): boolean {
    return nativeTheme.shouldUseDarkColors;
  }

  themeBackground(): string {
    return this.isDark() ? THEME.dark.bg : THEME.light.bg;
  }

  private stripColor(): string {
    if (this.isPrivate) return THEME.privateStrip;
    return this.isDark() ? THEME.dark.bgAlt : THEME.light.bgAlt;
  }

  private stripText(): string {
    return this.isPrivate ? THEME.dark.text : this.isDark() ? THEME.dark.text : THEME.light.text;
  }

  themeChanged(): void {
    if (this.isClosed) return;
    this.win.setBackgroundColor(this.stripColor());
    this.ui.setBackgroundColor(this.stripColor());
    if (IS_WIN) this.win.setTitleBarOverlay({ color: this.stripColor(), symbolColor: this.stripText(), height: LAYOUT.tabStrip });
    for (const t of this.tabs) if (t.kind === 'internal') t.view?.setBackgroundColor(this.themeBackground());
  }

  // ---------------------------------------------------------------- layout

  uiHeight(): number {
    let h = LAYOUT.tabStrip + LAYOUT.toolbar;
    if (ctx.settings.get('showBookmarksBar')) h += LAYOUT.bookmarksBar;
    if (this.findOpen) h += LAYOUT.findBar;
    return h;
  }

  layout(): void {
    if (this.isClosed) return;
    const { width, height } = this.win.getContentBounds();
    const fullscreenPage = this.htmlFullscreenTab !== null && this.htmlFullscreenTab === this.active;
    const top = fullscreenPage ? 0 : this.uiHeight();
    this.ui.setVisible(!fullscreenPage);
    this.ui.setBounds({ x: 0, y: 0, width, height: Math.max(1, top) });
    const content = { x: 0, y: top, width, height: Math.max(0, height - top) };
    const t = this.active;
    t?.view?.setBounds(content);
    t?.errorView?.setBounds(content);
    if (this.overlay.mode === 'suggestions') this.hideSuggestions();
    else if (this.overlay.mode === 'permission') this.showPermissionPrompt();
  }

  /** Attach the active tab's view (or its error page) and detach every other tab view. */
  showActiveTab(): void {
    if (this.isClosed) return;
    const t = this.active;
    const want = new Set<View>();
    if (t?.view) want.add(t.view);
    if (t?.errorView) want.add(t.errorView);
    for (const v of [...this.attached]) {
      if (!want.has(v)) {
        this.win.contentView.removeChildView(v);
        this.attached.delete(v);
      }
    }
    for (const v of want) {
      if (!this.attached.has(v)) {
        this.win.contentView.addChildView(v);
        this.attached.add(v);
      }
    }
    // The error page sits above the failed page.
    if (t?.errorView) this.win.contentView.addChildView(t.errorView);
    this.overlay.raise();
    this.layout();
  }

  detachView(view: View): void {
    if (this.attached.delete(view) && !this.isClosed) this.win.contentView.removeChildView(view);
  }

  // ---------------------------------------------------------------- tabs

  private pinnedCount(): number {
    return this.tabs.filter((t) => t.pinned).length;
  }

  addTab(opts: TabOptions & { index?: number; activate?: boolean } = {}): Tab {
    const tab = new Tab(this, opts);
    let index = opts.index ?? this.tabs.length;
    const pinned = this.pinnedCount();
    index = tab.pinned ? Math.min(index, pinned) : Math.max(index, pinned);
    this.tabs.splice(Math.min(index, this.tabs.length), 0, tab);
    if (opts.activate !== false || !this.active) this.setActive(tab);
    else this.scheduleState();
    ctx.sessionStore.schedule();
    return tab;
  }

  newTab(url = NEW_TAB_URL): Tab {
    return this.addTab({ url });
  }

  /** Open a link next to the current tab. */
  /** Downloads and torrents together, for the toolbar's downloads button. */
  private downloadSummary(): UiState['downloads'] {
    const d = ctx.downloads.totals(this.isPrivate);
    const t = ctx.torrents.summary(this.isPrivate);
    const active = d.active + t.active;
    const total = d.total + t.size;
    const unknown = d.unknown || (t.active > 0 && t.size === 0);
    return { active, progress: active === 0 ? 0 : unknown || total === 0 ? -1 : (d.received + t.done) / total, speed: d.speed + t.speed };
  }

  /** Shows an internal page: its open tab if there is one, else the new tab or a new one. */
  showInternal(url: string): void {
    const existing = this.tabs.find((t) => t.url.split('#')[0] === url.split('#')[0]);
    if (existing) {
      this.setActive(existing);
      existing.navigate(url);
      return;
    }
    const t = this.active;
    if (t && t.url === NEW_TAB_URL && !t.canGoBack()) t.navigate(url);
    else this.openInNewTab(url, true);
  }

  /**
   * A magnet link (a website's link, the address bar or the system): the Torrents tab
   * shows what it contains, and nothing downloads until the person confirms there.
   */
  openMagnet(url: string): boolean {
    if (!ctx.torrents.openMagnet(url, this.isPrivate)) return false;
    this.showInternal('treebrower://downloads/#torrents');
    this.focus();
    return true;
  }

  openInNewTab(url: string, activate: boolean, userStarted = false): Tab {
    const idx = this.active ? this.tabs.indexOf(this.active) + 1 : this.tabs.length;
    return this.addTab({ url, index: idx, activate, userStarted });
  }

  /** View Page Source: a new tab next to `tab`, in the same window and session. */
  openViewSource(tab: Tab | null = this.active): Tab | null {
    if (!tab) return null;
    const src = viewSourceUrl(tab.url);
    if (!src) return null;
    return this.addTab({ url: src, userStarted: true, index: this.tabs.indexOf(tab) + 1, activate: true });
  }

  setActive(tab: Tab): void {
    if (this.isClosed || tab.isDestroyed) return;
    const prev = this.active;
    if (prev === tab) {
      if (tab.asleep) tab.wake();
      return;
    }
    const now = Date.now();
    this.switchedAt = now;
    if (prev) {
      prev.lastActive = now;
      if (this.findOpen) prev.stopFind();
      if (this.htmlFullscreenTab === prev) this.exitHtmlFullscreen();
    }
    this.active = tab;
    tab.lastActive = now;
    if (tab.asleep) tab.wake();
    this.findOpen = false;
    this.findResult = { active: 0, matches: 0 };
    this.overlay.hide('bookmark');
    this.overlay.hide('shield');
    this.hideSuggestions();
    this.showActiveTab();
    this.showPermissionPrompt();
    if (tab.url === NEW_TAB_URL) this.focusOmnibox();
    else tab.wc?.focus();
    this.updateTitle();
    this.scheduleState();
    ctx.sessionStore.schedule();
  }

  closeTab(tab: Tab): void {
    const idx = this.tabs.indexOf(tab);
    if (idx < 0) return;
    if (tab.url !== NEW_TAB_URL || tab.canGoBack()) {
      this.closedTabs.push(tab.snapshot());
      if (this.closedTabs.length > MAX_CLOSED_TABS) this.closedTabs.shift();
    }
    if (this.htmlFullscreenTab === tab) this.exitHtmlFullscreen();
    if (this.leftHtmlFullscreen === tab) this.leftHtmlFullscreen = null;
    ctx.permissions.cancelForTab(tab);
    this.tabs.splice(idx, 1);
    const wasActive = this.active === tab;
    if (wasActive) this.active = null;
    tab.destroy();
    if (this.tabs.length === 0) {
      this.close();
      return;
    }
    if (wasActive) this.setActive(this.tabs[Math.min(idx, this.tabs.length - 1)]!);
    else this.scheduleState();
    ctx.sessionStore.schedule();
  }

  closeOtherTabs(keep: Tab): void {
    for (const t of [...this.tabs]) if (t !== keep && !t.pinned) this.closeTab(t);
  }

  reopenClosedTab(): void {
    const saved = this.closedTabs.pop();
    if (!saved) return;
    this.addTab({ saved, activate: true });
  }

  moveTab(tab: Tab, toIndex: number): void {
    const from = this.tabs.indexOf(tab);
    if (from < 0) return;
    this.tabs.splice(from, 1);
    const pinned = this.pinnedCount();
    let index = Math.max(0, Math.min(toIndex, this.tabs.length));
    index = tab.pinned ? Math.min(index, pinned) : Math.max(index, pinned);
    this.tabs.splice(index, 0, tab);
    this.scheduleState();
    ctx.sessionStore.schedule();
  }

  togglePin(tab: Tab): void {
    tab.pinned = !tab.pinned;
    this.moveTab(tab, tab.pinned ? this.pinnedCount() - 1 : this.pinnedCount());
  }

  selectTabIndex(n: number): void {
    const t = n === 9 ? this.tabs.at(-1) : this.tabs[n - 1];
    if (t) this.setActive(t);
  }

  cycleTab(delta: 1 | -1): void {
    if (!this.active || this.tabs.length < 2) return;
    const i = this.tabs.indexOf(this.active);
    this.setActive(this.tabs[(i + delta + this.tabs.length) % this.tabs.length]!);
  }

  duplicateTab(tab: Tab): void {
    const idx = this.tabs.indexOf(tab) + 1;
    this.addTab({ saved: { ...tab.snapshot(), pinned: false }, index: idx, activate: true });
  }

  tabChanged(tab: Tab, sessionRelevant = false): void {
    if (this.isClosed) return;
    if (tab === this.active) this.updateTitle();
    this.scheduleState();
    if (sessionRelevant && !this.isPrivate) ctx.sessionStore.schedule();
  }

  private updateTitle(): void {
    const t = this.active;
    this.win.setTitle(t ? `${t.title || 'New Tab'} – TreeBrower${this.isPrivate ? ' (Private)' : ''}` : 'TreeBrower');
  }

  /** window.open and target=_blank links from pages. */
  handleWindowOpen(opener: Tab, details: HandlerDetails): WindowOpenHandlerResponse {
    const url = details.url;
    if (!url || isBlockedUrl(url)) return { action: 'deny' };
    const scheme = getScheme(url);
    const background = details.disposition === 'background-tab';
    if (opener.kind === 'internal') {
      if (scheme === 'http' || scheme === 'https' || internalPageOf(url)) {
        setImmediate(() => this.openInNewTab(url, !background));
      }
      return { action: 'deny' };
    }
    if (scheme === 'treebrower') return { action: 'deny' };
    if (scheme === 'magnet') {
      setImmediate(() => this.openMagnet(url));
      return { action: 'deny' };
    }
    if (scheme && !['http', 'https', 'about', 'blob', 'data'].includes(scheme)) {
      void openExternalWithConfirm(this.win, url, opener.url);
      return { action: 'deny' };
    }
    // Ad blocker popup rules. A background tab comes only from a Cmd/Ctrl-click or a middle
    // click on a link, an explicit choice; window.open() and target=_blank are checked.
    const explicit = details.disposition === 'background-tab';
    if (!explicit && !ctx.adblock.allowPopup(opener, url)) return { action: 'deny' };
    const checkOnNavigate = !explicit && scheme !== 'http' && scheme !== 'https';
    return {
      action: 'allow',
      outlivesOpener: true,
      overrideBrowserWindowOptions: {
        show: false,
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webSecurity: true,
          nodeIntegrationInSubFrames: true, // preloads in iframes too, as in web tabs
          devTools: true, // popups are websites: Inspect works there as in any web tab
          backgroundThrottling: true,
          safeDialogs: true,
          navigateOnDragDrop: false,
          focusOnNavigation: false,
        },
      },
      createWindow: (options) => {
        const idx = this.tabs.indexOf(opener) + 1;
        const wc = (options as { webContents?: WebContents }).webContents ?? new WebContentsView({ webPreferences: { ...options.webPreferences, session: this.webSession } }).webContents;
        const tab = this.addTab({ webContents: wc, index: idx, activate: !background });
        // A blank popup gets its address later; its first navigation is checked then.
        if (checkOnNavigate) tab.popupOpener = { tab: opener, url: opener.url };
        return tab.wc!;
      },
    };
  }

  // ---------------------------------------------------------------- navigation

  /** Address bar or new tab page input: URL, search or internal page. */
  navigateInput(text: string, tab: Tab | null = this.active, newTab = false): void {
    const parsed = parseInput(text, ctx.settings.get('searchEngine'));
    if (!parsed || !tab) return;
    switch (parsed.kind) {
      case 'blocked':
        return;
      case 'external':
        if (parsed.scheme === 'magnet') this.openMagnet(parsed.url);
        else void openExternalWithConfirm(this.win, parsed.url);
        return;
      case 'view-source':
        // Typed or pasted by the user into the address bar or new tab page.
        if (newTab) this.openInNewTab(parsed.url, true, true);
        else tab.navigate(parsed.url, true);
        this.active?.wc?.focus();
        return;
      default:
        if (newTab) this.openInNewTab(parsed.url, true);
        else tab.navigate(parsed.url);
        if (!newTab || tab === this.active) this.active?.wc?.focus();
    }
  }

  goHome(): void {
    this.active?.navigate(ctx.settings.get('homepage') || NEW_TAB_URL);
  }

  // ---------------------------------------------------------------- UI state

  scheduleState(): void {
    if (this.stateQueued || this.isClosed) return;
    this.stateQueued = true;
    setImmediate(() => {
      this.stateQueued = false;
      this.sendStateNow();
    });
  }

  sendStateNow(): void {
    if (this.isClosed || !this.uiReady) return;
    sendTo(this.ui.webContents, 'ui:state', this.uiState());
  }

  uiState(): UiState {
    const t = this.active;
    const url = t?.url ?? '';
    const bookmarks = ctx.stores.bookmarks.list();
    return {
      platform: process.platform,
      private: this.isPrivate,
      fullscreen: this.win.isFullScreen(),
      tabs: this.tabs.map((x) => x.info()),
      activeId: t?.id ?? -1,
      nav: {
        url: displayUrl(url),
        canGoBack: t?.canGoBack() ?? false,
        canGoForward: t?.canGoForward() ?? false,
        loading: t?.loading ?? false,
        security: t?.security ?? 'none',
        bookmarked: !!url && bookmarks.some((b) => b.url === url),
        zoomPercent: Math.round((t?.zoomFactor ?? 1) * 100),
        shield: ctx.adblock.shieldFor(t),
        video: ctx.videos.toolbarInfo(t),
      },
      showBookmarksBar: ctx.settings.get('showBookmarksBar'),
      bookmarksBar: ctx.settings.get('showBookmarksBar')
        ? bookmarks.slice(0, 60).map((b) => ({ id: b.id, title: b.title, url: b.url, favicon: b.favicon }))
        : [],
      downloads: this.downloadSummary(),
      find: { open: this.findOpen, active: this.findResult.active, matches: this.findResult.matches },
      uiHeight: this.uiHeight(),
      updateVersion: ctx.updates?.badge ?? null,
      switchedAt: this.switchedAt,
    };
  }

  bookmarksChanged(): void {
    this.scheduleState();
  }

  /**
   * Puts the keyboard focus in the address bar. `byUser` (Cmd/Ctrl+L) always selects its
   * text; otherwise (a new tab) the text is selected only if nothing was typed yet.
   */
  /**
   * Time of the last switch to another tab. Keys can reach the address bar before the
   * message about the switch does; the UI keeps the ones typed after this time.
   *
   * It is `Date.now()`, as are the UI's key times: the one clock every process reads alike.
   * `performance.timeOrigin` is not: each process takes it from the wall clock when it starts,
   * so processes started at different times (before and after the Mac slept, or on a virtual
   * machine whose clock is being corrected) disagree, by far more than a keystroke.
   */
  private switchedAt = 0;

  focusOmnibox(byUser = false): void {
    if (this.isClosed) return;
    this.ui.webContents.focus();
    sendTo(this.ui.webContents, 'ui:focus-omnibox', { tabId: this.active?.id ?? -1, byUser, at: this.switchedAt });
  }

  setAnchors(a: Anchors): void {
    this.anchors = a;
    if (this.overlay.mode === 'permission') this.showPermissionPrompt();
  }

  // ---------------------------------------------------------------- suggestions

  omniInput(text: string): void {
    const items = buildSuggestions(text, this.isPrivate);
    this.suggestions = items;
    sendTo(this.ui.webContents, 'omni:suggestions', { items, selected: -1 });
    if (items.length === 0 || !this.anchors) {
      this.hideSuggestions();
      return;
    }
    const a = this.anchors.omnibox;
    const height = 8 + items.length * 36;
    const bounds = { x: a.x - 6, y: a.y + a.height + 2, width: a.width + 12, height: height + 16 };
    const payload = { mode: 'suggestions' as const, data: { items, selected: -1 } };
    if (this.overlay.mode === 'suggestions') this.overlay.update(payload, bounds);
    else this.overlay.show(payload, bounds);
  }

  omniSelect(index: number): void {
    if (index < -1 || index >= this.suggestions.length) return;
    this.overlay.update({ mode: 'suggestions', data: { items: this.suggestions, selected: index } });
  }

  omniPick(index: number, newTab = false): void {
    const s = this.suggestions[index];
    if (!s) return;
    this.hideSuggestions();
    sendTo(this.ui.webContents, 'ui:omnibox-done');
    this.navigateInput(s.url, this.active, newTab);
  }

  hideSuggestions(): void {
    this.suggestions = [];
    if (this.overlay.mode === 'suggestions') {
      this.overlay.hide('suggestions');
      this.showPermissionPrompt();
    }
  }

  // ---------------------------------------------------------------- permission prompt

  showPermissionPrompt(): void {
    if (this.isClosed) return;
    const prompt = ctx.permissions.promptFor(this.active);
    if (!prompt) {
      this.overlay.hide('permission');
      return;
    }
    if (this.overlay.mode === 'suggestions' || this.overlay.mode === 'bookmark') return;
    const a = this.anchors?.site ?? { x: 120, y: LAYOUT.tabStrip + 4, width: 24, height: 32 };
    const bounds = { x: Math.max(4, a.x - 8), y: a.y + a.height, width: 360, height: 156 };
    this.overlay.show({ mode: 'permission', data: prompt }, bounds);
  }

  // ---------------------------------------------------------------- video downloads

  /** Which menu is open: its tab and element, and a counter so a slow answer cannot replace a newer menu. */
  private videoMenu: { tab: Tab; element: string | null; seq: number } | null = null;
  private videoMenuSeq = 0;

  /** A tab's videos changed; the toolbar shows the active tab's. */
  videoChanged(tab: Tab): void {
    if (tab === this.active) this.scheduleState();
    if (this.videoMenu?.tab === tab && this.overlay.mode === 'video' && !tab.wc) this.closeVideoMenu();
  }

  private videoMenuBounds(data: VideoMenuPayload, at: { x: number; y: number } | null): Rect {
    const { width, height } = this.win.getContentBounds();
    const w = 340;
    let h = 112;
    if (data.state === 'loading') h = 132;
    else if (data.state === 'ready') {
      // Card border and padding, heading, title, actions; then the rows.
      h = 140 + (data.uncertain ? 40 : 0);
      for (const g of data.groups) h += (g.name ? 26 : 0) + (g.problem ? 44 : g.items.length * 40) + 2;
    } else h = 170;
    h = Math.min(h, height - 12);
    if (at) {
      const x = Math.min(width - w - 4, Math.max(4, at.x - 24));
      let y = at.y + 10;
      if (y + h > height - 4) y = Math.max(4, at.y - h - 10);
      return { x, y, width: w, height: h };
    }
    const a = this.htmlFullscreenTab ? null : this.anchors?.video;
    if (a && a.width > 0) return { x: Math.min(width - w - 4, Math.max(4, a.x + a.width - w + 8)), y: a.y + a.height, width: w, height: h };
    return { x: width - w - 12, y: (this.htmlFullscreenTab ? 0 : this.uiHeight()) + 8, width: w, height: h };
  }

  /**
   * Opens the video menu for one element (the in-page button or the context menu) or for
   * every video on the page (the toolbar icon). It shows at once while the playlists are read.
   */
  showVideoMenu(tab: Tab, o: { element: string | null; atCursor: boolean }): void {
    if (this.isClosed || tab !== this.active) return;
    this.hideSuggestions();
    const seq = ++this.videoMenuSeq;
    this.videoMenu = { tab, element: o.element, seq };
    const at = o.atCursor ? VideoService.cursorIn(this.win) : null;
    const loading: VideoMenuPayload = {
      state: 'loading', title: tab.title, site: null, service: null, groups: [], uncertain: false, private: this.isPrivate,
    };
    this.overlay.show({ mode: 'video', data: loading }, this.videoMenuBounds(loading, at), true);
    void ctx.videos.menu(tab, o.element).then((data) => {
      if (this.videoMenu?.seq !== seq || this.overlay.mode !== 'video' || this.isClosed) return;
      this.overlay.show({ mode: 'video', data }, this.videoMenuBounds(data, at), true);
    });
  }

  toggleVideoMenu(): void {
    if (this.overlay.mode === 'video') {
      this.closeVideoMenu();
      return;
    }
    if (this.overlay.justClosed('video')) return;
    const t = this.active;
    if (!t || !ctx.videos.toolbarInfo(t)) return;
    this.showVideoMenu(t, { element: null, atCursor: false });
  }

  closeVideoMenu(): void {
    this.videoMenu = null;
    this.overlay.hide('video');
  }

  /** A choice in the video menu: starts the download in this window's tab. */
  chooseVideo(token: string): void {
    const m = this.videoMenu;
    if (!m || this.overlay.mode !== 'video') return;
    const started = ctx.videos.choose(m.tab, token);
    this.closeVideoMenu();
    if (started) {
      this.scheduleState();
      m.tab.wc?.focus();
    }
  }

  hideVideoButtonOnSite(): void {
    const m = this.videoMenu;
    const site = m ? siteOfUrl(m.tab.url) : null;
    this.closeVideoMenu();
    if (!m || !site) return;
    ctx.videos.hideOnSite(site, this.isPrivate);
    // The button already drawn goes away with the page's next load; reload is not forced.
    m.tab.wc?.focus();
  }

  // ---------------------------------------------------------------- ad blocker shield

  /** The blocked count of a tab changed; the toolbar hears about the active tab only. */
  adCountChanged(tab: Tab): void {
    if (tab !== this.active || this.shieldTimer || this.isClosed) return;
    this.shieldTimer = setTimeout(() => {
      this.shieldTimer = null;
      this.sendShield();
    }, SHIELD_UPDATE_MS);
  }

  /** Engine state, on/off or allowed sites changed. */
  adStateChanged(): void {
    this.scheduleState();
    this.sendShield();
  }

  private sendShield(): void {
    if (this.isClosed || !this.uiReady) return;
    const t = this.active;
    const shield = ctx.adblock.shieldFor(t);
    sendTo(this.ui.webContents, 'ui:shield', { tabId: t?.id ?? -1, shield });
    if (this.overlay.mode === 'shield') {
      if (shield.state === 'none') this.overlay.hide('shield');
      else this.overlay.update({ mode: 'shield', data: { ...shield, private: this.isPrivate } });
    }
  }

  toggleShieldPanel(): void {
    if (this.overlay.mode === 'shield') {
      this.overlay.hide('shield');
      return;
    }
    if (this.overlay.justClosed('shield')) return;
    const shield = ctx.adblock.shieldFor(this.active);
    const a = this.anchors?.shield;
    if (shield.state === 'none' || !a) return;
    this.hideSuggestions();
    const { width } = this.win.getContentBounds();
    const w = 320;
    const bounds = { x: Math.min(width - w - 4, Math.max(4, a.x + a.width - w + 8)), y: a.y + a.height, width: w, height: 214 };
    this.overlay.show({ mode: 'shield', data: { ...shield, private: this.isPrivate } }, bounds, true);
  }

  /** The panel's per-site switch: turns blocking on or off for the site, then reloads. */
  setShieldForSite(blocking: boolean): void {
    const t = this.active;
    const shield = ctx.adblock.shieldFor(t);
    if (!t || !shield.site) return;
    ctx.adblock.setSiteAllowed(shield.site, !blocking, this.isPrivate);
    t.reload();
  }

  // ---------------------------------------------------------------- bookmarks

  toggleBookmark(): void {
    const t = this.active;
    if (!t || !/^(https?|file):/i.test(t.url)) return;
    const existing = ctx.stores.bookmarks.findByUrl(t.url);
    const b = existing ?? ctx.stores.bookmarks.add(t.url, t.title || t.url);
    if (!existing) broadcastBookmarksChanged();
    const a = this.anchors?.star;
    if (!a) return;
    const { width } = this.win.getContentBounds();
    const bounds = { x: Math.min(width - 352, Math.max(4, a.x + a.width - 340)), y: a.y + a.height, width: 348, height: 214 };
    this.overlay.show({ mode: 'bookmark', data: { id: b.id, title: b.title, url: b.url } }, bounds, true);
  }

  // ---------------------------------------------------------------- find

  openFind(): void {
    if (!this.active) return;
    if (!this.findOpen) {
      this.findOpen = true;
      this.layout();
    }
    this.scheduleState();
    this.ui.webContents.focus();
    sendTo(this.ui.webContents, 'ui:focus-find', this.findText);
  }

  find(text: string, forward: boolean, newSearch: boolean): void {
    this.findText = text;
    if (!text) {
      this.findResult = { active: 0, matches: 0 };
      this.scheduleState();
    }
    this.active?.find(text, forward, newSearch);
  }

  foundInPage(tab: Tab, r: Electron.Result): void {
    if (tab !== this.active || !this.findOpen) return;
    this.findResult = { active: r.activeMatchOrdinal, matches: r.matches };
    this.scheduleState();
  }

  closeFind(tab?: Tab): void {
    if (tab && tab !== this.active) return;
    if (!this.findOpen) return;
    this.findOpen = false;
    this.findResult = { active: 0, matches: 0 };
    this.active?.stopFind();
    this.layout();
    this.scheduleState();
    if (!tab) this.active?.wc?.focus();
  }

  get isFindOpen(): boolean {
    return this.findOpen;
  }

  // ---------------------------------------------------------------- fullscreen

  setHtmlFullscreen(tab: Tab, on: boolean): void {
    if (on) {
      if (tab !== this.active) return;
      this.htmlFullscreenTab = tab;
      this.leaveWhenEntered = false;
      if (!this.windowFullscreen) {
        this.enteredFullscreenForHtml = true;
        this.win.setFullScreen(true);
      }
    } else if (this.htmlFullscreenTab === tab) {
      this.htmlFullscreenTab = null;
      this.leftHtmlFullscreen = tab;
      if (this.enteredFullscreenForHtml) {
        // On macOS the window takes a moment to get into fullscreen, and a request to leave
        // during that moment is lost: it leaves once it has arrived instead.
        if (this.windowFullscreen) this.win.setFullScreen(false);
        else this.leaveWhenEntered = true;
      }
      this.enteredFullscreenForHtml = false;
      this.layout();
      // The window is not fullscreen (still animating in, or macOS never took it in, as for a
      // window that is not active): no window event will tell the page it has left, so it is
      // told now. If the window does arrive and leave, leaving tells it again.
      if (!this.windowFullscreen) this.nudgeOutOfFullscreen(tab);
      return;
    }
    this.layout();
  }

  /**
   * Lets the page that left fullscreen know that it has. While macOS animates the window out
   * of fullscreen, Electron tells the page it is still fullscreen, and for a WebContentsView
   * (unlike a BrowserWindow's own page) it does not tell it again when the animation ends:
   * the page kept its fullscreen layout and its exitFullscreen() never finished. Any change
   * of the view's size makes Chromium send the page its current state; both changes happen
   * in one task, so nothing is drawn in between.
   *
   * A nudge that comes too soon after the animation is sometimes not acted on, so the page is
   * asked a moment later whether it still thinks it is fullscreen, and nudged again if so.
   */
  private finishHtmlFullscreenExit(): void {
    const t = this.leftHtmlFullscreen;
    this.leftHtmlFullscreen = null;
    if (t) this.nudgeOutOfFullscreen(t);
  }

  private nudgeOutOfFullscreen(t: Tab, tries = 3): void {
    const view = t.view;
    if (!view || view.webContents.isDestroyed()) return;
    const b = view.getBounds();
    if (b.width < 2) return;
    view.setBounds({ ...b, width: b.width - 1 });
    view.setBounds(b);
    if (tries <= 1) return;
    setTimeout(() => {
      // Gone, or fullscreen again on purpose: nothing to finish.
      if (this.isClosed || t.isDestroyed || t.view !== view || view.webContents.isDestroyed() || this.htmlFullscreenTab === t) return;
      view.webContents
        .executeJavaScriptInIsolatedWorld(1001, [{ code: '!!document.fullscreenElement' }])
        .then((still: unknown) => {
          if (still === true && this.htmlFullscreenTab !== t) this.nudgeOutOfFullscreen(t, tries - 1);
        })
        .catch(() => {});
    }, 300);
  }

  exitHtmlFullscreen(): boolean {
    const t = this.htmlFullscreenTab;
    if (!t) return false;
    t.wc?.executeJavaScriptInIsolatedWorld(1001, [{ code: 'document.fullscreenElement && document.exitFullscreen()' }]).catch(() => {});
    this.setHtmlFullscreen(t, false);
    return true;
  }

  // ---------------------------------------------------------------- zoom

  zoomFor(site: string): number {
    if (this.isPrivate) return this.privateZoom.get(site) ?? 1;
    const v = Number(ctx.stores.site.get(site, 'zoom'));
    return Number.isFinite(v) && v >= 0.25 && v <= 5 ? v : 1;
  }

  saveZoom(site: string, factor: number): void {
    if (this.isPrivate) {
      if (factor === 1) this.privateZoom.delete(site);
      else this.privateZoom.set(site, factor);
      return;
    }
    if (factor === 1) ctx.stores.site.delete(site, 'zoom');
    else ctx.stores.site.set(site, 'zoom', String(factor));
  }

  // ---------------------------------------------------------------- input and menus

  attachShortcuts(wc: WebContents): void {
    wc.on('before-input-event', (event, input) => {
      if (handleShortcut(this, input)) event.preventDefault();
    });
  }

  showContextMenu(tab: Tab, p: Electron.ContextMenuParams): void {
    const wc = tab.wc;
    if (!wc) return;
    const items: MenuItemConstructorOptions[] = [];
    const sep = () => {
      if (items.length && items.at(-1)!.type !== 'separator') items.push({ type: 'separator' });
    };
    const linkOk = p.linkURL && /^(https?|file):/i.test(p.linkURL);
    if (linkOk) {
      items.push({ label: 'Open Link in New Tab', click: () => this.openInNewTab(p.linkURL, false) });
      items.push({ label: 'Copy Link Address', click: () => clipboard.writeText(p.linkURL) });
      sep();
    }
    if (p.mediaType === 'image' && p.srcURL && /^(https?|data|blob):/i.test(p.srcURL)) {
      items.push({ label: 'Save Image As…', click: () => wc.downloadURL(p.srcURL) });
      items.push({ label: 'Copy Image', click: () => wc.copyImageAt(p.x, p.y) });
      if (/^https?:/i.test(p.srcURL)) items.push({ label: 'Open Image in New Tab', click: () => this.openInNewTab(p.srcURL, false) });
      sep();
    }
    if (p.mediaType === 'video' && tab.kind === 'web') {
      const info = ctx.videos.toolbarInfo(tab);
      if (info?.state === 'ready') {
        const element = ctx.videos.elementBySrc(tab, p.srcURL);
        items.push({ label: 'Download Video…', click: () => this.showVideoMenu(tab, { element, atCursor: true }) });
        sep();
      } else if (info?.state === 'blocked') {
        items.push({ label: `${info.service} doesn't allow video downloads`, enabled: false });
        sep();
      }
    }
    if (p.isEditable) {
      items.push({ label: 'Undo', role: 'undo', enabled: p.editFlags.canUndo });
      items.push({ label: 'Redo', role: 'redo', enabled: p.editFlags.canRedo });
      sep();
      items.push({ label: 'Cut', role: 'cut', enabled: p.editFlags.canCut });
      items.push({ label: 'Copy', role: 'copy', enabled: p.editFlags.canCopy });
      items.push({ label: 'Paste', role: 'paste', enabled: p.editFlags.canPaste });
      items.push({ label: 'Select All', role: 'selectAll' });
      if (p.misspelledWord && p.dictionarySuggestions.length) {
        sep();
        for (const s of p.dictionarySuggestions.slice(0, 4)) items.push({ label: s, click: () => wc.replaceMisspelling(s) });
      }
      sep();
    } else if (p.selectionText) {
      items.push({ label: 'Copy', role: 'copy' });
      const q = p.selectionText.trim().slice(0, 200);
      if (q) {
        const engine = ctx.settings.get('searchEngine');
        items.push({
          label: `Search for “${q.length > 30 ? `${q.slice(0, 30)}…` : q}”`,
          click: () => this.openInNewTab(searchUrl(q, engine), true),
        });
      }
      sep();
    }
    if (!linkOk && !p.isEditable && !p.selectionText && p.mediaType !== 'image') {
      items.push({ label: 'Back', enabled: tab.canGoBack(), click: () => tab.goBack() });
      items.push({ label: 'Forward', enabled: tab.canGoForward(), click: () => tab.goForward() });
      items.push({ label: 'Reload', click: () => tab.reload() });
      sep();
      items.push({ label: 'Print…', click: () => wc.print() });
    }
    if (tab.kind === 'web') {
      sep();
      if (viewSourceUrl(tab.url)) items.push({ label: 'View Page Source', click: () => this.openViewSource(tab) });
      items.push({ label: 'Inspect', click: () => tab.inspect({ x: p.x, y: p.y }) });
    }
    while (items.at(-1)?.type === 'separator') items.pop();
    if (items.length === 0) return;
    const top = this.htmlFullscreenTab ? 0 : this.uiHeight();
    Menu.buildFromTemplate(items).popup({ window: this.win, x: p.x, y: p.y + top, frame: p.frame ?? undefined });
  }
}

// ------------------------------------------------------------------ helpers

function defaultBounds(): { width: number; height: number; x?: number; y?: number } {
  const area = screen.getPrimaryDisplay().workArea;
  const width = Math.min(1280, Math.round(area.width * 0.85));
  const height = Math.min(860, Math.round(area.height * 0.88));
  const last = BrowserWindowCtl.lastFocused;
  if (last && !last.isClosed) {
    const b = last.win.getBounds();
    return { width: b.width, height: b.height, x: b.x + 24, y: b.y + 24 };
  }
  return { width, height, x: area.x + Math.round((area.width - width) / 2), y: area.y + Math.round((area.height - height) / 2) };
}

function isOnScreen(b: { x: number; y: number; width: number; height: number }): boolean {
  return screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    return b.x + 100 > a.x && b.x < a.x + a.width - 100 && b.y >= a.y - 20 && b.y < a.y + a.height - 100;
  });
}

let onPrivateClosed: () => void = () => {};
export function setPrivateWindowClosedHandler(fn: () => void): void {
  onPrivateClosed = fn;
}
function onPrivateWindowClosed(): void {
  if (![...BrowserWindowCtl.all.values()].some((w) => w.isPrivate)) onPrivateClosed();
}

export function broadcastBookmarksChanged(): void {
  for (const w of BrowserWindowCtl.all.values()) w.bookmarksChanged();
}

export function allTabs(): Tab[] {
  return [...BrowserWindowCtl.all.values()].flatMap((w) => w.tabs);
}

export function tabForWebContents(wc: WebContents): Tab | null {
  return tabsByWebContents.get(wc.id) ?? null;
}

export function focusedWindow(): BrowserWindowCtl | null {
  const f = BaseWindow.getFocusedWindow();
  if (f) for (const w of BrowserWindowCtl.all.values()) if (w.win === f) return w;
  const l = BrowserWindowCtl.lastFocused;
  return l && !l.isClosed ? l : null;
}

export function openWindow(opts: WindowOptions = {}): BrowserWindowCtl {
  return new BrowserWindowCtl(opts);
}

/** Windows to save in the session file; null keeps the file as it is. */
export function collectSession(): SavedWindow[] | null {
  if (ctx.quitting) return null;
  const wins = [...BrowserWindowCtl.all.values()].filter((w) => !w.isPrivate && !w.closing && !w.isClosed);
  if (wins.length === 0) return null;
  return wins.map((w) => sessionOfWindow(w));
}

export function collectSessionForQuit(): SavedWindow[] | null {
  const wins = [...BrowserWindowCtl.all.values()].filter((w) => !w.isPrivate && !w.isClosed && !w.closing);
  if (wins.length === 0) return null;
  return wins.map((w) => sessionOfWindow(w));
}

function sessionOfWindow(w: BrowserWindowCtl): SavedWindow {
  const normal = w.win.isMaximized() || w.win.isFullScreen() ? w.win.getNormalBounds() : w.win.getBounds();
  return {
    bounds: normal,
    maximized: w.win.isMaximized(),
    activeIndex: Math.max(0, w.active ? w.tabs.indexOf(w.active) : 0),
    tabs: w.tabs.map((t) => t.snapshot()),
  };
}

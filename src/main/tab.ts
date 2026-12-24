// One browser tab. A tab is a model plus an optional WebContentsView: a sleeping tab
// (or one restored lazily at startup) keeps only its saved data and no renderer at all.
import { WebContentsView, type WebContents, type NavigationEntry, type Event as ElectronEvent } from 'electron';
import { ctx } from './context.ts';
import { DEVTOOLS_ENABLED, PRELOAD_PAGE } from './env.ts';
import { registerSender, unregisterSender } from './ipc.ts';
import { fetchFavicon } from './favicon.ts';
import { guardNavigation } from './security.ts';
import { NEW_TAB_URL, internalPageOf, isBlockedUrl, securityOf, siteKey, viewSourceTarget, type Security } from '../shared/url.ts';
import type { SavedEntry, SavedTab } from '../shared/session.ts';
import type { TabInfo } from '../shared/types.ts';
import type { BrowserWindowCtl } from './window.ts';

export type ViewKind = 'web' | 'internal';

/** Isolated world for the browser's own page queries, so page scripts cannot see or alter them. */
const ISOLATED_WORLD = 1001;

const UNSAVED_INPUT_JS = `(() => {
  if (window.__tbEdited) return true;
  for (const e of document.querySelectorAll('input, textarea, select')) {
    if (e.disabled || e.readOnly) continue;
    if (e.tagName === 'SELECT') { for (const o of e.options) if (o.selected !== o.defaultSelected) return true; continue; }
    const t = (e.type || '').toLowerCase();
    if (['hidden', 'submit', 'button', 'reset', 'image', 'search', 'range', 'color', 'file'].includes(t)) continue;
    if (t === 'checkbox' || t === 'radio') { if (e.checked !== e.defaultChecked) return true; continue; }
    if (e.value !== e.defaultValue && e.value.trim() !== '') return true;
  }
  return false;
})()`;

/** Marks contenteditable edits (e.g. web mail composers) that have no "defaultValue". */
const WATCH_EDITS_JS = `(() => {
  if (window.__tbWatching) return; window.__tbWatching = true;
  document.addEventListener('input', (e) => {
    const t = e.target; if (t && t.isContentEditable) window.__tbEdited = true;
  }, true);
  document.addEventListener('submit', () => { window.__tbEdited = false; }, true);
})()`;

const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];

export interface TabError {
  kind: 'network' | 'cert' | 'crash' | 'blocked';
  code: number;
  description: string;
  url: string;
}

interface CrossKindHistory {
  kind: ViewKind;
  entries: SavedEntry[];
  index: number;
}

let nextTabId = 1;

/** webContents id to tab, for permission and download lookups. */
export const tabsByWebContents = new Map<number, Tab>();

/** Input that gives a page permission to open a popup, as Chromium's user activation does. */
const ACTIVATING_INPUT = new Set(['mouseDown', 'mouseUp', 'rawKeyDown', 'keyDown', 'char', 'touchEnd', 'gestureTap']);

export interface TabOptions {
  url?: string;
  /** Restore from a saved tab without loading it (lazy restore). */
  saved?: SavedTab;
  pinned?: boolean;
  /** Adopt a webContents created by window.open(). */
  webContents?: WebContents;
  /** The user asked for this address themselves (allows view-source: of a web page). */
  userStarted?: boolean;
}

export class Tab {
  readonly id = nextTabId++;
  readonly win: BrowserWindowCtl;
  view: WebContentsView | null = null;
  kind: ViewKind | null = null;
  errorView: WebContentsView | null = null;
  error: TabError | null = null;

  url = NEW_TAB_URL;
  title = 'New Tab';
  favicon: string | null = null;
  pinned = false;
  muted = false;
  audible = false;
  loading = false;
  crashed = false;
  /** Camera, microphone or screen capture granted to the current document. */
  capturing = false;
  downloads = 0;
  lastActive = Date.now();
  zoomFactor = 1;
  /** Navigation history, scroll and favicon kept while the tab has no view. */
  saved: SavedTab | null = null;
  /** Ad blocker: requests and popups blocked on the current page (memory only). */
  adBlocked = 0;
  /** The top-level address the ad blocker decides by, set as soon as navigation starts. */
  adTopUrl = '';
  /** Last click, tap or key press in the page, for the popup rule. */
  lastUserInput = 0;
  /** Set on a popup tab until its first navigation, which is checked against the filters. */
  popupOpener: { tab: Tab; url: string } | null = null;

  private certErrorUrl: string | null = null;
  private crossBack: CrossKindHistory | null = null;
  private crossForward: CrossKindHistory | null = null;
  private lastCommittedUrl = '';
  private pendingScroll: { x: number; y: number } | null = null;
  private cleanups: (() => void)[] = [];
  private faviconRequest = 0;
  private destroyed = false;
  private destroyingView = false;

  constructor(win: BrowserWindowCtl, opts: TabOptions = {}) {
    this.win = win;
    this.pinned = opts.pinned ?? false;
    if (opts.saved) {
      const s = opts.saved;
      this.saved = s;
      this.url = s.url;
      this.title = s.title || s.url;
      this.favicon = s.favicon ?? null;
      this.pinned = s.pinned;
      this.muted = s.muted;
      this.lastActive = s.lastActive || Date.now();
    } else if (opts.webContents) {
      this.adopt(opts.webContents);
    } else {
      this.navigate(opts.url ?? NEW_TAB_URL, opts.userStarted);
    }
  }

  get wc(): WebContents | null {
    return this.view && !this.view.webContents.isDestroyed() ? this.view.webContents : null;
  }

  get asleep(): boolean {
    return this.view === null && this.saved !== null;
  }

  get isPrivate(): boolean {
    return this.win.isPrivate;
  }

  get security(): Security {
    if (this.error?.kind === 'cert') return 'cert-error';
    return securityOf(this.url, this.certErrorUrl === this.url);
  }

  info(): TabInfo {
    return {
      id: this.id,
      title: this.title,
      url: this.url,
      favicon: this.favicon,
      pinned: this.pinned,
      muted: this.muted,
      audible: this.audible,
      loading: this.loading,
      asleep: this.asleep,
      crashed: this.crashed,
    };
  }

  canGoBack(): boolean {
    const wc = this.wc;
    if (wc) return wc.navigationHistory.canGoBack() || this.crossBack !== null;
    const s = this.saved;
    return !!s && s.index > 0;
  }

  canGoForward(): boolean {
    const wc = this.wc;
    if (wc) return wc.navigationHistory.canGoForward() || this.crossForward !== null;
    const s = this.saved;
    return !!s && s.index >= 0 && s.index < s.entries.length - 1;
  }

  // ---------------------------------------------------------------- views

  private webPreferences(kind: ViewKind): Electron.WebPreferences {
    const common: Electron.WebPreferences = {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // Not Node (the sandbox has none): this makes website preloads also run in iframes,
      // so the video button works on embedded players. Each preload limits itself.
      nodeIntegrationInSubFrames: kind === 'web',
      nodeIntegrationInWorker: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      webviewTag: false,
      // Inspect works on websites only; TreeBrower's own pages keep developer tools off
      // outside development. They are created only when the user opens them.
      devTools: kind === 'web' || DEVTOOLS_ENABLED,
      backgroundThrottling: true,
      safeDialogs: true,
      navigateOnDragDrop: false,
      spellcheck: kind === 'web',
      // Keyboard focus moves only when TreeBrower or the user moves it. By default a view
      // takes focus whenever it navigates, so a page finishing its load (a new tab page, a
      // background tab) would take the keys the user is typing into the address bar.
      focusOnNavigation: false,
    };
    if (kind === 'internal') return { ...common, session: ctx.uiSession, preload: PRELOAD_PAGE };
    return { ...common, session: this.win.webSession };
  }

  private createView(kind: ViewKind, adopt?: WebContents): WebContents {
    this.destroyView();
    const view = adopt
      ? new WebContentsView({ webContents: adopt })
      : new WebContentsView({ webPreferences: this.webPreferences(kind) });
    // Web pages expect a white canvas; only TreeBrower's own pages follow the theme.
    view.setBackgroundColor(kind === 'web' ? '#FFFFFF' : this.win.themeBackground());
    this.view = view;
    this.kind = kind;
    this.crashed = false;
    const wc = view.webContents;
    const wcId = wc.id;
    tabsByWebContents.set(wcId, this);
    this.cleanups.push(() => {
      if (tabsByWebContents.get(wcId) === this) tabsByWebContents.delete(wcId);
    });
    this.attachListeners(wc, kind);
    wc.setAudioMuted(this.muted);
    if (this.win.active === this) this.win.showActiveTab();
    return wc;
  }

  /** Close the renderer and drop every listener and reference, so its memory is freed. */
  private destroyView(): void {
    const view = this.view;
    if (!view) return;
    this.destroyingView = true;
    ctx.videos.forget(this, view.webContents.id);
    for (const c of this.cleanups.splice(0)) c();
    this.win.detachView(view);
    const wc = view.webContents;
    if (!wc.isDestroyed()) {
      unregisterSender(wc);
      ctx.permissions.cancelForWebContents(wc);
      wc.close({ waitForBeforeUnload: false });
    }
    this.view = null;
    this.kind = null;
    this.adBlocked = 0;
    this.adTopUrl = '';
    this.popupOpener = null;
    this.audible = false;
    this.loading = false;
    this.capturing = false;
    this.destroyingView = false;
  }

  private on<T extends unknown[]>(wc: WebContents, event: string, fn: (...args: T) => void): void {
    const emitter = wc as unknown as NodeJS.EventEmitter;
    const listener = fn as (...args: unknown[]) => void;
    emitter.on(event, listener);
    this.cleanups.push(() => emitter.removeListener(event, listener));
  }

  private attachListeners(wc: WebContents, kind: ViewKind): void {
    if (kind === 'internal') {
      const page = internalPageOf(this.url);
      if (page) registerSender(wc, page, this.win.id);
    }

    guardNavigation(wc, this);
    this.win.attachShortcuts(wc);

    wc.setWindowOpenHandler((details) => this.win.handleWindowOpen(this, details));

    this.on(wc, 'did-start-loading', () => {
      this.loading = true;
      this.win.tabChanged(this);
    });
    this.on(wc, 'did-stop-loading', () => {
      this.loading = false;
      this.adTopUrl = '';
      this.win.tabChanged(this);
    });

    this.on(wc, 'did-start-navigation', (e: ElectronEvent<{ isMainFrame: boolean; isSameDocument: boolean; url: string }>) => {
      if (!e.isMainFrame || e.isSameDocument) return;
      if (this.error && this.error.kind !== 'crash') this.hideError();
      // A new page: the ad blocker decides by its address, and the shield count restarts.
      this.adTopUrl = e.url;
      ctx.adblock.resetCount(this);
      ctx.videos.forget(this);
    });

    if (kind === 'web') {
      this.on(wc, 'input-event', (_e: unknown, input: Electron.InputEvent) => {
        if (ACTIVATING_INPUT.has(input.type)) this.lastUserInput = Date.now();
      });
    }

    this.on(wc, 'did-navigate', (_e: unknown, url: string) => this.onCommitted(wc, url, false));
    this.on(wc, 'did-navigate-in-page', (_e: unknown, url: string, isMainFrame: boolean) => {
      if (isMainFrame) this.onCommitted(wc, url, true);
    });

    this.on(wc, 'page-title-updated', (_e: unknown, title: string) => {
      this.title = title || this.url;
      if (this.kind === 'web' && !this.isPrivate) ctx.stores.history.updateTitle(this.url, title);
      this.win.tabChanged(this);
    });

    this.on(wc, 'page-favicon-updated', (_e: unknown, favicons: string[]) => {
      void this.updateFavicon(favicons);
    });

    this.on(wc, 'dom-ready', () => {
      if (this.kind === 'web') {
        wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD, [{ code: WATCH_EDITS_JS }]).catch(() => {});
      }
    });

    this.on(wc, 'did-finish-load', () => {
      const s = this.pendingScroll;
      if (!s) return;
      this.pendingScroll = null;
      const code = `(() => { if (window.scrollY === 0 && window.scrollX === 0) window.scrollTo(${s.x}, ${s.y}); })()`;
      wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD, [{ code }]).catch(() => {});
    });

    this.on(wc, 'did-fail-load', (_e: unknown, code: number, description: string, url: string, isMainFrame: boolean) => {
      // -3 is ERR_ABORTED: the user stopped, or another navigation replaced this one.
      if (!isMainFrame || code === -3) return;
      const cert = code <= -200 && code > -300;
      if (cert) this.certErrorUrl = url;
      this.url = url;
      this.title = url;
      this.favicon = null;
      this.showError({ kind: cert ? 'cert' : 'network', code, description, url });
    });

    this.on(wc, 'render-process-gone', (_e: unknown, details: Electron.RenderProcessGoneDetails) => {
      if (this.destroyingView || this.destroyed || details.reason === 'clean-exit') return;
      this.crashed = true;
      this.loading = false;
      this.audible = false;
      this.showError({ kind: 'crash', code: details.exitCode, description: details.reason, url: this.url });
    });

    this.on(wc, 'audio-state-changed', (e: ElectronEvent<{ audible: boolean }>) => {
      this.audible = e.audible;
      this.win.tabChanged(this);
    });

    this.on(wc, 'enter-html-full-screen', () => this.win.setHtmlFullscreen(this, true));
    this.on(wc, 'leave-html-full-screen', () => this.win.setHtmlFullscreen(this, false));

    this.on(wc, 'found-in-page', (_e: unknown, r: Electron.Result) => this.win.foundInPage(this, r));

    this.on(wc, 'context-menu', (_e: unknown, params: Electron.ContextMenuParams) => this.win.showContextMenu(this, params));

    this.on(wc, 'zoom-changed', (_e: unknown, dir: 'in' | 'out') => this.zoom(dir === 'in' ? 1 : -1));
  }

  private onCommitted(wc: WebContents, committed: string, sameDocument: boolean): void {
    // A source view commits the page's own URL; getURL() keeps the view-source: prefix.
    const shown = wc.getURL();
    const url = viewSourceTarget(shown) ? shown : committed;
    // Every new document is a visit; in-page changes (pushState) only when the URL changed.
    const isVisit = !sameDocument || url !== this.lastCommittedUrl;
    this.lastCommittedUrl = url;
    this.url = url;
    // Committed: from now on the tab's own address is what the ad blocker decides by.
    this.adTopUrl = '';
    if (!sameDocument) {
      this.capturing = false;
      this.crashed = false;
      if (this.certErrorUrl !== url) this.certErrorUrl = null;
      if (this.error?.kind !== 'crash') this.hideError();
      this.applySavedZoom();
      this.win.closeFind(this);
      ctx.permissions.cancelForWebContents(wc);
    }
    const title = wc.getTitle();
    if (title && !title.startsWith(`${url.split('#')[0]}`)) this.title = title;
    else if (!sameDocument) this.title = url;
    if (this.kind === 'web' && !this.isPrivate && isVisit) {
      ctx.stores.history.addVisit(url, title && title !== url ? title : '');
    }
    if (this.kind === 'internal') {
      this.favicon = null;
      const page = internalPageOf(url);
      if (page) registerSender(wc, page, this.win.id);
    }
    this.win.tabChanged(this, true);
  }

  private async updateFavicon(urls: string[]): Promise<void> {
    if (this.kind !== 'web' || urls.length === 0) return;
    const req = ++this.faviconRequest;
    const pageUrl = this.url;
    const data = await fetchFavicon(this.win.webSession, urls);
    if (req !== this.faviconRequest || this.destroyed || !data) return;
    this.favicon = data;
    if (!this.isPrivate) {
      ctx.stores.favicons.set(pageUrl, data);
      if (ctx.stores.bookmarks.findByUrl(pageUrl)) {
        ctx.stores.bookmarks.invalidate();
        this.win.bookmarksChanged();
      }
    }
    this.win.tabChanged(this);
  }

  // ---------------------------------------------------------------- developer tools

  /**
   * Open developer tools for a website, in their own window, at the clicked element if
   * given. They exist only while open: closing them destroys their webContents.
   */
  inspect(at?: { x: number; y: number }): void {
    const wc = this.wc;
    if (!wc || !this.canInspect) return;
    if (!wc.isDevToolsOpened()) wc.openDevTools({ mode: 'detach', activate: true });
    if (at) wc.inspectElement(Math.round(at.x), Math.round(at.y));
    else wc.devToolsWebContents?.focus();
  }

  /** F12 and the menu: open developer tools, or close them if open. */
  toggleDevTools(): void {
    const wc = this.wc;
    if (!wc || !this.canInspect) return;
    if (wc.isDevToolsOpened()) wc.closeDevTools();
    else this.inspect();
  }

  /** Websites only, outside development builds. */
  get canInspect(): boolean {
    return this.kind === 'web' || (this.kind === 'internal' && DEVTOOLS_ENABLED);
  }

  // ---------------------------------------------------------------- navigation

  /**
   * Load a URL that has already been parsed and checked. Switches session if needed.
   * `userStarted` allows view-source: of an http(s) page, which pages can never open.
   */
  navigate(url: string, userStarted = false): void {
    if (isBlockedUrl(url) && !(userStarted && viewSourceTarget(url))) return;
    const kind: ViewKind = internalPageOf(url) ? 'internal' : 'web';
    this.saved = null;
    this.crossForward = null;
    if (this.view && this.kind !== kind) {
      const wc = this.wc!;
      this.crossBack = {
        kind: this.kind!,
        entries: wc.navigationHistory.getAllEntries().map(toSavedEntry),
        index: wc.navigationHistory.getActiveIndex(),
      };
    }
    this.hideError();
    if (!this.view || this.kind !== kind) {
      this.url = url;
      this.createView(kind);
    }
    this.url = url;
    if (kind === 'internal') {
      this.title = titleForInternal(url);
      this.favicon = null;
      const page = internalPageOf(url);
      if (page) registerSender(this.wc!, page, this.win.id);
    }
    this.wc!.loadURL(url).catch(() => {
      /* failures surface through did-fail-load */
    });
    this.win.tabChanged(this, true);
  }

  private adopt(wc: WebContents): void {
    this.createView('web', wc);
    this.url = wc.getURL() || 'about:blank';
    this.title = this.url;
  }

  goBack(): void {
    const wc = this.wc;
    if (!wc) {
      if (this.saved && this.saved.index > 0) {
        this.saved = { ...this.saved, index: this.saved.index - 1 };
        this.wake();
      }
      return;
    }
    if (wc.navigationHistory.canGoBack()) {
      wc.navigationHistory.goBack();
      return;
    }
    const cross = this.crossBack;
    if (!cross || cross.entries.length === 0) return;
    this.crossBack = null;
    this.crossForward = this.currentHistory();
    this.switchTo(cross);
  }

  private currentHistory(): CrossKindHistory | null {
    const wc = this.wc;
    if (!wc || !this.kind) return null;
    return {
      kind: this.kind,
      entries: wc.navigationHistory.getAllEntries().map(toSavedEntry),
      index: wc.navigationHistory.getActiveIndex(),
    };
  }

  /** Swap to the other session's view and restore its history (back/forward across kinds). */
  private switchTo(cross: CrossKindHistory): void {
    const entry = cross.entries[cross.index] ?? cross.entries.at(-1)!;
    this.url = entry.url;
    this.title = entry.title || entry.url;
    this.createView(cross.kind);
    this.restoreEntries(cross.entries, cross.index);
    this.win.tabChanged(this, true);
  }

  goForward(): void {
    const wc = this.wc;
    if (!wc) {
      if (this.saved && this.saved.index < this.saved.entries.length - 1) {
        this.saved = { ...this.saved, index: this.saved.index + 1 };
        this.wake();
      }
      return;
    }
    if (wc.navigationHistory.canGoForward()) {
      wc.navigationHistory.goForward();
      return;
    }
    const cross = this.crossForward;
    if (!cross || cross.entries.length === 0) return;
    this.crossForward = null;
    this.crossBack = this.currentHistory();
    this.switchTo(cross);
  }

  reload(ignoreCache = false): void {
    if (this.asleep) return this.wake();
    const wc = this.wc;
    if (!wc) return this.navigate(this.url, true);
    this.hideError();
    this.crashed = false;
    if (this.error?.kind === 'crash' || wc.isCrashed()) {
      this.error = null;
    }
    if (ignoreCache) wc.reloadIgnoringCache();
    else wc.reload();
  }

  stop(): void {
    this.wc?.stop();
  }

  // ---------------------------------------------------------------- sleep / wake

  /** Is anything typed into the page that would be lost? Errors count as "yes", to be safe. */
  async hasUnsavedInput(): Promise<boolean> {
    const wc = this.wc;
    if (!wc || this.kind !== 'web') return false;
    try {
      const r = await withTimeout(wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD, [{ code: UNSAVED_INPUT_JS }]), 1000);
      return r === true;
    } catch {
      return true;
    }
  }

  private async readScroll(): Promise<{ x: number; y: number }> {
    const wc = this.wc;
    if (!wc || this.kind !== 'web') return { x: 0, y: 0 };
    try {
      const r = (await withTimeout(
        wc.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD, [{ code: '[window.scrollX, window.scrollY]' }]),
        500,
      )) as unknown;
      if (Array.isArray(r) && r.every((n) => typeof n === 'number' && Number.isFinite(n))) {
        return { x: Math.max(0, r[0]), y: Math.max(0, r[1]) };
      }
    } catch {
      /* unresponsive page: keep 0,0 */
    }
    return { x: 0, y: 0 };
  }

  /** Save the tab and destroy its webContents. Caller has checked the sleep rules. */
  async sleep(): Promise<boolean> {
    if (!this.view || this.destroyed || this.error) return false;
    const scroll = await this.readScroll();
    if (!this.view || this.destroyed || this.win.active === this) return false;
    if (this.wc?.isDevToolsOpened()) return false;
    this.saved = this.snapshotWithScroll(scroll);
    this.destroyView();
    this.crossBack = null;
    this.crossForward = null;
    this.win.tabChanged(this, true);
    return true;
  }

  /** Recreate the renderer for a sleeping or lazily restored tab. */
  wake(): void {
    const s = this.saved;
    if (!s || this.view || this.destroyed) return;
    this.saved = null;
    const entries = s.entries.length > 0 ? s.entries : [{ url: s.url, title: s.title }];
    const index = s.index >= 0 && s.index < entries.length ? s.index : entries.length - 1;
    const current = entries[index]!;
    const kind: ViewKind = internalPageOf(current.url) ? 'internal' : 'web';
    this.url = current.url;
    this.createView(kind);
    this.pendingScroll = s.scrollY > 0 || s.scrollX > 0 ? { x: s.scrollX, y: s.scrollY } : null;
    this.restoreEntries(entries, index);
    this.win.tabChanged(this, true);
  }

  private restoreEntries(entries: SavedEntry[], index: number): void {
    const wc = this.wc!;
    // A view-source: entry got into the history only because the user opened it.
    const usable = entries.filter((e) => !isBlockedUrl(e.url) || viewSourceTarget(e.url));
    const sameKind = usable.filter((e) => (internalPageOf(e.url) ? 'internal' : 'web') === this.kind);
    const list = sameKind.length > 0 ? sameKind : [{ url: this.url, title: this.title }];
    const target = entries[index];
    let idx = target ? list.indexOf(target) : -1;
    if (idx < 0) idx = list.length - 1;
    if (this.kind === 'internal') {
      const page = internalPageOf(list[idx]!.url);
      if (page) registerSender(wc, page, this.win.id);
    }
    // Chromium cannot restore a view-source: entry; load it again instead.
    if (viewSourceTarget(list[idx]!.url)) {
      wc.loadURL(list[idx]!.url).catch(() => {});
      return;
    }
    wc.navigationHistory
      .restore({ entries: list.map(toNavigationEntry), index: idx })
      .catch(() => wc.loadURL(list[idx]!.url).catch(() => {}));
  }

  private snapshotWithScroll(scroll: { x: number; y: number }): SavedTab {
    const base = this.snapshot();
    return { ...base, scrollX: scroll.x, scrollY: scroll.y };
  }

  /** Everything needed to recreate this tab later. */
  snapshot(): SavedTab {
    const wc = this.wc;
    if (!wc) {
      const s = this.saved;
      return {
        url: this.url,
        title: this.title,
        ...(this.favicon ? { favicon: this.favicon } : {}),
        pinned: this.pinned,
        muted: this.muted,
        entries: s?.entries ?? [{ url: this.url, title: this.title }],
        index: s?.index ?? 0,
        scrollX: s?.scrollX ?? 0,
        scrollY: s?.scrollY ?? 0,
        lastActive: this.lastActive,
      };
    }
    let entries = wc.navigationHistory.getAllEntries().map(toSavedEntry);
    let index = wc.navigationHistory.getActiveIndex();
    if (entries.length === 0) {
      entries = [{ url: this.url, title: this.title }];
      index = 0;
    }
    // History entries hold a source view's page URL; keep the current one a source view.
    if (viewSourceTarget(this.url) && entries[index]) entries[index] = { url: this.url, title: this.title };
    // Keep at most 50 entries around the current one.
    if (entries.length > 50) {
      const start = Math.max(0, Math.min(index - 40, entries.length - 50));
      entries = entries.slice(start, start + 50);
      index -= start;
    }
    return {
      url: this.url,
      title: this.title,
      ...(this.favicon ? { favicon: this.favicon } : {}),
      pinned: this.pinned,
      muted: this.muted,
      entries,
      index,
      scrollX: 0,
      scrollY: 0,
      lastActive: this.lastActive,
    };
  }

  // ---------------------------------------------------------------- errors

  private showError(err: TabError): void {
    this.error = err;
    this.loading = false;
    if (!this.errorView) {
      const view = new WebContentsView({ webPreferences: { ...this.webPreferences('internal'), spellcheck: false } });
      view.setBackgroundColor(this.win.themeBackground());
      const wc = view.webContents;
      registerSender(wc, 'error', this.win.id);
      this.win.attachShortcuts(wc);
      guardNavigation(wc, this);
      wc.setWindowOpenHandler(() => ({ action: 'deny' }));
      wc.loadURL('treebrower://error/').catch(() => {});
      this.errorView = view;
    } else {
      this.errorView.webContents.send('error:update');
    }
    if (this.win.active === this) this.win.showActiveTab();
    this.win.tabChanged(this, true);
  }

  hideError(): void {
    const view = this.errorView;
    this.error = null;
    if (!view) return;
    this.errorView = null;
    this.win.detachView(view);
    const wc = view.webContents;
    if (!wc.isDestroyed()) {
      unregisterSender(wc);
      wc.close();
    }
    if (this.win.active === this) this.win.showActiveTab();
  }

  // ---------------------------------------------------------------- page actions

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.wc?.setAudioMuted(muted);
    this.win.tabChanged(this, true);
  }

  private applySavedZoom(): void {
    const wc = this.wc;
    if (!wc || this.kind !== 'web') return;
    const key = siteKey(this.url);
    const factor = key ? this.win.zoomFor(key) : 1;
    this.zoomFactor = factor;
    if (Math.abs(wc.getZoomFactor() - factor) > 0.001) wc.setZoomFactor(factor);
  }

  /** +1 zoom in, -1 zoom out, 0 reset. Remembered per site. */
  zoom(direction: 1 | -1 | 0): void {
    const wc = this.wc;
    if (!wc) return;
    const cur = wc.getZoomFactor();
    let next = 1;
    if (direction !== 0) {
      const idx = ZOOM_STEPS.findIndex((z) => z >= cur - 0.001);
      const at = idx < 0 ? ZOOM_STEPS.length - 1 : idx;
      const exact = Math.abs(ZOOM_STEPS[at]! - cur) < 0.01;
      const nextIdx = direction > 0 ? (exact ? at + 1 : at) : at - 1;
      next = ZOOM_STEPS[Math.max(0, Math.min(ZOOM_STEPS.length - 1, nextIdx))]!;
    }
    wc.setZoomFactor(next);
    this.zoomFactor = next;
    const key = this.kind === 'web' ? siteKey(this.url) : null;
    if (key) this.win.saveZoom(key, next);
    this.win.tabChanged(this);
  }

  find(text: string, forward: boolean, newSearch: boolean): void {
    const wc = this.wc;
    if (!wc) return;
    if (!text) {
      wc.stopFindInPage('clearSelection');
      return;
    }
    wc.findInPage(text, { forward, findNext: newSearch, matchCase: false });
  }

  stopFind(): void {
    this.wc?.stopFindInPage('clearSelection');
  }

  destroy(): void {
    if (this.destroyed) return;
    this.hideError();
    this.destroyView();
    this.destroyed = true;
    this.saved = null;
    this.crossBack = null;
    this.crossForward = null;
  }

  get isDestroyed(): boolean {
    return this.destroyed;
  }
}

function toSavedEntry(e: NavigationEntry): SavedEntry {
  return e.pageState ? { url: e.url, title: e.title, pageState: e.pageState } : { url: e.url, title: e.title };
}

function toNavigationEntry(e: SavedEntry): NavigationEntry {
  return e.pageState ? { url: e.url, title: e.title, pageState: e.pageState } : { url: e.url, title: e.title };
}

export function titleForInternal(url: string): string {
  switch (internalPageOf(url)) {
    case 'newtab': return 'New Tab';
    case 'history': return 'History';
    case 'bookmarks': return 'Bookmarks';
    case 'downloads': return 'Downloads';
    case 'settings': return 'Settings';
    default: return 'TreeBrower';
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

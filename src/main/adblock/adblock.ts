// The ad and tracker blocker. One engine lives in the main process and is shared by the
// normal and private website sessions; it is never attached to the browser UI session.
//
// Decisions use the top-level page's site (its registrable domain), so allowing a site
// covers its subdomains and every ad request made on its pages. The main page
// navigation itself is never blocked.
import { ipcMain, type IpcMainInvokeEvent, type Session, type WebContents } from 'electron';
import { mkdir, readFile, rename, rm, stat, open } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'tldts-experimental';
import { Request, type FiltersEngine } from '@ghostery/adblocker';
import { FILTERS_DIR, PRELOAD_ADBLOCK } from '../env.ts';
import { siteOfUrl } from '../../shared/site.ts';
import { loadAndCheck, type BlockMode } from './lists.ts';
import { cosmeticMessage, type CosmeticMessage } from './messages.ts';
import { scopedScriptlet } from './scriptlets.ts';
import { tabsByWebContents, type Tab } from '../tab.ts';
import type { ShieldInfo } from '../../shared/types.ts';
import type { RequestHandlers } from '../web-request.ts';

export type EngineState = 'loading' | 'ready' | 'error';
export type EngineSource = 'cache' | 'bundled' | null;

/** How long a click or key press counts as permission to open a popup (Chromium uses 5 s). */
export const USER_ACTIVATION_MS = 5000;
/** Longest a website request waits for the engine at startup before going through unfiltered. */
const MAX_HOLD_MS = 3000;
/** Cosmetic-filter calls a page may make per second; extra calls are dropped. */
const COSMETIC_CALLS_PER_SECOND = 20;

const CH_INJECT = '@ghostery/adblocker/inject-cosmetic-filters';
const CH_MUTATION = '@ghostery/adblocker/is-mutation-observer-enabled';
const CH_ACTIVATION = 'treebrower/adblock-activation';

export interface AdBlockStore {
  allowedSites(): string[];
  setAllowed(site: string, allowed: boolean): void;
}

export interface AdBlockHooks {
  /** On/off, mode, allowed sites or engine state changed: every shield needs redrawing. */
  stateChanged(): void;
  /** A tab's blocked count changed. */
  countChanged(tab: Tab): void;
}

function bundledMeta(): { builtAt: number } {
  try {
    const meta = JSON.parse(readFileSync(join(FILTERS_DIR, 'filters.json'), 'utf8')) as { builtAt?: string };
    return { builtAt: meta.builtAt ? Date.parse(meta.builtAt) || 0 : 0 };
  } catch {
    return { builtAt: 0 };
  }
}

function isWebUrl(url: string): boolean {
  return url.startsWith('http://') || url.startsWith('https://');
}

function safeUrl(get: () => string | undefined): string {
  try {
    return get() ?? '';
  } catch {
    return '';
  }
}

export class AdBlocker {
  state: EngineState = 'loading';
  source: EngineSource = null;
  /** When the engine in use was compiled: the update time, or the bundled build time. */
  engineTime = 0;
  /** Why the saved engine was not used, if it was rejected at load. */
  cacheProblem: string | null = null;
  loadError: string | null = null;
  /** How long the last engine load took (file read, checks and decoding), in ms. */
  loadMs = 0;

  private engine: FiltersEngine | null = null;
  private mode: BlockMode;
  private enabled: boolean;
  private readonly allowed: Set<string>;
  /** Per-site choices made in private windows; forgotten when the last one closes. */
  private readonly privateChoices = new Map<string, boolean>();
  private waiting: (() => void)[] = [];
  private loadToken = 0;
  private readonly rate = new WeakMap<WebContents, { start: number; n: number }>();
  private readonly cacheDir: string;
  private readonly store: AdBlockStore;
  private readonly hooks: AdBlockHooks;

  constructor(opts: { cacheDir: string; mode: BlockMode; enabled: boolean; store: AdBlockStore; hooks: AdBlockHooks }) {
    this.cacheDir = opts.cacheDir;
    this.mode = opts.mode;
    this.enabled = opts.enabled;
    this.store = opts.store;
    this.hooks = opts.hooks;
    this.allowed = new Set(opts.store.allowedSites());
  }

  get currentMode(): BlockMode {
    return this.mode;
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  cachePath(mode: BlockMode = this.mode): string {
    return join(this.cacheDir, `engine-${mode}.bin`);
  }

  // ------------------------------------------------------------------ engine

  /**
   * Loads the saved engine for the current mode, or the bundled one if there is no saved
   * engine or it is damaged or from another library version. Website requests that
   * arrive meanwhile wait (at most MAX_HOLD_MS).
   */
  async load(): Promise<void> {
    const token = ++this.loadToken;
    const mode = this.mode;
    const t0 = performance.now();
    if (this.state !== 'loading') {
      this.state = 'loading';
      this.hooks.stateChanged();
    }
    let engine: FiltersEngine | null = null;
    let source: EngineSource = null;
    let time = 0;
    let cacheProblem: string | null = null;
    const cache = this.cachePath(mode);
    try {
      const [bytes, st] = await Promise.all([readFile(cache), stat(cache)]);
      engine = loadAndCheck(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)).engine;
      source = 'cache';
      time = st.mtimeMs;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        cacheProblem = String(e instanceof Error ? e.message : e);
        console.warn(`[adblock] saved engine rejected, using the bundled one: ${cacheProblem}`);
        await rm(cache, { force: true }).catch(() => {});
      }
    }
    let loadError: string | null = null;
    if (!engine) {
      try {
        const bytes = await readFile(join(FILTERS_DIR, `${mode}.bin`));
        engine = loadAndCheck(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)).engine;
        source = 'bundled';
        time = bundledMeta().builtAt;
      } catch (e) {
        loadError = String(e instanceof Error ? e.message : e);
        console.error(`[adblock] could not load the bundled engine; blocking is off: ${loadError}`);
      }
    }
    if (token !== this.loadToken) return; // a newer load (mode change) superseded this one
    this.engine = engine;
    this.source = source;
    this.engineTime = time;
    this.cacheProblem = cacheProblem;
    this.loadError = loadError;
    this.loadMs = Math.round(performance.now() - t0);
    this.state = engine ? 'ready' : 'error';
    this.release();
    this.hooks.stateChanged();
  }

  /** Benchmarks only: run with no engine at all, to measure what the engine costs. */
  runWithoutEngine(): void {
    this.loadToken++;
    this.engine = null;
    this.state = 'ready';
    this.release();
    this.hooks.stateChanged();
  }

  /** Puts a freshly downloaded and checked engine into use. */
  useEngine(mode: BlockMode, engine: FiltersEngine, time: number): void {
    if (mode !== this.mode) return;
    this.loadToken++;
    this.engine = engine;
    this.source = 'cache';
    this.engineTime = time;
    this.cacheProblem = null;
    this.loadError = null;
    this.state = 'ready';
    this.release();
    this.hooks.stateChanged();
  }

  /** Saves an engine atomically: written to a temporary file, flushed, then renamed. */
  async saveEngine(mode: BlockMode, bytes: Uint8Array): Promise<number> {
    await mkdir(this.cacheDir, { recursive: true });
    const path = this.cachePath(mode);
    const tmp = `${path}.${process.pid}.tmp`;
    const fh = await open(tmp, 'w');
    try {
      await fh.writeFile(bytes);
      await fh.sync();
    } finally {
      await fh.close();
    }
    try {
      await rename(tmp, path);
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
    return (await stat(path)).mtimeMs;
  }

  private release(): void {
    for (const go of this.waiting.splice(0)) go();
  }

  private settled(): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const i = this.waiting.indexOf(go);
        if (i >= 0) this.waiting.splice(i, 1);
        resolve();
      }, MAX_HOLD_MS);
      const go = () => {
        clearTimeout(timer);
        resolve();
      };
      this.waiting.push(go);
    });
  }

  // ------------------------------------------------------------------ settings

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    this.hooks.stateChanged();
  }

  setMode(mode: BlockMode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    void this.load();
  }

  /** Whether blocking is off for this site (in private windows, private choices win). */
  isAllowed(site: string | null, isPrivate: boolean): boolean {
    if (!site) return false;
    if (isPrivate) {
      const choice = this.privateChoices.get(site);
      if (choice !== undefined) return choice;
    }
    return this.allowed.has(site);
  }

  /** The shield's per-site switch. Private windows only remember it until they close. */
  setSiteAllowed(site: string, allowed: boolean, isPrivate: boolean): void {
    if (isPrivate) {
      this.privateChoices.set(site, allowed);
    } else {
      if (allowed) this.allowed.add(site);
      else this.allowed.delete(site);
      this.store.setAllowed(site, allowed);
    }
    this.hooks.stateChanged();
  }

  allowedSites(): string[] {
    return [...this.allowed].sort();
  }

  clearPrivate(): void {
    if (this.privateChoices.size === 0) return;
    this.privateChoices.clear();
    this.hooks.stateChanged();
  }

  /** Blocking applies to pages of this URL right now. */
  filtersUrl(topUrl: string, isPrivate: boolean): boolean {
    return this.enabled && this.engine !== null && !this.isAllowed(siteOfUrl(topUrl), isPrivate);
  }

  private filtersTab(tab: Tab): boolean {
    return tab.kind === 'web' && this.filtersUrl(tab.adTopUrl || tab.url, tab.isPrivate);
  }

  shieldFor(tab: Tab | null): ShieldInfo {
    if (!tab || (tab.kind !== 'web' && !tab.asleep) || !isWebUrl(tab.url)) return { state: 'none', blocked: 0, site: null };
    const site = siteOfUrl(tab.url);
    const blocked = tab.adBlocked;
    if (this.state === 'error') return { state: 'error', blocked, site };
    if (!this.enabled) return { state: 'off', blocked, site };
    if (this.isAllowed(site, tab.isPrivate)) return { state: 'off-site', blocked, site };
    return { state: 'on', blocked, site };
  }

  // ------------------------------------------------------------------ network

  /** The request and header handlers for one website session. */
  handlersFor(isPrivate: boolean): RequestHandlers {
    return {
      beforeRequest: (d) => (this.state === 'loading' ? this.settled().then(() => this.beforeRequest(d, isPrivate)) : this.beforeRequest(d, isPrivate)),
      headersReceived: (d) => this.headersReceived(d, isPrivate),
    };
  }

  /** A new page started loading in the tab. */
  resetCount(tab: Tab): void {
    if (tab.adBlocked === 0) return;
    tab.adBlocked = 0;
    this.hooks.countChanged(tab);
  }

  private count(tab: Tab | undefined): void {
    if (!tab) return;
    tab.adBlocked++;
    this.hooks.countChanged(tab);
  }

  private beforeRequest(d: Electron.OnBeforeRequestListenerDetails, isPrivate: boolean): Electron.CallbackResponse {
    const tab = d.webContentsId !== undefined ? tabsByWebContents.get(d.webContentsId) : undefined;
    if (d.resourceType === 'mainFrame') {
      // Never block the page itself; only popups that match the filters (see openedPopup).
      if (!tab) return {};
      tab.adTopUrl = d.url;
      const opener = tab.popupOpener;
      if (opener) {
        tab.popupOpener = null;
        if (this.popupMatches(d.url, opener.url, isPrivate)) {
          this.count(opener.tab.isDestroyed ? undefined : opener.tab);
          setImmediate(() => tab.win.closeTab(tab));
          return { cancel: true };
        }
      }
      return {};
    }
    const engine = this.engine;
    if (!engine || !this.enabled) return {};
    const topUrl = tab ? tab.adTopUrl || tab.url : d.initiatorOrigin || d.referrer;
    if (this.isAllowed(siteOfUrl(topUrl), isPrivate)) return {};

    // The document making the request: the parent for frames, else the frame itself.
    let sourceUrl = d.resourceType === 'subFrame' ? safeUrl(() => d.frame?.parent?.url) : safeUrl(() => d.frame?.url);
    if (!isWebUrl(sourceUrl)) sourceUrl = topUrl;
    const request = Request.fromRawDetails({
      requestId: String(d.id),
      tabId: d.webContentsId ?? 0,
      url: d.url,
      type: d.resourceType as Parameters<typeof Request.fromRawDetails>[0]['type'],
      sourceUrl,
    });
    const { redirect, match } = engine.match(request);
    if (redirect) {
      this.count(tab);
      return { redirectURL: redirect.dataUrl };
    }
    if (match) {
      this.count(tab);
      return { cancel: true };
    }
    return {};
  }

  private headersReceived(d: Electron.OnHeadersReceivedListenerDetails, isPrivate: boolean): Electron.HeadersReceivedResponse {
    if (d.resourceType !== 'mainFrame' && d.resourceType !== 'subFrame') return {};
    const engine = this.engine;
    if (!engine || !this.enabled) return {};
    const tab = d.webContentsId !== undefined ? tabsByWebContents.get(d.webContentsId) : undefined;
    const topUrl = d.resourceType === 'mainFrame' ? d.url : tab ? tab.adTopUrl || tab.url : d.referrer;
    if (this.isAllowed(siteOfUrl(topUrl), isPrivate)) return {};
    const csp = engine.getCSPDirectives(Request.fromRawDetails({
      requestId: String(d.id), url: d.url, type: d.resourceType, sourceUrl: d.referrer,
    }));
    if (csp === undefined) return {};
    // Added as one more policy header. Each policy is enforced on its own, so the site's
    // own policies keep their full strength (merging them into one would not).
    const headers = { ...(d.responseHeaders ?? {}) };
    const key = Object.keys(headers).find((n) => n.toLowerCase() === 'content-security-policy') ?? 'Content-Security-Policy';
    headers[key] = [...(headers[key] ?? []), csp];
    return { responseHeaders: headers };
  }

  // ------------------------------------------------------------------ popups

  private popupMatches(url: string, openerUrl: string, isPrivate: boolean): boolean {
    const engine = this.engine;
    if (!engine || !this.enabled || !isWebUrl(url)) return false;
    if (this.isAllowed(siteOfUrl(openerUrl), isPrivate)) return false;
    // The library has no "popup" request type; an ad popup is matched the way an ad frame
    // from the same address would be.
    const r = Request.fromRawDetails({ url, type: 'subFrame' as never, sourceUrl: isWebUrl(openerUrl) ? openerUrl : url });
    return engine.match(r).match;
  }

  /**
   * Decides a window.open() or target=_blank from a web page. Blocked: popups opened
   * without a recent click or key press, and popups whose address matches the filters.
   * A click-opened popup with a blank address is checked again when it first navigates.
   */
  allowPopup(opener: Tab, url: string): boolean {
    if (!this.filtersTab(opener)) return true;
    const activated = Date.now() - opener.lastUserInput <= USER_ACTIVATION_MS;
    if (!activated || this.popupMatches(url, opener.url, opener.isPrivate)) {
      this.count(opener);
      return false;
    }
    return true;
  }

  // ------------------------------------------------------------------ cosmetic filters

  /** Registers the cosmetic-filter preload in a website session. */
  installPreload(ses: Session): void {
    ses.registerPreloadScript({ id: 'treebrower-adblock', type: 'frame', filePath: PRELOAD_ADBLOCK });
  }

  /** IPC from the cosmetic preload. Only a web tab's own main frame is answered. */
  registerIpc(): void {
    ipcMain.handle(CH_INJECT, (event, _url: unknown, msg: unknown) => this.injectCosmetics(event, msg));
    // Trusted clicks and key presses in the top frame (see preload/adblock.ts).
    ipcMain.on(CH_ACTIVATION, (event) => {
      const wc = event.sender;
      const tab = tabsByWebContents.get(wc.id);
      const frame = event.senderFrame;
      if (!tab || tab.kind !== 'web' || tab.wc !== wc || !frame) return;
      if (frame.processId !== wc.mainFrame.processId || frame.routingId !== wc.mainFrame.routingId) return;
      tab.lastUserInput = Date.now();
    });
    ipcMain.handle(CH_MUTATION, (event) => {
      const frame = this.trustedFrame(event);
      return !!frame && this.filtersUrl(frame.url, frame.tab.isPrivate);
    });
  }

  private trustedFrame(event: IpcMainInvokeEvent): { url: string; tab: Tab; wc: WebContents } | null {
    const wc = event.sender;
    const tab = tabsByWebContents.get(wc.id);
    if (!tab || tab.kind !== 'web' || tab.wc !== wc) return null;
    const frame = event.senderFrame;
    const main = wc.mainFrame;
    if (!frame || frame.processId !== main.processId || frame.routingId !== main.routingId) return null;
    const url = safeUrl(() => frame.url);
    if (!isWebUrl(url)) return null;
    // A page that floods these calls is ignored for the rest of the second.
    const now = Date.now();
    const r = this.rate.get(wc);
    if (!r || now - r.start >= 1000) this.rate.set(wc, { start: now, n: 1 });
    else if (++r.n > COSMETIC_CALLS_PER_SECOND) return null;
    return { url, tab, wc };
  }

  private injectCosmetics(event: IpcMainInvokeEvent, rawMsg: unknown): void {
    const f = this.trustedFrame(event);
    const engine = this.engine;
    if (!f || !engine || !this.filtersUrl(f.url, f.tab.isPrivate)) return;
    let msg: CosmeticMessage | undefined;
    try {
      msg = cosmeticMessage(rawMsg);
    } catch {
      return;
    }
    const parsed = parse(f.url);
    const first = msg === undefined;
    const { active, styles, scripts } = engine.getCosmeticsFilters({
      domain: parsed.domain || '',
      hostname: parsed.hostname || '',
      url: f.url,
      classes: msg?.classes,
      hrefs: msg?.hrefs,
      ids: msg?.ids,
      getBaseRules: first,
      getInjectionRules: first,
      getExtendedRules: false,
      getRulesFromHostname: first,
      getRulesFromDOM: !first,
      callerContext: { frameId: event.frameId, processId: event.processId },
    });
    if (active === false) return;
    if (styles.length > 0) f.wc.insertCSS(styles, { cssOrigin: 'user' }).catch(() => {});
    // Scriptlets from uBlock Origin's resources (they defuse ad scripts); main world only.
    // Each one runs in its own function scope, as uBlock Origin runs them: they declare
    // helpers (functions, and `class JSONPath`) at their top level, and as separate
    // top-level scripts those would clash with each other and with the page's globals.
    const frame = event.senderFrame;
    for (const s of scripts) frame?.executeJavaScript(scopedScriptlet(s)).catch(() => {});
  }
}

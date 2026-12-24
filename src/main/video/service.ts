// Video downloads from web pages: notices videos and playlists in the responses a tab gets
// (through the shared request handler, never reading video data), hears from the video
// preload which <video> elements play, decides where the Download button may appear, and
// runs the video menu. Playlist reading and downloading live in the download engine bundle,
// loaded only when a page plays a video.
import { ipcMain, screen, type IpcMainEvent, type IpcMainInvokeEvent, type Session, type WebContents } from 'electron';
import { ctx } from '../context.ts';
import { PRELOAD_VIDEO } from '../env.ts';
import { tabsByWebContents, type Tab } from '../tab.ts';
import { siteOfUrl } from '../../shared/site.ts';
import { blockedServiceOf, mediaKindOf, mayFetchFor, videoFileName, type MediaKind } from '../../shared/video.ts';
import type { RequestHandlers } from '../web-request.ts';
import type { VideoMenuGroup, VideoMenuPayload, VideoToolbarInfo } from '../../shared/types.ts';
import type { AnalyzeHints, SourceAnalysis, VideoChoice } from '../dl/engine.ts';

export const CH_VIDEO_SEEN = 'treebrower/video-seen';
export const CH_VIDEO_CLICK = 'treebrower/video-click';

const MAX_SOURCES = 40;
const MAX_ELEMENTS = 16;
const MAX_GROUPS = 4;
const ANALYZE_TIMEOUT_MS = 12_000;
const TOKEN_TTL_MS = 10 * 60_000;

interface Source {
  url: string;
  kind: MediaKind;
  /** "processId:routingId" of the frame that loaded it; '' if unknown. */
  frame: string;
  size: number;
  contentType: string;
  at: number;
}

/** A <video> element the preload told us about. */
interface Element {
  key: string;
  frame: string;
  frameUrl: string;
  src: string;
  width: number;
  height: number;
  duration: number;
  /** The preload may show its button: the element was checked and something can be offered. */
  offered: boolean;
  at: number;
}

interface TabVideos {
  sources: Source[];
  elements: Map<string, Element>;
  /** A blocked service seen on this page (a video played). */
  blocked: string | null;
  analyses: Map<string, Promise<SourceAnalysis>>;
}

interface Choice {
  tab: Tab;
  choice: VideoChoice;
  title: string;
  pageUrl: string;
  at: number;
}

interface SeenMessage {
  doc: string;
  id: number;
  src: string;
  width: number;
  height: number;
  duration: number;
  live: boolean;
  encrypted: boolean;
  /** Tiny, a silent looping background or a muted preview: never offered. */
  ignored: boolean;
}

const frameKey = (f: { processId: number; routingId: number } | null | undefined) => (f ? `${f.processId}:${f.routingId}` : '');

function header(headers: Record<string, string[]> | undefined, name: string): string {
  if (!headers) return '';
  for (const k of Object.keys(headers)) if (k.toLowerCase() === name) return headers[k]?.[0] ?? '';
  return '';
}

/** The whole file's size from a full or partial (206) response; 0 if unknown. */
function responseSize(status: number, headers: Record<string, string[]> | undefined): number {
  if (status === 206) {
    const m = /\/(\d+)\s*$/.exec(header(headers, 'content-range'));
    return m ? Number(m[1]) : 0;
  }
  const n = Number(header(headers, 'content-length'));
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function isSeenMessage(x: unknown): x is SeenMessage {
  const m = x as SeenMessage;
  const num = (n: unknown, max: number) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= max;
  return !!m && typeof m === 'object'
    && typeof m.doc === 'string' && /^[a-z0-9]{8,32}$/.test(m.doc)
    && Number.isInteger(m.id) && m.id >= 0 && m.id < 1_000_000
    && typeof m.src === 'string' && m.src.length <= 8192
    && num(m.width, 100_000) && num(m.height, 100_000)
    && (num(m.duration, 1e9) || m.duration === -1)
    && typeof m.live === 'boolean' && typeof m.encrypted === 'boolean' && typeof m.ignored === 'boolean';
}

function formatSize(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

export class VideoService {
  private readonly tabs = new Map<number, TabVideos>();
  private readonly choices = new Map<string, Choice>();
  private hidden: Set<string>;
  private readonly privateHidden = new Set<string>();
  private nextToken = 1;
  /** Notifies the window that a tab's toolbar icon may have changed. */
  private readonly changed: (tab: Tab) => void;

  constructor(changed: (tab: Tab) => void) {
    this.changed = changed;
    this.hidden = new Set(ctx.stores.site.videoHidden());
  }

  // ---------------------------------------------------------------- setup

  /** Request observer and preload for a website session (normal or private). */
  install(ses: Session): RequestHandlers {
    ses.registerPreloadScript({ id: 'treebrower-video', type: 'frame', filePath: PRELOAD_VIDEO });
    return { observeHeaders: (d) => this.observe(d) };
  }

  registerIpc(): void {
    ipcMain.handle(CH_VIDEO_SEEN, (event, msg: unknown) => this.seen(event, msg));
    ipcMain.on(CH_VIDEO_CLICK, (event, msg: unknown) => this.clicked(event, msg));
  }

  // ---------------------------------------------------------------- detection

  private observe(d: Electron.OnHeadersReceivedListenerDetails): void {
    if (!d.webContentsId || d.method !== 'GET' || d.statusCode < 200 || d.statusCode >= 300) return;
    // Videos come as media requests; playlists through fetch/XHR (players) or as media.
    if (d.resourceType !== 'media' && d.resourceType !== 'xhr' && d.resourceType !== 'other') return;
    const kind = mediaKindOf(d.url, header(d.responseHeaders, 'content-type'));
    if (!kind || (kind === 'file' && d.resourceType !== 'media')) return;
    const tab = tabsByWebContents.get(d.webContentsId);
    if (!tab || tab.kind !== 'web') return;
    const v = this.stateOf(tab, true)!;
    const existing = v.sources.find((s) => s.url === d.url);
    const size = responseSize(d.statusCode, d.responseHeaders);
    if (existing) {
      existing.at = Date.now();
      if (size) existing.size = size;
      return;
    }
    v.sources.push({ url: d.url, kind, frame: frameKey(d.frame), size, contentType: header(d.responseHeaders, 'content-type'), at: Date.now() });
    if (v.sources.length > MAX_SOURCES) v.sources.shift();
    if (v.elements.size === 0 && tab.win.active === tab) this.changed(tab);
  }

  private stateOf(tab: Tab, create = false): TabVideos | null {
    const id = tab.wc?.id;
    if (id === undefined) return null;
    let v = this.tabs.get(id);
    if (!v && create) {
      v = { sources: [], elements: new Map(), blocked: null, analyses: new Map() };
      this.tabs.set(id, v);
    }
    return v ?? null;
  }

  /** A new page in the tab, or the tab slept or closed: forget its videos. */
  forget(tab: Tab, wcId = tab.wc?.id): void {
    if (wcId === undefined || !this.tabs.delete(wcId)) return;
    for (const [token, c] of this.choices) if (c.tab === tab) this.choices.delete(token);
    if (tab.win.active === tab) this.changed(tab);
  }

  // ---------------------------------------------------------------- the preload

  /** The web tab and frame a preload message came from, or null. */
  private senderOf(event: IpcMainEvent | IpcMainInvokeEvent): { tab: Tab; frame: Electron.WebFrameMain } | null {
    const wc = event.sender;
    const tab = tabsByWebContents.get(wc.id);
    const frame = event.senderFrame;
    if (!tab || tab.kind !== 'web' || tab.wc !== wc || !frame || frame.isDestroyed()) return null;
    if (!/^https?:/i.test(frame.url) && !/^https?:/i.test(tab.url)) return null;
    return { tab, frame };
  }

  private buttonAllowed(tab: Tab): boolean {
    if (!ctx.settings.get('showVideoButton')) return false;
    const site = siteOfUrl(tab.url);
    return !site || !(tab.isPrivate ? this.privateHidden.has(site) || this.hidden.has(site) : this.hidden.has(site));
  }

  /** A video in the page has its size and length: may it show the button? */
  private async seen(event: IpcMainInvokeEvent, msg: unknown): Promise<boolean> {
    const from = this.senderOf(event);
    if (!from || !isSeenMessage(msg)) return false;
    const { tab, frame } = from;
    const v = this.stateOf(tab, true)!;
    const fk = frameKey(frame);
    const key = `${fk}/${msg.doc}/${msg.id}`;
    const blocked = blockedServiceOf([tab.url, frame.url, msg.src, ...v.sources.filter((s) => s.frame === fk).map((s) => s.url)]);
    if (blocked) {
      const first = !v.blocked;
      v.blocked = blocked;
      if (first && tab.win.active === tab) this.changed(tab);
      return false;
    }
    let el = v.elements.get(key);
    if (!el) {
      el = { key, frame: fk, frameUrl: frame.url, src: '', width: 0, height: 0, duration: 0, offered: false, at: 0 };
      v.elements.set(key, el);
      if (v.elements.size > MAX_ELEMENTS) v.elements.delete(v.elements.keys().next().value!);
    }
    Object.assign(el, { src: msg.src, width: msg.width, height: msg.height, duration: msg.duration, frameUrl: frame.url, at: Date.now(), offered: false });
    if (msg.encrypted || msg.live || msg.ignored) {
      this.changed(tab);
      return false;
    }
    const groups = await this.groupsFor(tab, [el]);
    // The page may have moved on while the playlist was read.
    if (this.stateOf(tab) !== v || v.elements.get(key) !== el) return false;
    el.offered = groups.some((g) => g.items.length > 0);
    if (tab.win.active === tab) this.changed(tab);
    return el.offered && this.buttonAllowed(tab);
  }

  private clicked(event: IpcMainEvent, msg: unknown): void {
    const from = this.senderOf(event);
    const m = msg as { doc?: unknown; id?: unknown; keyboard?: unknown };
    if (!from || !m || typeof m.doc !== 'string' || !Number.isInteger(m.id) || typeof m.keyboard !== 'boolean') return;
    const v = this.stateOf(from.tab);
    const el = v?.elements.get(`${frameKey(from.frame)}/${m.doc}/${m.id as number}`);
    if (!el || !el.offered) return;
    from.tab.win.showVideoMenu(from.tab, { element: el.key, atCursor: !m.keyboard });
  }

  // ---------------------------------------------------------------- toolbar and menu

  toolbarInfo(tab: Tab | null): VideoToolbarInfo {
    if (!tab || tab.kind !== 'web') return null;
    const v = this.stateOf(tab);
    if (!v) return null;
    const offered = [...v.elements.values()].filter((e) => e.offered).length;
    if (offered > 0) return { state: 'ready', count: offered };
    if (v.blocked) return { state: 'blocked', service: v.blocked };
    // No <video> reported (for example one inside a closed shadow root): offer what was seen.
    if (v.elements.size === 0 && v.sources.length > 0) return { state: 'ready', count: 1 };
    return null;
  }

  /** The element whose source is this address (for the context menu on a video). */
  elementBySrc(tab: Tab, src: string): string | null {
    const v = this.stateOf(tab);
    if (!v || !src) return null;
    for (const e of v.elements.values()) if (e.offered && e.src === src) return e.key;
    return null;
  }

  /** Builds the menu for one element, or for every video on the page. */
  async menu(tab: Tab, element: string | null): Promise<VideoMenuPayload> {
    const base: VideoMenuPayload = {
      state: 'none', title: tab.title || 'video', site: siteOfUrl(tab.url), service: null, groups: [], uncertain: false, private: tab.isPrivate,
    };
    const v = this.stateOf(tab);
    if (!v) return base;
    if (v.blocked && !element) return { ...base, state: 'blocked', service: v.blocked };
    const one = element ? v.elements.get(element) : null;
    const els = one ? [one] : [...v.elements.values()].filter((e) => e.offered).slice(-MAX_GROUPS);
    const groups = await this.groupsFor(tab, els, true);
    if (this.stateOf(tab) !== v) return base;
    const uncertain = groups.length > 1 && els.length <= 1;
    if (groups.length > 1) groups.forEach((g, i) => { g.name = g.name || `Video ${i + 1}`; });
    return { ...base, state: groups.length ? 'ready' : 'none', groups, uncertain };
  }

  /**
   * The menu groups for elements. Each element maps to its own file, or, when it plays a
   * stream (blob: address), to the playlists its frame loaded. Without elements, to every
   * source seen. `named` adds "Video N · size" names when there are several.
   */
  private async groupsFor(tab: Tab, els: Element[], named = false): Promise<VideoMenuGroup[]> {
    const v = this.stateOf(tab);
    if (!v) return [];
    const wanted: { el: Element | null; sources: Source[] }[] = [];
    if (els.length === 0) wanted.push({ el: null, sources: v.sources.slice() });
    for (const el of els) wanted.push({ el, sources: this.sourcesFor(v, el) });
    const engine = ctx.downloads.loadEngine();
    const ses = tab.win.webSession;
    const groups: VideoMenuGroup[] = [];
    for (const w of wanted) {
      const hints: AnalyzeHints = { pageUrl: tab.url, duration: w.el?.duration ?? 0, width: w.el?.width ?? 0, height: w.el?.height ?? 0 };
      const results = await Promise.all(w.sources.map(async (s) => ({ s, r: await this.analyze(v, ses, engine, s, hints) })));
      // Media playlists a master playlist lists are offered through the master.
      const children = new Set(results.flatMap((x) => x.r.children));
      const usable = results.filter((x) => !children.has(x.s.url));
      const withOptions = usable.filter((x) => x.r.options.length > 0);
      const label = (i: number) =>
        named && (w.el ? els.length > 1 : withOptions.length > 1) ? `Video ${groups.length + i + 1}${w.el?.height ? ` · ${w.el.width}×${w.el.height}` : ''}` : '';
      if (withOptions.length === 0) {
        const problem = usable.map((x) => x.r.problem).find((p) => p) ?? (usable.length ? 'unsupported' : null);
        if (problem && w.el) groups.push({ name: '', items: [], problem });
        continue;
      }
      withOptions.slice(0, MAX_GROUPS).forEach((x, i) => {
        groups.push({
          name: label(i),
          problem: null,
          items: x.r.options.map((o) => ({
            token: this.remember(tab, o.choice),
            label: o.label, format: o.format, size: o.size, estimated: o.estimated, audioOnly: o.audioOnly,
          })),
        });
      });
    }
    return groups.slice(0, MAX_GROUPS);
  }

  /** The sources that belong to an element: its own file, else its frame's playlists. */
  private sourcesFor(v: TabVideos, el: Element): Source[] {
    if (/^https?:/i.test(el.src)) {
      const own = v.sources.find((s) => s.url === el.src);
      if (own) return [own];
      const kind = mediaKindOf(el.src, '');
      if (kind) return [{ url: el.src, kind, frame: el.frame, size: 0, contentType: '', at: el.at }];
    }
    const streams = (list: Source[]) => list.filter((s) => s.kind !== 'file').sort((a, b) => b.at - a.at);
    const inFrame = streams(v.sources.filter((s) => s.frame === el.frame));
    if (inFrame.length) return inFrame;
    return streams(v.sources);
  }

  private analyze(v: TabVideos, ses: Session, engine: ReturnType<typeof ctx.downloads.loadEngine>, s: Source, hints: AnalyzeHints): Promise<SourceAnalysis> {
    if (!mayFetchFor(hints.pageUrl, s.url)) return Promise.resolve({ options: [], problem: 'unsupported', children: [] });
    const key = `${s.url}|${hints.width}x${hints.height}|${Math.round(hints.duration)}`;
    let p = v.analyses.get(key);
    if (!p) {
      const timeout = new Promise<SourceAnalysis>((resolve) => {
        const t = setTimeout(() => resolve({ options: [], problem: 'error', children: [] }), ANALYZE_TIMEOUT_MS);
        t.unref?.();
      });
      p = Promise.race([engine.analyzeSource(ses, s, hints), timeout]);
      v.analyses.set(key, p);
      // A failed read may work later (for example after the network comes back).
      p.then((r) => { if (r.problem === 'error') v.analyses.delete(key); }, () => v.analyses.delete(key));
    }
    return p;
  }

  private remember(tab: Tab, choice: VideoChoice): string {
    const now = Date.now();
    for (const [t, c] of this.choices) if (now - c.at > TOKEN_TTL_MS) this.choices.delete(t);
    const token = `v${this.nextToken++}`;
    this.choices.set(token, { tab, choice, title: tab.title, pageUrl: tab.url, at: now });
    return token;
  }

  /** The person picked a quality in the menu of this window. */
  choose(tab: Tab | null, token: string): boolean {
    const c = this.choices.get(token);
    if (!c || !tab || c.tab !== tab || !tab.wc) return false;
    this.choices.delete(token);
    const filename = videoFileName(c.title, c.choice.ext);
    if (c.choice.type === 'file') {
      const wc = tab.wc;
      if (!wc || !mayFetchFor(c.pageUrl, c.choice.url)) return false;
      ctx.downloads.expect(c.choice.url, { filename, kind: 'video', pageUrl: c.pageUrl });
      wc.downloadURL(c.choice.url, { headers: { Referer: c.pageUrl } });
      return true;
    }
    ctx.downloads.startVideo({ plan: c.choice.plan, filename, isPrivate: tab.isPrivate, tab, url: c.choice.plan.kind === 'hls' ? (c.choice.plan.video ?? c.choice.plan.audio!) : c.choice.plan.manifest });
    return true;
  }

  // ---------------------------------------------------------------- hidden sites

  hideOnSite(site: string, isPrivate: boolean): void {
    if (isPrivate) this.privateHidden.add(site);
    else {
      this.hidden.add(site);
      ctx.stores.site.setVideoHidden(site, true);
    }
  }

  unhideSite(site: string): void {
    this.hidden.delete(site);
    ctx.stores.site.setVideoHidden(site, false);
  }

  hiddenSites(): string[] {
    return [...this.hidden].sort();
  }

  /** The last private window closed: forget the sites hidden in it. */
  clearPrivate(): void {
    this.privateHidden.clear();
  }

  /** Where the menu opens for a click on the in-page button: at the mouse pointer. */
  static cursorIn(win: Electron.BaseWindow): { x: number; y: number } {
    const p = screen.getCursorScreenPoint();
    const b = win.getContentBounds();
    return { x: p.x - b.x, y: p.y - b.y };
  }

  /** For tests: the sources seen in a tab. */
  sourcesOf(wc: WebContents): { url: string; kind: MediaKind }[] {
    return (this.tabs.get(wc.id)?.sources ?? []).map((s) => ({ url: s.url, kind: s.kind }));
  }

  static formatSize = formatSize;
}

// Every IPC endpoint, with the roles allowed to call it and the shape of its input.
import { app, dialog, type WebContents } from 'electron';
import { ctx } from './context.ts';
import { onInvoke, onMessage, senderRole, sendTo, sendToRole, type Caller } from './ipc.ts';
import { BrowserWindowCtl, broadcastBookmarksChanged, tabForWebContents } from './window.ts';
import { popupMainMenu, popupTabMenu } from './menu.ts';
import { openInternal } from './commands.ts';
import { rangeStart } from './db/stores.ts';
import { SLEEP_CHOICES, SETTING_KEYS } from './settings.ts';
import { SEARCH_ENGINES, getSearchEngine, internalPageOf } from '../shared/url.ts';
import { v, webUrl } from '../shared/validate.ts';
import type { AdblockInfo, ClearKind, ClearRange, PermissionKind } from '../shared/types.ts';
import { siteOfInput } from '../shared/site.ts';
import { MAX_TORRENT_FILE_BYTES, MAX_TORRENT_FILES } from '../shared/torrent.ts';
import type { Tab } from './tab.ts';

const rect = v.obj({ x: v.num(-10000, 100000), y: v.num(-10000, 100000), width: v.num(0, 100000), height: v.num(0, 100000) });
const id = v.obj({ id: v.int(-1e9, 1e9) });
const none = v.none();
const RANGES = ['hour', 'day', 'week', 'month', 'all'] as const;
const CLEAR_KINDS = ['history', 'cookies', 'cache', 'downloads', 'permissions', 'zoom'] as const;
const PERMS = ['camera', 'microphone', 'geolocation', 'notifications'] as const;
const PAGES = ['newtab', 'history', 'bookmarks', 'downloads', 'settings'] as const;

function winOf(c: Caller): BrowserWindowCtl | null {
  const w = BrowserWindowCtl.all.get(c.windowId);
  return w && !w.isClosed ? w : null;
}

function tabOf(c: Caller, tabId: number): { w: BrowserWindowCtl; t: Tab } | null {
  const w = winOf(c);
  const t = w?.tabs.find((x) => x.id === tabId);
  return w && t ? { w, t } : null;
}

/** The tab that hosts an internal page or error page. */
function callerTab(sender: WebContents): Tab | null {
  const direct = tabForWebContents(sender);
  if (direct) return direct;
  for (const w of BrowserWindowCtl.all.values()) {
    for (const t of w.tabs) if (t.errorView?.webContents === sender) return t;
  }
  return null;
}

function openFromPage(c: Caller, url: string, newTab: boolean): void {
  const w = winOf(c);
  const tab = callerTab(c.sender);
  if (!w || !tab) return;
  if (newTab) w.openInNewTab(url, false);
  else tab.navigate(url);
}

function broadcastSettings(): void {
  sendToRole('settings', 'settings:changed', null);
  sendToRole('downloads', 'settings:changed', null);
  sendToRole('newtab', 'bookmarks:changed', null);
}

export function notifyBookmarksChanged(): void {
  broadcastBookmarksChanged();
  sendToRole('bookmarks', 'bookmarks:changed', null);
  sendToRole('newtab', 'bookmarks:changed', null);
}

/** A SHA-256 in hex (any case, spaces around allowed), or '' to only compute it. */
const sha256Hex = (x: unknown, p = 'expected'): string => {
  const t = v.str(80)(x, p).trim().toLowerCase();
  if (t !== '' && !/^[0-9a-f]{64}$/.test(t)) throw new Error(`${p}: not a SHA-256`);
  return t;
};

/** A pending torrent's token: 32 hex characters made in main. */
const token = (x: unknown, p = 'token'): string => {
  const t = v.str(32, 32)(x, p);
  if (!/^[0-9a-f]{32}$/.test(t)) throw new Error(`${p}: bad token`);
  return t;
};

/** A dropped .torrent file's bytes (the page never sends a path). */
const torrentBytes = (x: unknown, p = 'bytes'): Uint8Array => {
  if (!(x instanceof Uint8Array) || x.length === 0 || x.length > MAX_TORRENT_FILE_BYTES) throw new Error(`${p}: bad torrent file`);
  return x;
};

let downloadsTimer: ReturnType<typeof setTimeout> | null = null;
/**
 * At most two updates a second, and only to a downloads page that can be seen (the active
 * tab of a shown window). A hidden page reloads its list when it is shown again.
 */
export function notifyDownloadsChanged(): void {
  if (downloadsTimer) return;
  downloadsTimer = setTimeout(() => {
    downloadsTimer = null;
    for (const w of BrowserWindowCtl.all.values()) {
      const t = w.active;
      if (t && t.wc && w.isVisible() && senderRole(t.wc) === 'downloads') sendTo(t.wc, 'downloads:changed', null);
      w.scheduleState();
    }
  }, 500);
}

export function registerIpcHandlers(): void {
  // ------------------------------------------------------------ browser UI
  onMessage('ui:ready', ['ui'], none, (_i, c) => winOf(c)?.uiDidRender());
  onMessage('ui:anchors', ['ui'], v.obj({ omnibox: rect, site: rect, star: rect, shield: rect, video: rect }), (a, c) => winOf(c)?.setAnchors(a));
  onMessage('ui:focus-content', ['ui'], none, (_i, c) => winOf(c)?.active?.wc?.focus());

  onMessage('tab:new', ['ui'], none, (_i, c) => winOf(c)?.newTab());
  onMessage('tab:activate', ['ui'], id, ({ id: tid }, c) => {
    const r = tabOf(c, tid);
    if (r) r.w.setActive(r.t);
  });
  onMessage('tab:close', ['ui'], id, ({ id: tid }, c) => {
    const r = tabOf(c, tid);
    if (r) r.w.closeTab(r.t);
  });
  onMessage('tab:move', ['ui'], v.obj({ id: v.int(), index: v.int(0, 10000) }), ({ id: tid, index }, c) => {
    const r = tabOf(c, tid);
    if (r) r.w.moveTab(r.t, index);
  });
  onMessage('tab:mute', ['ui'], id, ({ id: tid }, c) => {
    const r = tabOf(c, tid);
    if (r) r.t.setMuted(!r.t.muted);
  });
  onMessage('tab:menu', ['ui'], v.obj({ id: v.int(), x: v.num(), y: v.num() }), ({ id: tid, x, y }, c) => {
    const r = tabOf(c, tid);
    if (r) popupTabMenu(r.w, r.t, x, y);
  });

  onMessage('nav:back', ['ui'], none, (_i, c) => winOf(c)?.active?.goBack());
  onMessage('nav:forward', ['ui'], none, (_i, c) => winOf(c)?.active?.goForward());
  onMessage('nav:reload', ['ui'], v.optional(v.bool()), (hard, c) => winOf(c)?.active?.reload(hard === true));
  onMessage('nav:stop', ['ui'], none, (_i, c) => winOf(c)?.active?.stop());
  onMessage('nav:home', ['ui'], none, (_i, c) => winOf(c)?.goHome());
  onMessage('nav:go', ['ui'], v.obj({ text: v.str(8192), newTab: v.bool() }), ({ text, newTab }, c) => {
    const w = winOf(c);
    if (!w) return;
    w.hideSuggestions();
    w.navigateInput(text, w.active, newTab);
  });

  onMessage('omni:input', ['ui'], v.obj({ text: v.str(8192) }), ({ text }, c) => winOf(c)?.omniInput(text));
  onMessage('omni:select', ['ui'], v.obj({ index: v.int(-1, 50) }), ({ index }, c) => winOf(c)?.omniSelect(index));
  onMessage('omni:pick', ['ui', 'overlay'], v.obj({ index: v.int(0, 50), newTab: v.bool() }), ({ index, newTab }, c) =>
    winOf(c)?.omniPick(index, newTab),
  );
  onMessage('omni:close', ['ui'], none, (_i, c) => winOf(c)?.hideSuggestions());

  onMessage('find:query', ['ui'], v.obj({ text: v.str(1000), forward: v.bool(), newSearch: v.bool() }), (q, c) =>
    winOf(c)?.find(q.text, q.forward, q.newSearch),
  );
  onMessage('find:close', ['ui'], none, (_i, c) => winOf(c)?.closeFind());

  onMessage('bookmark:toggle', ['ui'], none, (_i, c) => {
    winOf(c)?.toggleBookmark();
    notifyBookmarksChanged();
  });
  onMessage('bookmarkbar:open', ['ui'], v.obj({ id: v.int(), newTab: v.bool() }), ({ id: bid, newTab }, c) => {
    const w = winOf(c);
    const b = ctx.stores.bookmarks.list().find((x) => x.id === bid);
    if (!w || !b) return;
    if (newTab) w.openInNewTab(b.url, false);
    else w.active?.navigate(b.url);
  });
  onMessage('menu:main', ['ui'], v.obj({ x: v.num(), y: v.num() }), ({ x, y }, c) => {
    const w = winOf(c);
    if (w) popupMainMenu(w, x, y);
  });
  onMessage('page:show', ['ui'], v.obj({ page: v.oneOf(PAGES) }), ({ page }, c) => {
    const w = winOf(c);
    if (w) openInternal(w, `treebrower://${page}/`);
  });
  onMessage('zoom:reset', ['ui'], none, (_i, c) => winOf(c)?.active?.zoom(0));

  // ------------------------------------------------------------ overlay
  onMessage('perm:respond', ['overlay'], v.obj({ id: v.int(), allow: v.bool() }), ({ id: pid, allow }, c) =>
    ctx.permissions.respond(pid, allow, c.windowId),
  );
  onMessage('bookmark:save', ['overlay'], v.obj({ id: v.int(), title: v.str(1024), url: webUrl }), (b, c) => {
    ctx.stores.bookmarks.update(b.id, { title: b.title.trim() || b.url, url: b.url });
    winOf(c)?.overlay.hide('bookmark');
    notifyBookmarksChanged();
  });
  onMessage('bookmark:remove', ['overlay'], id, ({ id: bid }, c) => {
    ctx.stores.bookmarks.remove(bid);
    winOf(c)?.overlay.hide('bookmark');
    notifyBookmarksChanged();
  });
  onMessage('overlay:close', ['overlay'], none, (_i, c) => {
    const w = winOf(c);
    if (!w) return;
    w.overlay.hide('bookmark');
    w.overlay.hide('shield');
    if (w.overlay.mode === 'video') w.closeVideoMenu();
    w.active?.wc?.focus();
  });

  // ------------------------------------------------------------ video downloads
  // The menu sends only a token main gave it; addresses and plans stay in main.
  onMessage('video:open', ['ui'], none, (_i, c) => winOf(c)?.toggleVideoMenu());
  onMessage('video:choose', ['overlay'], v.obj({ token: v.str(16, 2) }), ({ token }, c) => winOf(c)?.chooseVideo(token));
  onMessage('video:hide-site', ['overlay'], none, (_i, c) => winOf(c)?.hideVideoButtonOnSite());
  onMessage('video:settings', ['overlay'], none, (_i, c) => {
    const w = winOf(c);
    if (!w) return;
    w.closeVideoMenu();
    openInternal(w, 'treebrower://settings/#downloads');
  });

  // ------------------------------------------------------------ ad blocker shield
  onMessage('shield:open', ['ui'], none, (_i, c) => winOf(c)?.toggleShieldPanel());
  onMessage('shield:set', ['overlay'], v.obj({ blocking: v.bool() }), ({ blocking }, c) => winOf(c)?.setShieldForSite(blocking));
  onMessage('shield:settings', ['overlay'], none, (_i, c) => {
    const w = winOf(c);
    if (!w) return;
    w.overlay.hide('shield');
    openInternal(w, 'treebrower://settings/#adblock');
  });

  // ------------------------------------------------------------ internal pages
  const pages = ['newtab', 'history', 'bookmarks', 'downloads', 'settings'] as const;
  onMessage('page:open', pages, v.obj({ url: webUrl, newTab: v.bool() }), ({ url, newTab }, c) => {
    if (url.startsWith('treebrower:') && !internalPageOf(url)) return;
    openFromPage(c, url, newTab);
  });
  onMessage('page:search', ['newtab'], v.obj({ text: v.str(8192) }), ({ text }, c) => {
    const w = winOf(c);
    const tab = callerTab(c.sender);
    if (w && tab) w.navigateInput(text, tab);
  });

  onInvoke('newtab:data', ['newtab'], none, () => ({
    bookmarks: ctx.stores.bookmarks.list().slice(0, 48),
    engine: getSearchEngine(ctx.settings.get('searchEngine')).name,
  }));

  onInvoke('history:query', ['history'], v.obj({ text: v.optional(v.str(500)), before: v.optional(v.num(0)), limit: v.optional(v.int(1, 500)) }), (q) =>
    ctx.stores.history.query({ text: q.text?.trim() || undefined, before: q.before, limit: q.limit }),
  );
  onInvoke('history:delete', ['history'], id, ({ id: hid }) => ctx.stores.history.deleteVisit(hid));
  onInvoke('history:clear', ['history', 'settings'], v.obj({ range: v.oneOf(RANGES) }), ({ range }) => {
    ctx.stores.history.clearRange(range);
    if (range === 'all') ctx.stores.favicons.clear();
    return true;
  });

  onInvoke('bookmarks:list', ['bookmarks'], none, () => ctx.stores.bookmarks.list());
  onInvoke('bookmarks:add', ['bookmarks'], v.obj({ title: v.str(1024), url: webUrl }), (b) => {
    const r = ctx.stores.bookmarks.add(b.url, b.title.trim() || b.url);
    notifyBookmarksChanged();
    return r;
  });
  onInvoke('bookmarks:update', ['bookmarks'], v.obj({ id: v.int(), title: v.str(1024), url: webUrl }), (b) => {
    const ok = ctx.stores.bookmarks.update(b.id, { title: b.title.trim() || b.url, url: b.url });
    notifyBookmarksChanged();
    return ok;
  });
  onInvoke('bookmarks:remove', ['bookmarks', 'newtab'], id, ({ id: bid }) => {
    const ok = ctx.stores.bookmarks.remove(bid);
    notifyBookmarksChanged();
    return ok;
  });
  onInvoke('bookmarks:move', ['bookmarks'], v.obj({ id: v.int(), index: v.int(0, 100000) }), ({ id: bid, index }) => {
    ctx.stores.bookmarks.move(bid, index);
    notifyBookmarksChanged();
    return true;
  });

  onInvoke('downloads:list', ['downloads'], none, (_i, c) => {
    const w = winOf(c);
    return ctx.downloads.list(w?.isPrivate ?? false).map((r) => ({ ...r, exists: ctx.downloads.fileExists(r.path) }));
  });
  onInvoke('downloads:action', ['downloads'], v.obj({ id: v.int(-1e9, 1e9), action: v.oneOf(['pause', 'resume', 'retry', 'cancel', 'open', 'show', 'remove', 'start-now'] as const) }), (a, c) => {
    ctx.downloads.action(a.id, a.action, winOf(c)?.isPrivate ?? false);
    return true;
  });
  onInvoke('downloads:bulk', ['downloads'], v.obj({ action: v.oneOf(['pause', 'resume', 'cancel', 'retry'] as const) }), (a, c) => {
    ctx.downloads.bulk(a.action, winOf(c)?.isPrivate ?? false);
    return true;
  });
  onInvoke('downloads:details', ['downloads'], v.obj({ id: v.int(-1e9, 1e9) }), (a, c) => ctx.downloads.details(a.id, winOf(c)?.isPrivate ?? false));
  onInvoke('downloads:limit', ['downloads'], v.obj({ id: v.int(-1e9, 1e9), kbps: v.int(0, 10_000_000) }), (a, c) => {
    ctx.downloads.setLimit(a.id, a.kbps, winOf(c)?.isPrivate ?? false);
    return true;
  });
  // A pasted link: only http and https addresses are downloaded.
  onInvoke('downloads:add', ['downloads'], v.obj({ url: webUrl }), (a, c) => ctx.downloads.addLink(a.url, winOf(c)?.isPrivate ?? false));
  onInvoke('downloads:verify', ['downloads'], v.obj({ id: v.int(-1e9, 1e9), expected: sha256Hex }), (a, c) => {
    ctx.downloads.verify(a.id, a.expected, winOf(c)?.isPrivate ?? false);
    return true;
  });
  onInvoke('downloads:info', ['downloads'], none, (_i, c) => ({
    tab: ctx.settings.get('lastDownloadsTab'),
    speedLimit: ctx.settings.get('downloadSpeedLimit'),
    private: winOf(c)?.isPrivate ?? false,
    schedule: {
      enabled: ctx.settings.get('downloadScheduleEnabled'),
      start: ctx.settings.get('downloadScheduleStart'),
      stop: ctx.settings.get('downloadScheduleStop'),
    },
  }));
  onInvoke('downloads:set-tab', ['downloads'], v.obj({ tab: v.oneOf(['manager', 'torrents'] as const) }), ({ tab }) => {
    ctx.settings.set('lastDownloadsTab', tab);
    return true;
  });
  onInvoke('downloads:global-limit', ['downloads'], v.obj({ kbps: v.int(0, 10_000_000) }), ({ kbps }) => {
    ctx.settings.set('downloadSpeedLimit', kbps);
    broadcastSettings();
    return true;
  });
  // ------------------------------------------------------------ torrents
  onInvoke('torrents:info', ['downloads'], none, (_i, c) => ctx.torrents.info(winOf(c)?.isPrivate ?? false));
  onInvoke('torrents:add-magnet', ['downloads'], v.obj({ text: v.str(8192, 1) }), ({ text }, c) => ctx.torrents.openMagnet(text.trim(), winOf(c)?.isPrivate ?? false));
  onInvoke('torrents:open-bytes', ['downloads'], v.obj({ name: v.str(255), bytes: torrentBytes }), ({ name, bytes }, c) => {
    ctx.torrents.openBytes(new Uint8Array(bytes), name.replace(/[\\/]/g, '_'), winOf(c)?.isPrivate ?? false);
    return true;
  });
  onInvoke('torrents:pick-file', ['downloads'], none, (_i, c) => {
    const w = winOf(c);
    return ctx.torrents.pickFile(w?.win ?? null, w?.isPrivate ?? false);
  });
  onInvoke('torrents:pick-folder', ['downloads'], v.obj({ token }), async (a, c) => {
    const w = winOf(c);
    await ctx.torrents.pickFolder(w?.win ?? null, a.token, w?.isPrivate ?? false);
    return true;
  });
  onInvoke('torrents:confirm', ['downloads'], v.obj({ token, files: v.array(v.int(0, MAX_TORRENT_FILES), MAX_TORRENT_FILES) }), (a, c) =>
    ctx.torrents.manager().confirm(a.token, a.files, winOf(c)?.isPrivate ?? false),
  );
  onInvoke('torrents:dismiss', ['downloads'], v.obj({ token }), (a, c) => {
    ctx.torrents.manager().dismiss(a.token, winOf(c)?.isPrivate ?? false);
    return true;
  });
  onInvoke('torrents:action', ['downloads'], v.obj({ id: v.int(-1e9, 1e9), action: v.oneOf(['pause', 'resume', 'remove', 'delete', 'show', 'retry'] as const) }), async (a, c) => {
    await ctx.torrents.manager().action(a.id, a.action, winOf(c)?.isPrivate ?? false);
    return true;
  });
  onInvoke('torrents:notice-seen', ['downloads'], none, () => {
    ctx.settings.set('torrentNoticeSeen', true);
    return true;
  });
  onInvoke('torrents:magnet-app', ['settings'], none, () => ctx.torrents.isDefaultMagnetApp());
  // Only from the Settings button; TreeBrower never makes itself the magnet app on its own.
  onInvoke('torrents:make-magnet-app', ['settings'], none, () => ctx.torrents.makeDefaultMagnetApp() && ctx.torrents.isDefaultMagnetApp());

  onInvoke('downloads:clear', ['downloads'], none, (_i, c) => {
    if (winOf(c)?.isPrivate) ctx.downloads.clearPrivate();
    else ctx.downloads.clearList(0);
    return true;
  });

  onInvoke('settings:get', ['settings'], none, (_i, c) => ({
    settings: ctx.settings.all,
    engines: SEARCH_ENGINES.map((e) => ({ id: e.id, name: e.name })),
    sleepChoices: SLEEP_CHOICES,
    permissions: ctx.permissions.list(),
    isPrivate: winOf(c)?.isPrivate ?? false,
    versions: {
      app: app.getVersion(),
      electron: process.versions.electron,
      chromium: process.versions.chrome,
      node: process.versions.node,
    },
  }));
  onInvoke('settings:set', ['settings'], v.obj({ key: v.oneOf(SETTING_KEYS.filter((k) => k !== 'downloadDir')), value: (x: unknown) => x }), ({ key, value }) => {
    ctx.settings.set(key, value);
    broadcastSettings();
    return ctx.settings.all;
  });
  // TreeBrower's total memory (every process once), for the Settings page only.
  onInvoke('settings:memory', ['settings'], none, () => ctx.tabMemory.measureTotal());
  onInvoke('settings:pick-download-dir', ['settings'], none, async (_i, c) => {
    const w = winOf(c);
    const opts = { title: 'Choose download folder', defaultPath: ctx.settings.get('downloadDir'), properties: ['openDirectory' as const, 'createDirectory' as const] };
    const r = w ? await dialog.showOpenDialog(w.win, opts) : await dialog.showOpenDialog(opts);
    if (!r.canceled && r.filePaths[0]) ctx.settings.set('downloadDir', r.filePaths[0]);
    return ctx.settings.all;
  });
  onInvoke('video:hidden', ['settings'], none, () => ctx.videos.hiddenSites());
  onInvoke('video:unhide', ['settings'], v.obj({ site: v.str(2048, 1) }), ({ site }) => {
    ctx.videos.unhideSite(site);
    return ctx.videos.hiddenSites();
  });
  onInvoke('adblock:get', ['settings'], none, () => adblockInfo());
  onInvoke('adblock:allow', ['settings'], v.obj({ site: v.str(2048, 1), allowed: v.bool() }), ({ site, allowed }) => {
    const s = siteOfInput(site);
    if (!s) throw new Error('Not a website address');
    // Changes made in Settings are saved, also from a private window.
    ctx.adblock.setSiteAllowed(s, allowed, false);
    return adblockInfo();
  });
  onInvoke('adblock:update', ['settings'], none, async () => {
    await ctx.filterUpdater.check(true);
    return adblockInfo();
  });
  // App updates: Settings only. No endpoint takes a URL or a file path; main uses the
  // release it found itself.
  onInvoke('update:get', ['settings'], none, () => ctx.updates.info);
  onInvoke('update:check', ['settings'], none, async () => {
    await ctx.updates.check(false);
    return ctx.updates.info;
  });
  onInvoke('update:download', ['settings'], none, () => {
    void ctx.updates.download();
    return ctx.updates.info;
  });
  onInvoke('update:cancel', ['settings'], none, () => {
    ctx.updates.cancel();
    return ctx.updates.info;
  });
  onInvoke('update:later', ['settings'], none, () => {
    ctx.updates.later();
    return ctx.updates.info;
  });
  onInvoke('update:retry', ['settings'], none, () => {
    void ctx.updates.retry();
    return ctx.updates.info;
  });
  onInvoke('update:install', ['settings'], v.obj({ confirmed: v.bool() }), ({ confirmed }) => ctx.updates.install(confirmed));
  onInvoke('perms:reset', ['settings'], v.obj({ origin: v.str(2048), permission: v.oneOf(PERMS) }), ({ origin, permission }) => {
    ctx.permissions.reset(origin, permission as PermissionKind);
    return ctx.permissions.list();
  });
  onInvoke('data:clear', ['settings'], v.obj({ kinds: v.array(v.oneOf(CLEAR_KINDS), 10), range: v.oneOf(RANGES) }), async ({ kinds, range }) => {
    await clearBrowsingData(kinds, range);
    broadcastSettings();
    return ctx.permissions.list();
  });

  // ------------------------------------------------------------ error page
  onInvoke('error:info', ['error'], none, (_i, c) => {
    const tab = callerTab(c.sender);
    const e = tab?.error;
    if (!tab || !e) return null;
    return { ...e, canGoBack: tab.canGoBack() };
  });
  onMessage('error:retry', ['error'], none, (_i, c) => callerTab(c.sender)?.reload());
  onMessage('error:back', ['error'], none, (_i, c) => callerTab(c.sender)?.goBack());
}

function adblockInfo(): AdblockInfo {
  const b = ctx.adblock;
  const u = ctx.filterUpdater;
  return {
    enabled: b.isEnabled,
    mode: b.currentMode,
    allowed: b.allowedSites(),
    engine: b.state,
    source: b.source,
    listsTime: b.engineTime,
    update: u.status,
    updateError: u.lastError,
    cacheProblem: b.cacheProblem,
    lastAttempt: u.lastAttempt,
  };
}

export async function clearBrowsingData(kinds: readonly ClearKind[], range: ClearRange): Promise<void> {
  const ses = ctx.webSession;
  const set = new Set(kinds);
  if (set.has('history')) {
    ctx.stores.history.clearRange(range);
    if (range === 'all') ctx.stores.favicons.clear();
  }
  if (set.has('downloads')) ctx.downloads.clearList(rangeStart(range));
  if (set.has('permissions')) ctx.permissions.clearAll();
  if (set.has('zoom')) ctx.stores.site.deleteKeyPrefix('zoom');
  // Chromium's site data cannot be cleared by time range here, so these always clear everything.
  if (set.has('cookies')) {
    await ses.clearData({ dataTypes: ['cookies', 'localStorage', 'indexedDB', 'serviceWorkers', 'fileSystems', 'webSQL', 'backgroundFetch'] });
    await ses.clearAuthCache();
  }
  if (set.has('cache')) {
    await ses.clearCache();
    await ses.clearCodeCaches({});
    await ses.clearHostResolverCache();
  }
}

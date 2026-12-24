// TreeBrower main process entry.
import { app, dialog, nativeTheme, session, type Session } from 'electron';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ctx } from './context.ts';
import { IS_MAC, IS_WIN, UI_SESSION_PARTITION, WEB_SESSION_PARTITION } from './env.ts';
import { Database } from './db/database.ts';
import { createStores } from './db/stores.ts';
import { SettingsManager } from './settings.ts';
import { installInternalProtocol, registerSchemePrivileges } from './protocol.ts';
import { confirmExternal, installGlobalSecurity } from './security.ts';
import { PermissionManager } from './permissions.ts';
import { DownloadManager, confirmOpenProgramDialog } from './downloads.ts';
import { SessionStore } from './session-store.ts';
import { SleepManager } from './sleep-manager.ts';
import { installAppMenu } from './menu.ts';
import { notifyDownloadsChanged, registerIpcHandlers } from './ipc-handlers.ts';
import {
  BrowserWindowCtl, allTabs, collectSession, collectSessionForQuit, focusedWindow, openWindow,
  setPrivateWindowClosedHandler, tabForWebContents,
} from './window.ts';
import { DEFAULT_SEARCH_ENGINE, NEW_TAB_URL, parseInput } from '../shared/url.ts';
import { installTestHooks } from './test-hooks.ts';
import { AdBlocker } from './adblock/adblock.ts';
import { FilterUpdater } from './adblock/updater.ts';
import { addRequestHandlers } from './web-request.ts';
import { runCommand } from './commands.ts';
import { VideoService } from './video/service.ts';
import { TorrentService } from './torrent/service.ts';
import { markFromInternet } from './dl/quarantine.ts';
import { parseMagnet } from '../shared/torrent.ts';
import { TabMemoryMonitor } from './tab-memory.ts';
import { sendToRole } from './ipc.ts';
import { UpdateController } from './update/controller.ts';

const startedAt = Date.now();

// ------------------------------------------------------------------ before ready

app.setName('TreeBrower');
if (IS_WIN) app.setAppUserModelId('com.treebrower.app');

// Tests and benchmarks use a throwaway profile folder.
if (process.env.TB_USER_DATA) app.setPath('userData', process.env.TB_USER_DATA);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  start();
}

function start(): void {
  registerSchemePrivileges();
  installGlobalSecurity();

  // Memory: no spare renderer kept warm in the background. Site isolation, the sandbox
  // and the multi-process model are all left on.
  app.commandLine.appendSwitch('disable-features', 'SpareRendererForSitePerProcess,MediaRouter,DialMediaRouteProvider');
  // Downloads: Chromium's ParallelDownloading stays off. It was about 40% faster on an
  // HTTP/1.1 server, but its partial files have gaps, and resuming them after a restart
  // (createInterruptedDownload takes one offset) gave corrupt files. See BENCHMARKS.md.
  // No crash reports, metrics or component updates are sent anywhere.
  app.commandLine.appendSwitch('disable-breakpad');
  app.commandLine.appendSwitch('disable-component-update');
  // Benchmark runs only: send the fake ad hosts of the local test page to the local server.
  // Tests (unpackaged runs only) do the same for their local ad test pages.
  const hostRules = (process.env.TB_BENCH_OUT && process.env.TB_BENCH_HOST_RULES) || (!app.isPackaged && process.env.TB_TEST_HOST_RULES) || '';
  if (hostRules) app.commandLine.appendSwitch('host-resolver-rules', hostRules);

  // A plain Chrome user agent, without "Electron/x" or the app name, so sites work normally.
  app.userAgentFallback = app.userAgentFallback.replace(/\sElectron\/\S+/i, '').replace(/\streebrower\/\S+/i, '');

  app.on('second-instance', (_e, argv) => {
    const magnet = magnetFromArgv(argv);
    if (magnet) return openMagnetFromSystem(magnet);
    const url = urlFromArgv(argv);
    const w = focusedWindow() ?? [...BrowserWindowCtl.all.values()].find((x) => !x.isPrivate);
    if (w) {
      w.focus();
      if (url) w.openInNewTab(url, true);
    } else {
      openWindow(url ? { urls: [url] } : {});
    }
  });

  // macOS: a magnet link opened in another app, once TreeBrower is the magnet app.
  app.on('open-url', (e, url) => {
    if (!/^magnet:/i.test(url)) return;
    e.preventDefault();
    openMagnetFromSystem(url);
  });

  app.whenReady().then(onReady).catch((e) => {
    console.error('Startup failed', e);
    app.exit(1);
  });
}

function magnetFromArgv(argv: string[]): string | null {
  for (const a of argv.slice(1)) if (/^magnet:\?/i.test(a) && parseMagnet(a)) return a;
  return null;
}

/** Magnet links that arrive before the first window are shown once it exists. */
let earlyMagnets: string[] | null = [];

function openMagnetFromSystem(url: string): void {
  if (earlyMagnets) {
    if (earlyMagnets.length < 5) earlyMagnets.push(url);
    return;
  }
  // Never into a private window: the system does not know which window is private.
  let w = focusedWindow();
  if (!w || w.isPrivate) w = [...BrowserWindowCtl.all.values()].find((x) => !x.isPrivate) ?? openWindow({});
  w.openMagnet(url);
}

function urlFromArgv(argv: string[]): string | null {
  for (const a of argv.slice(1)) {
    if (a.startsWith('-')) continue;
    if (!/^(https?:\/\/|file:\/\/)/i.test(a)) continue;
    const p = parseInput(a, DEFAULT_SEARCH_ENGINE);
    if (p?.kind === 'web') return p.url;
  }
  return null;
}

// ------------------------------------------------------------------ ready

function lockDownUiSession(ses: Session): void {
  installInternalProtocol(ses);
  // Internal pages never touch the network.
  ses.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*', 'ftp://*/*'] }, (_d, cb) => cb({ cancel: true }));
  ses.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
  ses.setPermissionCheckHandler(() => false);
  ses.setDevicePermissionHandler(() => false);
  ses.on('will-download', (e) => e.preventDefault());
  ses.setSpellCheckerEnabled(false);
}

function configureWebSession(ses: Session, isPrivate: boolean): void {
  ses.setUserAgent(app.userAgentFallback);
  ctx.permissions.install(ses, isPrivate);
  ctx.downloads.install(ses, isPrivate);
  // First in the pipeline: websites never reach the torrent helper's API on this computer.
  addRequestHandlers(ses, ctx.torrents.guard());
  // The one shared ad blocker engine; website sessions only, never the UI session.
  addRequestHandlers(ses, ctx.adblock.handlersFor(isPrivate));
  ctx.adblock.installPreload(ses);
  // Notices videos and playlists in responses (never reads them) and adds the button preload.
  addRequestHandlers(ses, ctx.videos.install(ses));
}

function adblockChanged(): void {
  for (const w of BrowserWindowCtl.all.values()) w.adStateChanged();
  sendToRole('settings', 'adblock:changed', null);
}

let privateSession: Session | null = null;
let privateCounter = 0;

function getPrivateSession(): Session {
  if (!privateSession) {
    // No "persist:" prefix: an in-memory session. Nothing it stores reaches the disk.
    privateSession = session.fromPartition(`private-${++privateCounter}`, { cache: true });
    configureWebSession(privateSession, true);
  }
  return privateSession;
}

function onLastPrivateWindowClosed(): void {
  const ses = privateSession;
  privateSession = null;
  ctx.permissions.clearPrivate();
  ctx.downloads.clearPrivate();
  ctx.adblock.clearPrivate();
  ctx.videos.clearPrivate();
  ctx.torrents.clearPrivate();
  if (ses) {
    void ses.clearData().catch(() => {});
    void ses.clearCache().catch(() => {});
    void ses.clearAuthCache().catch(() => {});
  }
}

async function onReady(): Promise<void> {
  const userData = app.getPath('userData');
  mkdirSync(userData, { recursive: true });

  const db = new Database(join(userData, 'treebrower.sqlite'));
  const stores = createStores(db);
  const settings = new SettingsManager(stores.settings, {
    // Google since 1.3.0. Only a choice the user made is saved (see SettingsManager.set), so
    // people still on the old default (DuckDuckGo) move to Google; a saved choice is kept.
    searchEngine: DEFAULT_SEARCH_ENGINE,
    homepage: NEW_TAB_URL,
    theme: 'system',
    downloadDir: app.getPath('downloads'),
    sleepMinutes: 10,
    showBookmarksBar: false,
    adblockEnabled: true,
    adblockMode: 'ads-trackers',
    autoCheckUpdates: true,
    showTabMemory: true,
    downloadsMaxActive: 3,
    downloadSpeedLimit: 0,
    downloadScheduleEnabled: false,
    downloadScheduleStart: '02:00',
    downloadScheduleStop: '07:00',
    lastDownloadsTab: 'manager',
    showVideoButton: true,
    torrentMaxActive: 3,
    torrentDownloadLimit: 0,
    // About 8 Mbit/s: leaves room on most home connections for downloads and browsing.
    torrentUploadLimit: 1024,
    torrentSeedMode: 'ratio',
    torrentSeedRatio: 100,
    torrentUpnp: true,
    torrentNoticeSeen: false,
  });
  nativeTheme.themeSource = settings.get('theme');

  const uiSession = session.fromPartition(UI_SESSION_PARTITION, { cache: false });
  lockDownUiSession(uiSession);

  Object.assign(ctx, {
    db,
    stores,
    settings,
    uiSession,
    quitting: false,
    privateSession: getPrivateSession,
    permissions: new PermissionManager(stores.site, {
      tabForWebContents,
      promptsChanged: (windowId) => BrowserWindowCtl.all.get(windowId)?.showPermissionPrompt(),
      confirmExternal: (tab, url, origin) => {
        // A website's magnet link opens TreeBrower's own torrent preview, not another app.
        if (/^magnet:/i.test(url)) {
          const w = tab?.win ?? focusedWindow();
          if (w) w.openMagnet(url);
          return Promise.resolve(false);
        }
        return confirmExternal(tab?.win.win ?? null, url, origin);
      },
    }),
    downloads: new DownloadManager(stores.downloads, {
      tabForWebContents,
      downloadDir: () => settings.get('downloadDir'),
      fallbackDir: () => app.getPath('downloads'),
      changed: notifyDownloadsChanged,
      settings: () => settings.all,
      confirmOpenProgram: confirmOpenProgramDialog,
      openTorrent: (path, isPrivate) => {
        if (!ctx.torrents.openFile(path, isPrivate)) return false;
        const w = focusedWindow();
        w?.showInternal('treebrower://downloads/#torrents');
        return true;
      },
    }),
    sessionStore: new SessionStore(userData),
    sleep: new SleepManager(allTabs, settings.get('sleepMinutes')),
  });
  const adblockDir = join(userData, 'adblock');
  ctx.adblock = new AdBlocker({
    cacheDir: adblockDir,
    mode: settings.get('adblockMode'),
    enabled: settings.get('adblockEnabled'),
    store: {
      allowedSites: () => stores.site.adblockAllowed(),
      setAllowed: (site, allowed) => stores.site.setAdblockAllowed(site, allowed),
    },
    hooks: {
      stateChanged: adblockChanged,
      countChanged: (tab) => tab.win.adCountChanged(tab),
    },
  });
  ctx.adblock.registerIpc();
  ctx.videos = new VideoService((tab) => tab.win.videoChanged(tab));
  ctx.videos.registerIpc();
  ctx.torrents = new TorrentService({
    store: stores.torrents,
    settings: () => settings.all,
    downloadDir: () => settings.get('downloadDir'),
    userData,
    changed: notifyDownloadsChanged,
    mark: (path, isPrivate) => markFromInternet(path, '', '', isPrivate),
  });
  ctx.downloads.askQuit = askQuitDuringDownloads;
  ctx.tabMemory = new TabMemoryMonitor({
    enabled: () => settings.get('showTabMemory'),
    windows: () => [...BrowserWindowCtl.all.values()],
    send: (w, update) => {
      const wc = w.ui.webContents;
      if (!wc.isDestroyed()) wc.send('ui:tab-memory', update);
    },
    totalChanged: (kb) => sendToRole('settings', 'memory:total', kb),
  });
  ctx.filterUpdater = new FilterUpdater(ctx.adblock, adblockDir, () => sendToRole('settings', 'adblock:changed', null));
  ctx.updates = new UpdateController({
    current: app.getVersion(),
    userData,
    autoCheck: () => settings.get('autoCheckUpdates'),
    runningDownloads: () => ctx.downloads.activeCount,
    badgeChanged: () => {
      for (const w of BrowserWindowCtl.all.values()) w.scheduleState();
    },
    infoChanged: () => sendToRole('settings', 'update:changed', null),
    saveSession: () => {
      const windows = collectSessionForQuit();
      if (windows) ctx.sessionStore.write(windows);
    },
  });
  // The user already agreed to stop running downloads before installing.
  ctx.updates.actions.quit = () => {
    quitApproved = true;
    app.quit();
  };
  const webSession = session.fromPartition(WEB_SESSION_PARTITION);
  ctx.webSession = webSession;
  configureWebSession(webSession, false);
  ctx.sessionStore.setCollector(collectSession);
  setPrivateWindowClosedHandler(onLastPrivateWindowClosed);

  installAppMenu();
  registerIpcHandlers();

  settings.on('change', (key, all) => {
    if (key === 'theme') nativeTheme.themeSource = all.theme;
    if (key === 'sleepMinutes') ctx.sleep.setSleepMinutes(all.sleepMinutes);
    if (key === 'adblockEnabled') ctx.adblock.setEnabled(all.adblockEnabled);
    if (key === 'adblockMode') ctx.adblock.setMode(all.adblockMode);
    if (key === 'showTabMemory') ctx.tabMemory.settingChanged();
    if (key === 'showVideoButton') for (const w of BrowserWindowCtl.all.values()) w.scheduleState();
    if (key.startsWith('download') && key !== 'downloadDir') ctx.downloads.settingsChanged();
    if (key.startsWith('torrent')) ctx.torrents.settingsChanged(key);
    if (key === 'showBookmarksBar') {
      for (const w of BrowserWindowCtl.all.values()) {
        w.layout();
        w.scheduleState();
      }
    }
  });
  nativeTheme.on('updated', () => {
    for (const w of BrowserWindowCtl.all.values()) w.themeChanged();
  });

  const restored = process.env.TB_NO_RESTORE === '1' ? null : ctx.sessionStore.load();
  const argUrl = urlFromArgv(process.argv);
  if (restored) {
    for (const w of restored.windows) openWindow({ saved: w });
    if (argUrl) focusedWindow()?.openInNewTab(argUrl, true);
  } else {
    openWindow(argUrl ? { urls: [argUrl] } : {});
  }
  // The window is already on its way; the engine loads alongside it. Website requests
  // made before it is ready wait for it (see AdBlocker.handlersFor).
  if (process.env.TB_BENCH_OUT && process.env.TB_BENCH_ADBLOCK === 'absent') ctx.adblock.runWithoutEngine();
  else void ctx.adblock.load().then(() => ctx.filterUpdater.start());
  ctx.sleep.start();
  // Deletes old update files and schedules the quiet daily check; loads no update code.
  ctx.updates.start();
  // Torrents that were downloading or seeding start again a few seconds after launch.
  ctx.torrents.startup();
  const pending = earlyMagnets ?? [];
  earlyMagnets = null;
  const argMagnet = magnetFromArgv(process.argv);
  if (argMagnet) pending.push(argMagnet);
  for (const m of pending) openMagnetFromSystem(m);

  app.on('activate', () => {
    if (BrowserWindowCtl.all.size === 0) openWindow();
  });

  installTestHooks(startedAt);
}

app.on('window-all-closed', () => {
  if (!IS_MAC || process.env.TB_QUIT_ON_CLOSE === '1') app.quit();
});

/** Set once the user agreed to quit while downloads were running. */
let quitApproved = false;
let askingQuit = false;

async function askQuitDuringDownloads(running: number): Promise<boolean> {
  const parent = focusedWindow()?.win;
  const opts: Electron.MessageBoxOptions = {
    type: 'warning',
    buttons: ['Quit', 'Keep Downloading'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    title: 'Downloads in progress',
    message: running === 1 ? 'A download is still in progress.' : `${running} downloads are still in progress.`,
    detail: 'If you quit now, TreeBrower pauses them. Choose Retry in Downloads next time to continue where the website allows it; otherwise they start over.',
  };
  const r = parent ? await dialog.showMessageBox(parent, opts) : await dialog.showMessageBox(opts);
  return r.response === 0;
}

app.on('before-quit', (event) => {
  if (!ctx.sessionStore || ctx.quitting) return;
  const running = ctx.downloads.activeCount + ctx.torrents.activeCount;
  if (running > 0 && !quitApproved) {
    event.preventDefault();
    if (askingQuit) return;
    askingQuit = true;
    void ctx.downloads.askQuit(running).then((quit) => {
      askingQuit = false;
      if (quit) {
        quitApproved = true;
        app.quit();
      } else if (BrowserWindowCtl.all.size === 0) {
        // Windows quits when its last window closes: bring the downloads back into view.
        runCommand(openWindow(), 'downloads');
      }
    });
    return;
  }
  ctx.downloads.prepareForQuit();
  ctx.torrents.prepareForQuit();
  const windows = collectSessionForQuit();
  if (windows) ctx.sessionStore.write(windows);
  ctx.quitting = true;
  ctx.sleep.stop();
  ctx.tabMemory?.stop();
  ctx.filterUpdater?.stop();
  ctx.updates?.stop();
});

app.on('will-quit', () => {
  // Never left running after TreeBrower: also when quitting skipped before-quit.
  ctx.torrents?.prepareForQuit();
  try {
    ctx.db?.close();
  } catch (e) {
    console.error('[db] close failed', e);
  }
});

// TreeBrower main process entry.
import { app, nativeTheme, session, type Session } from 'electron';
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
import { DownloadManager } from './downloads.ts';
import { SessionStore } from './session-store.ts';
import { SleepManager } from './sleep-manager.ts';
import { installAppMenu } from './menu.ts';
import { notifyDownloadsChanged, registerIpcHandlers } from './ipc-handlers.ts';
import {
  BrowserWindowCtl, allTabs, collectSession, collectSessionForQuit, focusedWindow, openWindow,
  setPrivateWindowClosedHandler, tabForWebContents,
} from './window.ts';
import { NEW_TAB_URL, parseInput } from '../shared/url.ts';
import { installTestHooks } from './test-hooks.ts';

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
  // No crash reports, metrics or component updates are sent anywhere.
  app.commandLine.appendSwitch('disable-breakpad');
  app.commandLine.appendSwitch('disable-component-update');

  // A plain Chrome user agent, without "Electron/x" or the app name, so sites work normally.
  app.userAgentFallback = app.userAgentFallback.replace(/\sElectron\/\S+/i, '').replace(/\streebrower\/\S+/i, '');

  app.on('second-instance', (_e, argv) => {
    const url = urlFromArgv(argv);
    const w = focusedWindow() ?? [...BrowserWindowCtl.all.values()].find((x) => !x.isPrivate);
    if (w) {
      w.focus();
      if (url) w.openInNewTab(url, true);
    } else {
      openWindow(url ? { urls: [url] } : {});
    }
  });

  app.whenReady().then(onReady).catch((e) => {
    console.error('Startup failed', e);
    app.exit(1);
  });
}

function urlFromArgv(argv: string[]): string | null {
  for (const a of argv.slice(1)) {
    if (a.startsWith('-')) continue;
    if (!/^(https?:\/\/|file:\/\/)/i.test(a)) continue;
    const p = parseInput(a, 'duckduckgo');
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
    searchEngine: 'duckduckgo',
    homepage: NEW_TAB_URL,
    theme: 'system',
    downloadDir: app.getPath('downloads'),
    sleepMinutes: 10,
    showBookmarksBar: false,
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
      confirmExternal: (tab, url, origin) => confirmExternal(tab?.win.win ?? null, url, origin),
    }),
    downloads: new DownloadManager(stores.downloads, {
      tabForWebContents,
      downloadDir: () => settings.get('downloadDir'),
      changed: notifyDownloadsChanged,
    }),
    sessionStore: new SessionStore(userData),
    sleep: new SleepManager(allTabs, settings.get('sleepMinutes')),
  });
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
  ctx.sleep.start();

  app.on('activate', () => {
    if (BrowserWindowCtl.all.size === 0) openWindow();
  });

  installTestHooks(startedAt);
}

app.on('window-all-closed', () => {
  if (!IS_MAC || process.env.TB_QUIT_ON_CLOSE === '1') app.quit();
});

app.on('before-quit', () => {
  if (!ctx.sessionStore || ctx.quitting) return;
  const windows = collectSessionForQuit();
  if (windows) ctx.sessionStore.write(windows);
  ctx.quitting = true;
  ctx.sleep.stop();
});

app.on('will-quit', () => {
  try {
    ctx.db?.close();
  } catch (e) {
    console.error('[db] close failed', e);
  }
});

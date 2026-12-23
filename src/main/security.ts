// Security rules applied to every webContents: navigation guards, popups, external
// protocols, certificates and client certificates.
import { app, dialog, shell, type WebContents, type BaseWindow } from 'electron';
import { getScheme, internalPageOf, isBlockedUrl, isExternalAllowed } from '../shared/url.ts';

const IN_APP_SCHEMES = new Set(['http', 'https', 'about', 'data', 'blob', 'file']);
import type { Tab } from './tab.ts';

/** Ask before handing a link to another app. Resolves true if the user agreed. */
export async function confirmExternal(win: BaseWindow | null, url: string, origin?: string): Promise<boolean> {
  if (!isExternalAllowed(url)) return false;
  const scheme = getScheme(url)!;
  const opts = {
    type: 'question' as const,
    buttons: ['Open', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    message: `Open this “${scheme}:” link in another app?`,
    detail: `${origin ? `${origin} wants to open:\n` : ''}${url.length > 300 ? `${url.slice(0, 300)}…` : url}`,
    noLink: true,
  };
  const r = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
  return r.response === 0;
}

export async function openExternalWithConfirm(win: BaseWindow | null, url: string, origin?: string): Promise<void> {
  if (await confirmExternal(win, url, origin)) await shell.openExternal(url).catch(() => {});
}

/**
 * Block page-initiated navigations to blocked schemes, to internal pages from the web,
 * and to the web from internal pages (those go through the tab so it can swap sessions).
 */
export function guardNavigation(wc: WebContents, tab: Tab): void {
  const check = (e: Electron.Event, url: string, isMainFrame: boolean): void => {
    if (isBlockedUrl(url)) {
      e.preventDefault();
      return;
    }
    const scheme = getScheme(url);
    const fromInternal = wc.session === tab.win.uiSession;
    if (fromInternal) {
      if (scheme === 'treebrower' && internalPageOf(url)) return;
      e.preventDefault();
      if (isMainFrame && (scheme === 'http' || scheme === 'https')) setImmediate(() => tab.navigate(url));
      return;
    }
    if (scheme === 'treebrower') {
      e.preventDefault();
      return;
    }
    if (scheme && !IN_APP_SCHEMES.has(scheme)) {
      // External protocols are confirmed via the 'openExternal' permission request.
      return;
    }
  };
  wc.on('will-navigate', (e) => check(e, e.url, true));
  wc.on('will-frame-navigate', (e) => {
    if (!e.isMainFrame) check(e, e.url, false);
  });
  wc.on('will-redirect', (e) => check(e, e.url, e.isMainFrame));
}

/** App-wide hardening; call once before any window is created. */
export function installGlobalSecurity(): void {
  app.on('web-contents-created', (_e, contents) => {
    contents.on('will-attach-webview', (ev) => ev.preventDefault());
    // A default handler; tabs replace it with one that opens a new tab.
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  });

  // Certificate errors are never bypassed: the load fails and the tab shows an error page.
  app.on('certificate-error', (_event, _wc, _url, _error, _cert, callback) => {
    callback(false);
  });

  // Never send a client certificate automatically.
  app.on('select-client-certificate', (event, _wc, _url, _list, callback) => {
    event.preventDefault();
    callback();
  });

  // HTTP auth prompts are not supported; cancel rather than send anything.
  app.on('login', (event, _wc, _details, _authInfo, callback) => {
    event.preventDefault();
    callback();
  });
}

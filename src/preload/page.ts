// Preload for internal pages (new tab, history, bookmarks, downloads, settings, error).
// Main allows each channel only for the page that needs it.
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';

const SEND = new Set(['page:open', 'page:search', 'error:retry', 'error:back']);

const INVOKE = new Set([
  'newtab:data',
  'history:query', 'history:delete', 'history:clear',
  'bookmarks:list', 'bookmarks:add', 'bookmarks:update', 'bookmarks:remove', 'bookmarks:move',
  'downloads:list', 'downloads:action', 'downloads:clear', 'downloads:bulk', 'downloads:details', 'downloads:limit', 'downloads:add', 'downloads:verify', 'downloads:info', 'downloads:set-tab', 'downloads:global-limit',
  'torrents:info', 'torrents:add-magnet', 'torrents:open-bytes', 'torrents:pick-file', 'torrents:pick-folder', 'torrents:confirm', 'torrents:dismiss', 'torrents:action', 'torrents:notice-seen',
  'torrents:magnet-app', 'torrents:make-magnet-app',
  'settings:get', 'settings:set', 'settings:pick-download-dir', 'settings:memory', 'perms:reset', 'data:clear',
  'adblock:get', 'adblock:allow', 'adblock:update', 'video:hidden', 'video:unhide',
  'update:get', 'update:check', 'update:download', 'update:cancel', 'update:later', 'update:retry', 'update:install',
  'error:info',
]);

const RECEIVE = new Set(['bookmarks:changed', 'downloads:changed', 'settings:changed', 'adblock:changed', 'update:changed', 'memory:total', 'error:update']);

contextBridge.exposeInMainWorld('tb', {
  send(channel: string, payload?: unknown): void {
    if (SEND.has(channel)) ipcRenderer.send(channel, payload);
  },
  invoke(channel: string, payload?: unknown): Promise<unknown> {
    if (!INVOKE.has(channel)) return Promise.reject(new Error('Not allowed'));
    return ipcRenderer.invoke(channel, payload);
  },
  on(channel: string, cb: (data: unknown) => void): () => void {
    if (!RECEIVE.has(channel)) return () => {};
    const listener = (_e: IpcRendererEvent, data: unknown) => cb(data);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
});

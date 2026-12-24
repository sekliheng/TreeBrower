// Preload for the browser UI and the overlay. Exposes a small message API with fixed
// channel lists; main checks the sender and input of every message again.
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';

const SEND = new Set([
  'ui:ready', 'ui:anchors', 'ui:focus-content',
  'tab:new', 'tab:activate', 'tab:close', 'tab:move', 'tab:mute', 'tab:menu',
  'nav:back', 'nav:forward', 'nav:reload', 'nav:stop', 'nav:home', 'nav:go',
  'omni:input', 'omni:select', 'omni:pick', 'omni:close',
  'find:query', 'find:close',
  'bookmark:toggle', 'bookmarkbar:open', 'menu:main', 'page:show', 'zoom:reset',
  'perm:respond', 'bookmark:save', 'bookmark:remove', 'overlay:close',
  'shield:open', 'shield:set', 'shield:settings',
  'video:open', 'video:choose', 'video:hide-site', 'video:settings',
]);

const RECEIVE = new Set([
  'ui:state', 'ui:focus-omnibox', 'ui:omnibox-done', 'ui:focus-find', 'ui:find-step', 'omni:suggestions',
  'overlay:show', 'overlay:hide', 'ui:shield', 'ui:tab-memory',
]);

contextBridge.exposeInMainWorld('tb', {
  send(channel: string, payload?: unknown): void {
    if (SEND.has(channel)) ipcRenderer.send(channel, payload);
  },
  on(channel: string, cb: (data: unknown) => void): () => void {
    if (!RECEIVE.has(channel)) return () => {};
    const listener = (_e: IpcRendererEvent, data: unknown) => cb(data);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
});

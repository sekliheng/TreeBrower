// IPC with sender checks. Only webContents registered here (the browser UI, the overlay
// and internal pages) can reach any handler, and each handler names the roles allowed to
// call it. Websites have no preload and are never registered, so they cannot use IPC.
import { ipcMain, webContents, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { InvalidInput, type Validator } from '../shared/validate.ts';

export type Role = 'ui' | 'overlay' | 'newtab' | 'history' | 'bookmarks' | 'downloads' | 'settings' | 'error';

interface Registration {
  role: Role;
  /** Window controller id that owns the sender. */
  windowId: number;
}

const registry = new Map<number, Registration>();

export function registerSender(wc: WebContents, role: Role, windowId: number): void {
  const known = registry.has(wc.id);
  registry.set(wc.id, { role, windowId });
  if (!known) {
    const id = wc.id;
    wc.once('destroyed', () => registry.delete(id));
  }
}

export function unregisterSender(wc: WebContents): void {
  registry.delete(wc.id);
}

export function senderRole(wc: WebContents): Role | null {
  return registry.get(wc.id)?.role ?? null;
}

export interface Caller {
  role: Role;
  windowId: number;
  sender: WebContents;
}

function expectedOrigin(role: Role): string {
  return `treebrower://${role}`;
}

/** The sender must be registered, and the message must come from its main frame on its own page. */
function check(event: IpcMainEvent | IpcMainInvokeEvent, roles: readonly Role[]): Caller | null {
  const reg = registry.get(event.sender.id);
  if (!reg || !roles.includes(reg.role)) return null;
  const frame = event.senderFrame;
  if (!frame || frame !== event.sender.mainFrame) return null;
  let origin: string;
  try {
    // Node's URL gives "null" as the origin of custom schemes, so build it from parts.
    const u = new URL(frame.url);
    origin = `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
  if (origin !== expectedOrigin(reg.role)) return null;
  return { role: reg.role, windowId: reg.windowId, sender: event.sender };
}

function warn(channel: string, why: string): void {
  if (process.env.TB_LOG_IPC === '1') console.warn(`[ipc] rejected ${channel}: ${why}`);
}

/** One-way message from a renderer. */
export function onMessage<T>(
  channel: string,
  roles: readonly Role[],
  validate: Validator<T>,
  handler: (input: T, caller: Caller) => void,
): void {
  ipcMain.on(channel, (event, payload: unknown) => {
    const caller = check(event, roles);
    if (!caller) return warn(channel, 'sender');
    let input: T;
    try {
      input = validate(payload, channel);
    } catch (e) {
      return warn(channel, e instanceof InvalidInput ? e.message : 'input');
    }
    try {
      handler(input, caller);
    } catch (e) {
      console.error(`[ipc] ${channel} failed`, e);
    }
  });
}

/** Request/response from a renderer. Rejected calls get an error, never data. */
export function onInvoke<T, R>(
  channel: string,
  roles: readonly Role[],
  validate: Validator<T>,
  handler: (input: T, caller: Caller) => R | Promise<R>,
): void {
  ipcMain.handle(channel, async (event, payload: unknown) => {
    const caller = check(event, roles);
    if (!caller) {
      warn(channel, 'sender');
      throw new Error('Not allowed');
    }
    let input: T;
    try {
      input = validate(payload, channel);
    } catch (e) {
      warn(channel, e instanceof InvalidInput ? e.message : 'input');
      throw new Error('Invalid input');
    }
    return handler(input, caller);
  });
}

/** Send to a registered renderer only. */
export function sendTo(wc: WebContents | null | undefined, channel: string, payload?: unknown): void {
  if (!wc || wc.isDestroyed() || !registry.has(wc.id)) return;
  wc.send(channel, payload);
}

export function sendToRole(role: Role, channel: string, payload: unknown, windowId?: number): void {
  for (const [id, reg] of registry) {
    if (reg.role !== role || (windowId !== undefined && reg.windowId !== windowId)) continue;
    const wc = webContentsById(id);
    if (wc && !wc.isDestroyed()) wc.send(channel, payload);
  }
}

function webContentsById(id: number): WebContents | undefined {
  return webContents.fromId(id);
}

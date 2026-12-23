// Site permissions: denied by default. Camera, microphone, location and notifications
// are asked for per site and the answer is remembered (in memory only for private windows).
import type { Session, WebContents } from 'electron';
import { siteKey } from '../shared/url.ts';
import type { PermissionKind, PermissionPrompt, SitePermission } from '../shared/types.ts';
import type { SiteSettingsStore } from './db/stores.ts';
import type { Tab } from './tab.ts';

/** Granted without asking: needed for normal pages and safe. */
const ALWAYS_ALLOWED = new Set(['fullscreen', 'clipboard-sanitized-write', 'pointerLock', 'keyboardLock']);

const LABELS: Record<PermissionKind, string> = {
  camera: 'use your camera',
  microphone: 'use your microphone',
  geolocation: 'know your location',
  notifications: 'show notifications',
};

interface Pending {
  id: number;
  tab: Tab;
  wcId: number;
  origin: string;
  kinds: PermissionKind[];
  callback: (granted: boolean) => void;
}

export interface PermissionHost {
  tabForWebContents(wc: WebContents): Tab | null;
  /** Called when the prompt queue for a window changes. */
  promptsChanged(windowId: number): void;
  confirmExternal(tab: Tab | null, url: string, origin: string): Promise<boolean>;
}

let nextId = 1;

export class PermissionManager {
  private readonly pending: Pending[] = [];
  private readonly privateDecisions = new Map<string, boolean>();
  private readonly store: SiteSettingsStore;
  private readonly host: PermissionHost;

  constructor(store: SiteSettingsStore, host: PermissionHost) {
    this.store = store;
    this.host = host;
  }

  private decision(origin: string, kind: PermissionKind, isPrivate: boolean): boolean | null {
    if (isPrivate) {
      const d = this.privateDecisions.get(`${origin}|${kind}`);
      return d === undefined ? null : d;
    }
    const v = this.store.get(origin, `perm:${kind}`);
    return v === 'allow' ? true : v === 'deny' ? false : null;
  }

  private remember(origin: string, kind: PermissionKind, allow: boolean, isPrivate: boolean): void {
    if (isPrivate) this.privateDecisions.set(`${origin}|${kind}`, allow);
    else this.store.set(origin, `perm:${kind}`, allow ? 'allow' : 'deny');
  }

  /** Install handlers on a website session. */
  install(ses: Session, isPrivate: boolean): void {
    ses.setPermissionRequestHandler((wc, permission, callback, details) => {
      if (ALWAYS_ALLOWED.has(permission)) return callback(true);
      const tab = this.host.tabForWebContents(wc);

      if (permission === 'openExternal') {
        const url = (details as Electron.OpenExternalPermissionRequest).externalURL ?? '';
        const origin = siteKey(details.requestingUrl) ?? 'This page';
        this.host.confirmExternal(tab, url, origin).then(callback, () => callback(false));
        return;
      }

      const kinds = this.kindsFor(permission, details);
      const origin = siteKey(details.requestingUrl);
      if (!kinds || !origin || !tab) return callback(false);

      const decisions = kinds.map((k) => this.decision(origin, k, isPrivate));
      if (decisions.some((d) => d === false)) return callback(false);
      if (decisions.every((d) => d === true)) {
        if (permission === 'media') tab.capturing = true;
        return callback(true);
      }
      this.pending.push({
        id: nextId++,
        tab,
        wcId: wc.id,
        origin,
        kinds,
        callback: (granted) => {
          if (granted && permission === 'media') tab.capturing = true;
          callback(granted);
        },
      });
      this.host.promptsChanged(tab.win.id);
    });

    ses.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) => {
      if (ALWAYS_ALLOWED.has(permission)) return true;
      const origin = siteKey(requestingOrigin);
      if (!origin) return false;
      let kind: PermissionKind | null = null;
      if (permission === 'media') {
        const mt = (details as { mediaType?: string }).mediaType;
        kind = mt === 'video' ? 'camera' : mt === 'audio' ? 'microphone' : null;
      } else if (permission === 'geolocation') kind = 'geolocation';
      else if (permission === 'notifications') kind = 'notifications';
      if (!kind) return false;
      return this.decision(origin, kind, isPrivate) === true;
    });

    ses.setDevicePermissionHandler(() => false);
    ses.on('select-hid-device', (e, _d, cb) => { e.preventDefault(); cb(''); });
    ses.on('select-serial-port', (e, _p, _wc, cb) => { e.preventDefault(); cb(''); });
    ses.on('select-usb-device', (e, _d, cb) => { e.preventDefault(); cb(); });
  }

  private kindsFor(permission: string, details: Electron.PermissionRequest | Electron.MediaAccessPermissionRequest): PermissionKind[] | null {
    if (permission === 'media') {
      const types = (details as Electron.MediaAccessPermissionRequest).mediaTypes ?? [];
      const kinds: PermissionKind[] = [];
      if (types.includes('video')) kinds.push('camera');
      if (types.includes('audio')) kinds.push('microphone');
      return kinds.length ? kinds : null;
    }
    if (permission === 'geolocation') return ['geolocation'];
    if (permission === 'notifications') return ['notifications'];
    return null;
  }

  /** The prompt to show for a window's active tab, if any. */
  promptFor(tab: Tab | null): PermissionPrompt | null {
    if (!tab) return null;
    const p = this.pending.find((x) => x.tab === tab);
    if (!p) return null;
    const what = p.kinds.map((k) => LABELS[k]);
    return { id: p.id, origin: p.origin, what: what.length > 1 ? `${what.slice(0, -1).join(', ')} and ${what.at(-1)}` : what[0]! };
  }

  respond(id: number, allow: boolean, windowId: number): void {
    const idx = this.pending.findIndex((p) => p.id === id && p.tab.win.id === windowId);
    if (idx < 0) return;
    const [p] = this.pending.splice(idx, 1);
    for (const k of p!.kinds) this.remember(p!.origin, k, allow, p!.tab.isPrivate);
    p!.callback(allow);
    // Other queued requests from the same site for the same things resolve too.
    for (let i = this.pending.length - 1; i >= 0; i--) {
      const q = this.pending[i]!;
      if (q.origin !== p!.origin || q.tab.isPrivate !== p!.tab.isPrivate) continue;
      const d = q.kinds.map((k) => this.decision(q.origin, k, q.tab.isPrivate));
      if (d.some((x) => x === false)) { this.pending.splice(i, 1); q.callback(false); }
      else if (d.every((x) => x === true)) { this.pending.splice(i, 1); q.callback(true); }
    }
    this.host.promptsChanged(windowId);
  }

  /** Deny everything still waiting for a page that navigated away or closed. */
  cancelForWebContents(wc: WebContents): void {
    const id = wc.id;
    let changed: number | null = null;
    for (let i = this.pending.length - 1; i >= 0; i--) {
      const p = this.pending[i]!;
      if (p.wcId !== id) continue;
      this.pending.splice(i, 1);
      p.callback(false);
      changed = p.tab.win.id;
    }
    if (changed !== null) this.host.promptsChanged(changed);
  }

  cancelForTab(tab: Tab): void {
    for (let i = this.pending.length - 1; i >= 0; i--) {
      const p = this.pending[i]!;
      if (p.tab !== tab) continue;
      this.pending.splice(i, 1);
      p.callback(false);
    }
  }

  list(): SitePermission[] {
    return this.store.permissions();
  }

  reset(origin: string, permission: PermissionKind): void {
    this.store.delete(origin, `perm:${permission}`);
  }

  clearAll(): void {
    this.store.deleteKeyPrefix('perm:');
  }

  clearPrivate(): void {
    this.privateDecisions.clear();
  }

  get pendingCount(): number {
    return this.pending.length;
  }
}

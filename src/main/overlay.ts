// A small transparent WebContentsView drawn above the page, for address-bar suggestions,
// permission prompts, the bookmark editor, the ad blocker panel and the video menu (HTML in the UI view cannot draw over tabs).
// Created when first needed and destroyed after a minute unused, to keep memory low.
import { WebContentsView } from 'electron';
import { ctx } from './context.ts';
import { DEVTOOLS_ENABLED, PRELOAD_UI } from './env.ts';
import { registerSender, unregisterSender } from './ipc.ts';
import type { OverlayPayload } from '../shared/types.ts';
import type { BrowserWindowCtl } from './window.ts';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const IDLE_DESTROY_MS = 60_000;

export class Overlay {
  private view: WebContentsView | null = null;
  private loaded = false;
  private queued: OverlayPayload | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  mode: OverlayPayload['mode'] | null = null;
  /** Last popup closed by losing focus, so a click on its own button does not reopen it. */
  private blurClosed: { mode: OverlayPayload['mode']; at: number } | null = null;
  private readonly owner: BrowserWindowCtl;

  constructor(owner: BrowserWindowCtl) {
    this.owner = owner;
  }

  get webContents(): Electron.WebContents | null {
    return this.view && !this.view.webContents.isDestroyed() ? this.view.webContents : null;
  }

  private ensure(): WebContentsView {
    if (this.view) return this.view;
    const view = new WebContentsView({
      webPreferences: {
        session: ctx.uiSession,
        preload: PRELOAD_UI,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        devTools: DEVTOOLS_ENABLED,
        spellcheck: false,
        transparent: true,
        // The overlay is created by the first letter typed into the address bar; it must
        // not take the keys that follow (it gets focus only when show(..., true) asks).
        focusOnNavigation: false,
      },
    });
    view.setBackgroundColor('#00000000');
    view.setVisible(false);
    const wc = view.webContents;
    registerSender(wc, 'overlay', this.owner.id);
    this.owner.attachShortcuts(wc);
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (e) => e.preventDefault());
    wc.once('did-finish-load', () => {
      this.loaded = true;
      if (this.queued) {
        wc.send('overlay:show', this.queued);
        this.queued = null;
      }
    });
    wc.on('blur', () => {
      // The bookmark editor and shield panel close when focus leaves them; prompts stay
      // until answered.
      if (this.mode === 'bookmark' || this.mode === 'shield' || this.mode === 'video') {
        this.blurClosed = { mode: this.mode, at: Date.now() };
        this.hide(this.mode);
      }
    });
    wc.loadURL('treebrower://overlay/').catch(() => {});
    this.view = view;
    this.loaded = false;
    this.owner.win.contentView.addChildView(view);
    return view;
  }

  show(payload: OverlayPayload, bounds: Rect, focus = false): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const view = this.ensure();
    this.mode = payload.mode;
    view.setBounds(roundRect(bounds));
    // Re-adding moves it to the top, above the tab that may just have been attached.
    this.owner.win.contentView.addChildView(view);
    view.setVisible(true);
    if (this.loaded) view.webContents.send('overlay:show', payload);
    else this.queued = payload;
    if (focus) view.webContents.focus();
  }

  /** Send new data without moving or focusing (e.g. selection changes). */
  update(payload: OverlayPayload, bounds?: Rect): void {
    if (!this.view || this.mode !== payload.mode) return;
    if (bounds) this.view.setBounds(roundRect(bounds));
    if (this.loaded) this.view.webContents.send('overlay:show', payload);
    else this.queued = payload;
  }

  hide(mode?: OverlayPayload['mode']): void {
    if (!this.view || (mode && this.mode !== mode)) return;
    this.view.setVisible(false);
    this.mode = null;
    this.queued = null;
    if (this.loaded) this.view.webContents.send('overlay:hide');
    if (!this.idleTimer) {
      this.idleTimer = setTimeout(() => this.destroy(), IDLE_DESTROY_MS);
      this.idleTimer.unref?.();
    }
  }

  /** True if this popup just closed because focus moved (for example to its button). */
  justClosed(mode: OverlayPayload['mode']): boolean {
    const b = this.blurClosed;
    return !!b && b.mode === mode && Date.now() - b.at < 400;
  }

  /** Keep above newly attached tab views. */
  raise(): void {
    if (this.view && this.mode) this.owner.win.contentView.addChildView(this.view);
  }

  destroy(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const view = this.view;
    if (!view) return;
    this.view = null;
    this.mode = null;
    this.loaded = false;
    this.queued = null;
    if (!this.owner.isClosed) this.owner.win.contentView.removeChildView(view);
    const wc = view.webContents;
    if (!wc.isDestroyed()) {
      unregisterSender(wc);
      wc.close();
    }
  }
}

function roundRect(r: Rect): Rect {
  return { x: Math.round(r.x), y: Math.round(r.y), width: Math.max(1, Math.round(r.width)), height: Math.max(1, Math.round(r.height)) };
}

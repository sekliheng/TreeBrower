// The Download button on videos. Runs in the sandboxed, context-isolated preload world of
// every frame of a website and exposes nothing to the page:
//  - It wakes only when a <video> gets its size and length (a media event), so pages
//    without video cost nothing. No polling and no observers.
//  - It tells main the element's size, length and address; main decides whether anything
//    can be downloaded and whether the button may show. The page never sees that answer.
//  - The button lives in a closed shadow root, styled through the CSSOM (no markup or
//    style sheet a page's CSP could block). Only real clicks (isTrusted) count, and a click
//    only asks main to open TreeBrower's own menu: a page can never start a download.
import { ipcRenderer } from 'electron';

const MIN_WIDTH = 200;
const MIN_HEIGHT = 112;
const SHOW_ON_PLAY_MS = 3000;
const HIDE_AFTER_LEAVE_MS = 600;
const HIDE_AFTER_IDLE_MS = 2500;

interface Tracked {
  id: number;
  /** Main said the button may show for this element. */
  offered: boolean;
  /** A question to main is in flight for this address. */
  asked: string;
}

const doc = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => (b % 36).toString(36)).join('').padEnd(8, '0');
const tracked = new WeakMap<HTMLVideoElement, Tracked>();
const offered = new Set<WeakRef<HTMLVideoElement>>();
let nextId = 1;

let host: HTMLElement | null = null;
let button: HTMLButtonElement | null = null;
let current: HTMLVideoElement | null = null;
let hideTimer = 0;
let pointerWatching = false;

function set(el: HTMLElement | SVGElement, styles: Record<string, string>): void {
  for (const [k, val] of Object.entries(styles)) el.style.setProperty(k, val, 'important');
}

const isLive = (v: HTMLVideoElement) => v.duration === Number.POSITIVE_INFINITY;

/** Tiny videos, silent looping backgrounds and muted previews are not offered. */
function worthOffering(v: HTMLVideoElement): boolean {
  const r = v.getBoundingClientRect();
  // The size it is shown at: thumbnails and hidden players are often large files.
  if (r.width < MIN_WIDTH || r.height < MIN_HEIGHT) return false;
  if (v.videoWidth === 0 && v.videoHeight === 0) return false;
  if (v.muted && !v.controls && (v.loop || (Number.isFinite(v.duration) && v.duration < 10))) return false;
  return true;
}

function ask(v: HTMLVideoElement, encrypted = false): void {
  let t = tracked.get(v);
  if (!t) {
    t = { id: nextId++, offered: false, asked: '' };
    tracked.set(v, t);
  }
  const src = v.currentSrc || v.src || '';
  // A stream's length is often set after its first frames: ask again when it stops being endless.
  const key = `${src}|${v.videoWidth}x${v.videoHeight}|${encrypted || !!v.mediaKeys}|${isLive(v)}`;
  if (t.asked === key) return;
  // Main hears about ignored videos too, so it knows the page has no video worth offering.
  const ignored = !encrypted && !worthOffering(v);
  if (ignored && t.asked === `ignored|${key}`) return;
  t.asked = ignored ? `ignored|${key}` : key;
  const item = t;
  ipcRenderer.invoke('treebrower/video-seen', {
    doc,
    id: t.id,
    src: src.length <= 8192 ? src : '',
    width: v.videoWidth,
    height: v.videoHeight,
    duration: Number.isFinite(v.duration) ? v.duration : -1,
    live: isLive(v),
    encrypted: encrypted || !!v.mediaKeys,
    ignored,
  }).then((yes: unknown) => {
    if (item.asked !== key) return;
    item.offered = yes === true;
    if (item.offered) {
      offered.add(new WeakRef(v));
      watchPointer();
    } else if (current === v) hide();
  }, () => {});
}

// ------------------------------------------------------------------ the button

function ensureButton(): HTMLButtonElement {
  if (host && button) return button;
  host = document.createElement('treebrower-video-download');
  // A manual popover sits in the top layer, so it also shows over a fullscreen player.
  host.setAttribute('popover', 'manual');
  set(host, {
    position: 'fixed', inset: 'auto', margin: '0', padding: '0', border: '0', background: 'transparent', overflow: 'visible',
    width: 'auto', height: 'auto', 'max-width': 'none', 'max-height': 'none', 'z-index': '2147483647', 'pointer-events': 'auto',
    color: 'initial', 'font-size': '13px', transform: 'none', opacity: '1', visibility: 'visible',
  });
  const root = host.attachShadow({ mode: 'closed' });
  const b = document.createElement('button');
  b.type = 'button';
  b.setAttribute('aria-label', 'Download video');
  b.title = 'Download video';
  set(b, {
    display: 'flex', 'align-items': 'center', gap: '6px', height: '30px', padding: '0 11px 0 9px', margin: '0',
    'border-radius': '15px', border: '1px solid rgba(255,255,255,0.35)', background: 'rgba(20,16,17,0.82)', color: '#FFFFFF',
    font: '600 13px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif', cursor: 'pointer',
    'box-shadow': '0 1px 4px rgba(0,0,0,0.35)', outline: 'none', 'letter-spacing': 'normal', 'text-transform': 'none',
  });
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M8 2v8m0 0L4.5 6.5M8 10l3.5-3.5M3 13h10');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.8');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  const label = document.createElement('span');
  label.textContent = 'Download';
  b.append(svg, label);
  const lit = (on: boolean) => set(b, { background: on ? 'rgba(211,34,42,0.95)' : 'rgba(20,16,17,0.82)' });
  b.addEventListener('pointerenter', () => { lit(true); clearTimeout(hideTimer); });
  b.addEventListener('pointerleave', () => { lit(false); scheduleHide(HIDE_AFTER_LEAVE_MS); });
  b.addEventListener('focus', () => { set(b, { 'box-shadow': '0 0 0 3px #FF6B66' }); clearTimeout(hideTimer); });
  b.addEventListener('blur', () => { set(b, { 'box-shadow': '0 1px 4px rgba(0,0,0,0.35)' }); scheduleHide(HIDE_AFTER_LEAVE_MS); });
  // The player under the button must not see these as clicks on the video.
  for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'dblclick', 'touchstart', 'touchend']) {
    b.addEventListener(type, (e) => e.stopPropagation());
  }
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    e.preventDefault();
    if (!e.isTrusted || !current) return;
    const t = tracked.get(current);
    if (!t?.offered) return;
    // detail 0: activated from the keyboard (Enter or Space), not at the pointer.
    ipcRenderer.send('treebrower/video-click', { doc, id: t.id, keyboard: e.detail === 0 });
  });
  b.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); hide(); current?.focus(); }
  });
  root.append(b);
  button = b;
  return b;
}

function place(): void {
  if (!host || !current) return;
  const r = current.getBoundingClientRect();
  if (r.width < 1 || r.bottom < 0 || r.top > innerHeight) {
    hide();
    return;
  }
  const top = Math.max(4, r.top) + 10;
  const right = Math.max(4, innerWidth - r.right) + 10;
  set(host, { top: `${top}px`, right: `${right}px`, left: 'auto', bottom: 'auto' });
}

function show(v: HTMLVideoElement, ms: number): void {
  if (!tracked.get(v)?.offered) return;
  ensureButton();
  const h = host!;
  // Inside a fullscreen element only its own subtree shows, so the host goes there too.
  const parent = document.fullscreenElement && !(document.fullscreenElement instanceof HTMLVideoElement)
    ? document.fullscreenElement : document.documentElement;
  if (h.parentNode !== parent) parent.append(h);
  current = v;
  place();
  try {
    if (!h.matches(':popover-open')) h.showPopover();
  } catch {
    /* not connected or not allowed: drawn in place instead */
  }
  clearTimeout(hideTimer);
  if (ms > 0) scheduleHide(ms);
}

function scheduleHide(ms: number): void {
  clearTimeout(hideTimer);
  hideTimer = window.setTimeout(() => {
    if (host && button && host.matches(':hover')) return scheduleHide(ms);
    if (document.activeElement === host) return;
    hide();
  }, ms);
}

function hide(): void {
  clearTimeout(hideTimer);
  current = null;
  if (!host) return;
  try {
    if (host.matches(':popover-open')) host.hidePopover();
  } catch {
    /* already hidden */
  }
  host.remove();
}

function offeredAt(x: number, y: number): HTMLVideoElement | null {
  for (const ref of offered) {
    const v = ref.deref();
    if (!v || !v.isConnected) {
      offered.delete(ref);
      continue;
    }
    const r = v.getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return v;
  }
  return null;
}

/** Pointer tracking starts only once a video on this page was offered. */
function watchPointer(): void {
  if (pointerWatching) return;
  pointerWatching = true;
  let queued = false;
  let lastX = 0;
  let lastY = 0;
  window.addEventListener('pointermove', (e) => {
    lastX = e.clientX;
    lastY = e.clientY;
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      const v = offeredAt(lastX, lastY);
      if (v) show(v, HIDE_AFTER_IDLE_MS);
      else if (current) scheduleHide(HIDE_AFTER_LEAVE_MS);
    });
  }, { capture: true, passive: true });
  window.addEventListener('scroll', () => { if (current) place(); }, { capture: true, passive: true });
  window.addEventListener('resize', () => { if (current) place(); }, { passive: true });
  window.addEventListener('focusin', (e) => {
    const v = e.target instanceof HTMLVideoElement ? e.target : null;
    if (v && tracked.get(v)?.offered) show(v, 0);
  }, true);
  document.addEventListener('fullscreenchange', () => {
    const v = current;
    if (!v) return;
    hide();
    show(v, SHOW_ON_PLAY_MS);
  });
}

// ------------------------------------------------------------------ media events

const isVideo = (t: EventTarget | null): t is HTMLVideoElement => t instanceof HTMLVideoElement;

window.addEventListener('loadedmetadata', (e) => { if (isVideo(e.target)) ask(e.target); }, true);
window.addEventListener('durationchange', (e) => {
  if (isVideo(e.target) && tracked.has(e.target)) ask(e.target);
}, true);
window.addEventListener('encrypted', (e) => { if (isVideo(e.target)) ask(e.target, true); }, true);
window.addEventListener('play', (e) => {
  if (!isVideo(e.target)) return;
  const v = e.target;
  // A video shown or enlarged since its metadata arrived is checked again.
  if (v.readyState >= 1) ask(v);
  if (tracked.get(v)?.offered) show(v, SHOW_ON_PLAY_MS);
}, true);
// A video already playing when the preload starts would send no events of its own.
window.addEventListener('DOMContentLoaded', () => {
  for (const v of Array.from(document.getElementsByTagName('video'))) if (v.readyState >= 1) ask(v);
}, { once: true });

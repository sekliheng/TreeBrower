// Shared helpers for internal pages.
import { icon, type IconName } from '../shared/icons.ts';

interface TbPageApi {
  send(channel: string, payload?: unknown): void;
  invoke<T = unknown>(channel: string, payload?: unknown): Promise<T>;
  on(channel: string, cb: (data: unknown) => void): () => void;
}
export const tb = (window as unknown as { tb: TbPageApi }).tb;
export const isMac = navigator.platform.toLowerCase().includes('mac');

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export function iconButton(name: IconName, label: string, cls = 'btn'): HTMLButtonElement {
  const b = el('button', cls);
  b.append(icon(name), el('span', '', label));
  return b;
}

/** Remove/delete buttons: warning icon plus text, never color alone. */
export function dangerButton(label: string): HTMLButtonElement {
  return iconButton('trash', label, 'btn danger');
}

export function favicon(src: string | null, url: string): HTMLElement {
  if (src) {
    const img = el('img', 'fav');
    img.alt = '';
    img.src = src;
    return img;
  }
  const span = el('span', 'fav');
  span.append(icon(url.startsWith('treebrower:') ? 'tree' : 'globe'));
  return span;
}

export function host(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

export function openUrl(url: string, e?: MouseEvent): void {
  const newTab = !!e && (e.button === 1 || (isMac ? e.metaKey : e.ctrlKey));
  tb.send('page:open', { url, newTab });
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

export function dayLabel(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((start(today) - start(d)) / 86_400_000);
  const date = d.toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
  if (diff === 0) return `Today – ${date}`;
  if (diff === 1) return `Yesterday – ${date}`;
  return date;
}

export function timeLabel(ts: number): string {
  return new Date(ts).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

/**
 * A virtualized list: only rows near the viewport exist in the DOM, so thousands of
 * history entries cost the same as a screenful. All rows share one fixed height.
 */
export class VirtualList<T> {
  private items: T[] = [];
  private readonly spacer: HTMLElement;
  private readonly layer: HTMLElement;
  private rendered = new Map<number, HTMLElement>();
  private frame = 0;
  private readonly scroller: HTMLElement;
  private readonly rowHeight: number;
  private readonly renderRow: (item: T, index: number) => HTMLElement;
  onNearEnd: (() => void) | null = null;

  constructor(scroller: HTMLElement, rowHeight: number, renderRow: (item: T, index: number) => HTMLElement) {
    this.scroller = scroller;
    this.rowHeight = rowHeight;
    this.renderRow = renderRow;
    this.spacer = el('div', 'vl-spacer');
    this.layer = el('div', 'vl-layer');
    this.spacer.append(this.layer);
    scroller.append(this.spacer);
    scroller.addEventListener('scroll', () => this.schedule(), { passive: true });
    new ResizeObserver(() => this.schedule()).observe(scroller);
  }

  setItems(items: T[]): void {
    this.items = items;
    for (const e of this.rendered.values()) e.remove();
    this.rendered.clear();
    this.spacer.style.height = `${items.length * this.rowHeight}px`;
    this.schedule();
  }

  get length(): number {
    return this.items.length;
  }

  private schedule(): void {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.draw();
    });
  }

  private draw(): void {
    const top = this.scroller.scrollTop - this.spacer.offsetTop;
    const h = this.scroller.clientHeight;
    const first = Math.max(0, Math.floor(top / this.rowHeight) - 10);
    const last = Math.min(this.items.length, Math.ceil((top + h) / this.rowHeight) + 10);
    for (const [i, e] of this.rendered) {
      if (i < first || i >= last) {
        e.remove();
        this.rendered.delete(i);
      }
    }
    for (let i = first; i < last; i++) {
      if (this.rendered.has(i)) continue;
      const row = this.renderRow(this.items[i]!, i);
      row.classList.add('vl-row');
      row.style.transform = `translateY(${i * this.rowHeight}px)`;
      row.style.height = `${this.rowHeight}px`;
      this.layer.append(row);
      this.rendered.set(i, row);
    }
    if (this.onNearEnd && last >= this.items.length - 20) this.onNearEnd();
  }
}

export function setTitleIcon(target: HTMLElement, name: IconName): void {
  target.prepend(icon(name));
}

export { icon };

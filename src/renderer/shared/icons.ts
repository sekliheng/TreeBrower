// Small line icons drawn with currentColor. Constant markup only; never user data.
const PATHS: Record<string, string> = {
  back: '<path d="M10 3 5 8l5 5"/>',
  forward: '<path d="m6 3 5 5-5 5"/>',
  reload: '<path d="M13 8a5 5 0 1 1-1.5-3.5"/><path d="M13 2.5v3h-3"/>',
  stop: '<path d="m4 4 8 8M12 4l-8 8"/>',
  close: '<path d="m4.5 4.5 7 7M11.5 4.5l-7 7"/>',
  home: '<path d="M2.5 7.5 8 3l5.5 4.5"/><path d="M4 6.5V13h3V10h2v3h3V6.5"/>',
  plus: '<path d="M8 3v10M3 8h10"/>',
  star: '<path d="m8 2 1.8 3.8 4.2.5-3.1 2.9.8 4.1L8 11.3l-3.7 2 .8-4.1L2 6.3l4.2-.5z"/>',
  menu: '<circle cx="8" cy="3.5" r=".6"/><circle cx="8" cy="8" r=".6"/><circle cx="8" cy="12.5" r=".6"/>',
  download: '<path d="M8 2.5v8M4.5 7 8 10.5 11.5 7M3 13.5h10"/>',
  lock: '<rect x="3.5" y="7" width="9" height="6.5" rx="1.2"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/>',
  warning: '<path d="M8 2.2 14.2 13H1.8z"/><path d="M8 6.5v3"/><circle cx="8" cy="11.3" r=".4"/>',
  info: '<circle cx="8" cy="8" r="5.8"/><path d="M8 7.3v3.7"/><circle cx="8" cy="5" r=".4"/>',
  globe: '<circle cx="8" cy="8" r="5.8"/><path d="M2.2 8h11.6M8 2.2c1.8 1.6 2.6 3.6 2.6 5.8S9.8 12.2 8 13.8C6.2 12.2 5.4 10.2 5.4 8S6.2 3.8 8 2.2z"/>',
  file: '<path d="M4 2h5l3 3v9H4z"/><path d="M9 2v3h3"/>',
  search: '<circle cx="7" cy="7" r="4.2"/><path d="m10.2 10.2 3.3 3.3"/>',
  clock: '<circle cx="8" cy="8" r="5.8"/><path d="M8 4.8V8l2.2 1.4"/>',
  bookmark: '<path d="M4 2.5h8v11L8 10.8 4 13.5z"/>',
  speaker: '<path d="M2.5 6h2.5L8.5 3v10L5 10H2.5z"/><path d="M11 5.5a3.5 3.5 0 0 1 0 5M12.8 3.8a6 6 0 0 1 0 8.4"/>',
  muted: '<path d="M2.5 6h2.5L8.5 3v10L5 10H2.5z"/><path d="m11 6 3.5 4M14.5 6 11 10"/>',
  trash: '<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 9h5.6l.7-9"/>',
  folder: '<path d="M2 4.2h4.2l1.3 1.5H14V13H2z"/>',
  pause: '<path d="M5.5 3.5v9M10.5 3.5v9"/>',
  play: '<path d="m5 3 8 5-8 5z"/>',
  open: '<path d="M9 2.5h4.5V7M13.5 2.5 7.5 8.5M12 9.5V13.5H2.5V4H6.5"/>',
  edit: '<path d="m10.5 2.5 3 3L6 13H3v-3z"/>',
  tree: '<path d="M8 1.8 12.6 8H10l3 4H3l3-4H3.4z"/><path d="M8 12v2.3"/>',
  mask: '<path d="M2 6c2-1.2 10-1.2 12 0 0 3.2-1.6 5-3.6 5-1.2 0-1.6-1.2-2.4-1.2S6.8 11 5.6 11C3.6 11 2 9.2 2 6z"/>',
  zoom: '<circle cx="7" cy="7" r="4.2"/><path d="m10.2 10.2 3.3 3.3M5 7h4M7 5v4"/>',
  up: '<path d="m3.5 10 4.5-4.5 4.5 4.5"/>',
  down: '<path d="m3.5 6 4.5 4.5L12.5 6"/>',
  shield: '<path d="M8 1.8 13 3.6v4.1c0 3.1-2.1 5.4-5 6.5-2.9-1.1-5-3.4-5-6.5V3.6z"/>',
  video: '<rect x="1.8" y="3.5" width="9" height="9" rx="1.5"/><path d="m10.8 7 3.4-2v6l-3.4-2"/><path d="M6.3 5.8v4.4M4.6 8.6l1.7 1.6 1.7-1.6"/>',
  'video-off': '<rect x="1.8" y="3.5" width="9" height="9" rx="1.5"/><path d="m10.8 7 3.4-2v6l-3.4-2"/><path d="m2 2 12 12"/>',
  'shield-off': '<path d="M8 1.8 13 3.6v4.1c0 3.1-2.1 5.4-5 6.5-2.9-1.1-5-3.4-5-6.5V3.6z"/><path d="m2 2 12 12"/>',
};

export type IconName = keyof typeof PATHS & string;

export function icon(name: IconName, extraClass = ''): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('class', `icon ${extraClass}`.trim());
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = PATHS[name] ?? '';
  return svg;
}

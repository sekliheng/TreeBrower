// Address-bar input parsing and URL classification. Pure: no Electron or DOM imports,
// so it runs in unit tests, the main process and the renderer alike.

export const INTERNAL_SCHEME = 'treebrower';
export const INTERNAL_PAGES = ['newtab', 'history', 'bookmarks', 'downloads', 'settings'] as const;
export type InternalPage = (typeof INTERNAL_PAGES)[number];
export const NEW_TAB_URL = 'treebrower://newtab/';

export interface SearchEngine {
  id: string;
  name: string;
  template: string; // `%s` is replaced with the encoded query
}

/** The default search engine, also used when a saved choice is unknown. */
export const DEFAULT_SEARCH_ENGINE = 'google';

export const SEARCH_ENGINES: readonly SearchEngine[] = [
  { id: 'google', name: 'Google', template: 'https://www.google.com/search?q=%s' },
  { id: 'duckduckgo', name: 'DuckDuckGo', template: 'https://duckduckgo.com/?q=%s' },
  { id: 'bing', name: 'Bing', template: 'https://www.bing.com/search?q=%s' },
  { id: 'brave', name: 'Brave Search', template: 'https://search.brave.com/search?q=%s' },
  { id: 'startpage', name: 'Startpage', template: 'https://www.startpage.com/do/search?q=%s' },
  { id: 'ecosia', name: 'Ecosia', template: 'https://www.ecosia.org/search?q=%s' },
];

export function getSearchEngine(id: string): SearchEngine {
  return SEARCH_ENGINES.find((e) => e.id === id) ?? SEARCH_ENGINES.find((e) => e.id === DEFAULT_SEARCH_ENGINE)!;
}

export function searchUrl(query: string, engineId: string): string {
  return getSearchEngine(engineId).template.replace('%s', encodeURIComponent(query));
}

/**
 * Schemes a page can never open, and that are never opened from a URL alone.
 * `view-source:` is the one exception TreeBrower makes itself: the user can open the source
 * of an http or https page (menu, shortcut or typed address); see `viewSourceTarget`.
 */
const BLOCKED_SCHEMES = new Set([
  'view-source', 'chrome', 'chrome-extension', 'chrome-untrusted', 'devtools', 'javascript',
  'chrome-error', 'chrome-search', 'filesystem',
]);

/** Schemes a tab may display directly. */
const WEB_SCHEMES = new Set(['http', 'https', 'file', 'about', 'data', 'blob']);

export type ParsedInput =
  | { kind: 'web'; url: string }
  | { kind: 'internal'; url: string; page: InternalPage }
  | { kind: 'search'; url: string; query: string }
  | { kind: 'external'; url: string; scheme: string }
  | { kind: 'view-source'; url: string }
  | { kind: 'blocked'; reason: string };

const SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const HOST_LABEL_RE = /^(?!-)[a-zA-Z0-9-]{1,63}(?<!-)$/;
const TLD_RE = /^(?:[a-zA-Z]{2,63}|xn--[a-zA-Z0-9-]{1,59})$/;

export function getScheme(url: string): string | null {
  const m = SCHEME_RE.exec(url);
  return m ? m[1]!.toLowerCase() : null;
}

/**
 * The http or https page shown by a `view-source:` URL, or null for anything else
 * (another scheme inside, a nested view-source, no URL at all).
 */
export function viewSourceTarget(url: string): string | null {
  const m = /^view-source:(.*)$/is.exec(url.trim());
  if (!m) return null;
  let inner: URL;
  try {
    inner = new URL(m[1]!);
  } catch {
    return null;
  }
  if (inner.protocol !== 'http:' && inner.protocol !== 'https:') return null;
  if (inner.username || inner.password) return null;
  return inner.href;
}

/** The `view-source:` address for a page, or null unless it is an http or https page. */
export function viewSourceUrl(pageUrl: string): string | null {
  return viewSourceTarget(`view-source:${pageUrl}`) ? `view-source:${new URL(pageUrl).href}` : null;
}

export function isBlockedUrl(url: string): boolean {
  const s = getScheme(url.trim());
  return s !== null && BLOCKED_SCHEMES.has(s);
}

/** Parse an internal URL like treebrower://history/ into its page, or null. */
export function internalPageOf(url: string): InternalPage | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== `${INTERNAL_SCHEME}:`) return null;
  const host = u.hostname as InternalPage;
  return (INTERNAL_PAGES as readonly string[]).includes(host) ? host : null;
}

function isValidHost(host: string): boolean {
  if (host === 'localhost') return true;
  const v4 = IPV4_RE.exec(host);
  if (v4) return v4.slice(1).every((n) => Number(n) <= 255);
  if (host.startsWith('[') && host.endsWith(']')) {
    try {
      new URL(`http://${host}/`);
      return true;
    } catch {
      return false;
    }
  }
  const labels = host.split('.');
  if (labels.length < 2) return false;
  const tld = labels[labels.length - 1]!;
  return TLD_RE.test(tld) && labels.every((l) => HOST_LABEL_RE.test(l));
}

/** Split `host[:port]` from the authority part of a scheme-less input. */
function looksLikeHostAndPath(input: string): boolean {
  const authority = input.split(/[/?#]/, 1)[0]!;
  if (!authority || authority.includes('@')) return false;
  let host = authority;
  let port = '';
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    if (end < 0) return false;
    host = authority.slice(0, end + 1);
    port = authority.slice(end + 1);
    if (port && !/^:\d{1,5}$/.test(port)) return false;
  } else {
    const idx = authority.lastIndexOf(':');
    if (idx >= 0) {
      host = authority.slice(0, idx);
      port = authority.slice(idx);
      if (!/^:\d{1,5}$/.test(port)) return false;
    }
  }
  if (port && Number(port.slice(1)) > 65535) return false;
  return isValidHost(host.toLowerCase());
}

function isLocalHost(input: string): boolean {
  const host = input.split(/[/?#:]/, 1)[0]!.toLowerCase();
  return host === 'localhost' || IPV4_RE.test(host) || input.startsWith('[');
}

/** Interpret what the user typed into the address bar. */
export function parseInput(raw: string, engineId: string): ParsedInput | null {
  const input = raw.trim();
  if (!input) return null;

  const scheme = getScheme(input);
  if (scheme === 'view-source') {
    // Typed by the user: allowed for http and https pages only.
    const target = viewSourceTarget(input);
    return target ? { kind: 'view-source', url: `view-source:${target}` } : { kind: 'blocked', reason: 'view-source: works only for http and https pages' };
  }
  if (scheme && BLOCKED_SCHEMES.has(scheme)) {
    return { kind: 'blocked', reason: `${scheme}: URLs are not available in TreeBrower` };
  }

  if (scheme === INTERNAL_SCHEME) {
    const page = internalPageOf(input);
    if (page) return { kind: 'internal', url: `${INTERNAL_SCHEME}://${page}/`, page };
    return { kind: 'blocked', reason: 'Unknown TreeBrower page' };
  }

  // A real scheme, but not "localhost:3000" or "example.com:8080/path".
  if (scheme && !/\s/.test(input) && !looksLikeHostAndPath(input)) {
    if (WEB_SCHEMES.has(scheme)) {
      if (scheme === 'about' && input.toLowerCase() !== 'about:blank') {
        return { kind: 'blocked', reason: 'Only about:blank is available' };
      }
      try {
        const url = new URL(input);
        return { kind: 'web', url: url.href };
      } catch {
        return { kind: 'search', url: searchUrl(input, engineId), query: input };
      }
    }
    // mailto:, tel:, zoommtg: and others. "Ask before opening" happens in main.
    if (/^[a-z][a-z0-9+.-]*:[^\s]+$/i.test(input) && !/^[a-z]+:\/\/$/i.test(input)) {
      return { kind: 'external', url: input, scheme };
    }
  }

  if (!/\s/.test(input) && looksLikeHostAndPath(input)) {
    const prefix = isLocalHost(input) ? 'http://' : 'https://';
    try {
      return { kind: 'web', url: new URL(prefix + input).href };
    } catch {
      // fall through to search
    }
  }

  return { kind: 'search', url: searchUrl(input, engineId), query: input };
}

export type Security = 'secure' | 'insecure' | 'internal' | 'file' | 'cert-error' | 'none';

export function securityOf(url: string, certError = false): Security {
  if (certError) return 'cert-error';
  // A source view is as secure as the page it shows.
  url = viewSourceTarget(url) ?? url;
  const s = getScheme(url);
  if (s === 'https' || s === 'wss') return 'secure';
  if (s === 'http' || s === 'ws') {
    try {
      const host = new URL(url).hostname;
      // Chromium treats loopback as a potentially trustworthy origin.
      if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return 'secure';
    } catch {
      /* invalid */
    }
    return 'insecure';
  }
  if (s === INTERNAL_SCHEME) return 'internal';
  if (s === 'file') return 'file';
  return 'none';
}

/** The origin a permission or zoom setting is remembered for. */
export function siteKey(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin;
    if (u.protocol === 'file:') return 'file://';
  } catch {
    /* invalid */
  }
  return null;
}

/** Text shown in the address bar for a URL. New tab shows nothing. */
export function displayUrl(url: string): string {
  if (url === NEW_TAB_URL || url === 'about:blank') return '';
  return url;
}

/** A short, readable label for history and bookmark rows. */
export function prettyHost(url: string): string {
  try {
    const u = new URL(url);
    return u.host || u.protocol;
  } catch {
    return url;
  }
}

/** Schemes never handed to the OS, even if the user agrees: they can run code or open files. */
const NEVER_EXTERNAL = new Set([
  'file', 'smb', 'nfs', 'afp', 'ftp', 'jar', 'vbscript', 'javascript', 'data', 'blob', 'shell', 'ms-msdt',
  'search-ms', 'search', 'ms-officecmd', 'ms-word', 'ms-excel', 'ms-powerpoint', 'ms-cxh', 'ms-cxh-full',
  'ms-appinstaller', 'mk', 'its', 'ms-its', 'hcp', 'res', 'about', 'chrome', 'view-source', 'treebrower',
  'x-apple-systempreferences', 'applescript', 'http', 'https',
]);

/** May this link be offered to another app (after the user confirms)? */
export function isExternalAllowed(url: string): boolean {
  const s = getScheme(url);
  return !!s && !NEVER_EXTERNAL.has(s) && !BLOCKED_SCHEMES.has(s) && url.length < 4096;
}

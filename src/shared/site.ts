// The "site" of a URL for the ad blocker's per-site switch: the registrable domain from the
// public suffix list (news.example.co.uk -> example.co.uk), so one switch covers every
// subdomain. IP addresses and single-label hosts (localhost) are their own site.
import { parse } from 'tldts-experimental';

const MAX_HOST = 253;

/** The site of a web URL, or null for anything that is not http(s). */
export function siteOfUrl(url: string): string | null {
  let host: string;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    host = u.hostname;
  } catch {
    return null;
  }
  return siteOfHost(host);
}

/** The site of a hostname; null if it is not a valid hostname. */
export function siteOfHost(hostname: string): string | null {
  let host = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (!host || host.length > MAX_HOST) return null;
  const p = parse(host, { allowPrivateDomains: true });
  if (p.isIp) return host;
  if (!p.hostname || !/^[a-z0-9.-]+$/.test(p.hostname) || p.hostname.includes('..')) return null;
  if (p.domain) return p.domain;
  // A bare public suffix (co.uk) is not a site; a single-label host (localhost) is.
  return p.hostname.includes('.') ? null : p.hostname;
}

/**
 * What a person typed in the "allowed sites" box: a URL, a host or a domain. Returns
 * its site, or null if it is not one.
 */
export function siteOfInput(input: string): string | null {
  const s = input.trim();
  if (!s || s.length > 2048) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return siteOfUrl(s);
  const host = s.split(/[/?#]/)[0]!.replace(/:\d+$/, '');
  if (host.includes('@')) return null;
  return siteOfHost(host);
}

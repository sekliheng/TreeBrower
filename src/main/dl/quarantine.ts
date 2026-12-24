// Marks downloaded files as coming from the internet, so the system asks before opening
// programs: the com.apple.quarantine attribute on macOS, the Zone.Identifier stream (Mark
// of the Web) on Windows. A mark that is already there is kept.
//
// Electron does not do this for downloads by itself, so every finished download goes
// through here: Chromium's, the multi-part ones, videos and torrent files.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** A URL without user name, password or fragment; null if it is not http(s). */
function cleanUrl(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    u.username = '';
    u.password = '';
    u.hash = '';
    return u.href;
  } catch {
    return null;
  }
}

/**
 * Windows Zone.Identifier contents. Private downloads leave out the addresses, as Chrome's
 * incognito mode does.
 */
export function zoneIdentifier(url: string, referrer: string, isPrivate: boolean): string {
  const lines = ['[ZoneTransfer]', 'ZoneId=3'];
  if (!isPrivate) {
    const ref = cleanUrl(referrer);
    const host = cleanUrl(url);
    if (ref) lines.push(`ReferrerUrl=${ref}`);
    lines.push(`HostUrl=${host ?? 'about:internet'}`);
  } else {
    lines.push('HostUrl=about:internet');
  }
  return `${lines.join('\r\n')}\r\n`;
}

/** The com.apple.quarantine value: flags;hex time;agent;event id. */
export function quarantineValue(now: number): string {
  return `0083;${Math.floor(now / 1000).toString(16)};TreeBrower;${randomUUID().toUpperCase()}`;
}

export async function markFromInternet(path: string, url: string, referrer: string, isPrivate: boolean): Promise<void> {
  try {
    if (process.platform === 'darwin') {
      const has = await run('/usr/bin/xattr', ['-p', 'com.apple.quarantine', path]).then(() => true, () => false);
      if (!has) await run('/usr/bin/xattr', ['-w', 'com.apple.quarantine', quarantineValue(Date.now()), path]);
    } else if (process.platform === 'win32') {
      const stream = `${path}:Zone.Identifier`;
      if (!existsSync(stream)) writeFileSync(stream, zoneIdentifier(url, referrer, isPrivate));
    }
  } catch {
    // FAT drives and some network drives cannot hold the mark; the file stays usable.
  }
}

/** True if the file carries the mark (tests). */
export async function hasInternetMark(path: string): Promise<boolean> {
  if (process.platform === 'darwin') return run('/usr/bin/xattr', ['-p', 'com.apple.quarantine', path]).then(() => true, () => false);
  if (process.platform === 'win32') return existsSync(`${path}:Zone.Identifier`);
  return false;
}

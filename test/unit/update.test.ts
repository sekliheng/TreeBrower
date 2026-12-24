import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseVersion, compareVersions, parseRelease, isOfferable, installerName, chooseInstaller, sha256Of,
  assetUrlOk, plainNotes, GITHUB_POLICY, mockPolicy, UpdateError, type Release, type SystemInfo,
} from '../../src/shared/update.ts';

const cmp = (a: string, b: string) => compareVersions(parseVersion(a)!, parseVersion(b)!);
const HEX = 'a'.repeat(64);
const MAC_ARM: SystemInfo = { platform: 'darwin', arch: 'arm64', translated: false };
const MAC_INTEL: SystemInfo = { platform: 'darwin', arch: 'x64', translated: false };
const MAC_ROSETTA: SystemInfo = { platform: 'darwin', arch: 'x64', translated: true };
const WIN: SystemInfo = { platform: 'win32', arch: 'x64', translated: false };

/** A GitHub API release object, shaped like the real v1.1.0 answer. */
function apiRelease(tag: string, extra: Record<string, unknown> = {}, names?: string[]): Record<string, unknown> {
  const v = tag.replace(/^v/, '');
  const files = names ?? [`TreeBrower-${v}-mac-arm64.dmg`, `TreeBrower-${v}-mac-arm64.dmg.blockmap`, `TreeBrower-${v}-mac-x64.dmg`, `TreeBrower-${v}-win-x64.exe`, 'bench-mac.json'];
  return {
    tag_name: tag,
    draft: false,
    prerelease: false,
    published_at: '2026-12-23T15:19:50Z',
    body: '**New in 1.2.0**\n\n- one\n- two',
    assets: files.map((name) => ({
      name,
      size: 1000,
      digest: `sha256:${HEX}`,
      browser_download_url: `https://github.com/sekliheng/TreeBrower/releases/download/${tag}/${name}`,
    })),
    ...extra,
  };
}

test('versions compare as numbers, not text', () => {
  assert.equal(cmp('1.10.0', '1.9.0'), 1);
  assert.equal(cmp('1.9.0', '1.10.0'), -1);
  assert.equal(cmp('2.0.0', '1.99.99'), 1);
  assert.equal(cmp('1.2.10', '1.2.9'), 1);
  assert.equal(cmp('v1.2.0', '1.2.0'), 0);
  assert.equal(cmp('1.2.0-beta.1', '1.2.0'), -1);
  assert.equal(parseVersion('1.2'), null);
  assert.equal(parseVersion('latest'), null);
  assert.equal(parseVersion('1.2.3.4'), null);
  assert.equal(parseVersion(' v1.2.3 ')?.minor, 2);
});

test('only newer final releases are offered: no downgrades, drafts or pre-releases', () => {
  const r = (tag: string, extra = {}) => parseRelease(apiRelease(tag, extra));
  assert.equal(isOfferable(r('v1.10.0'), '1.9.0'), true);
  assert.equal(isOfferable(r('v1.9.0'), '1.10.0'), false, 'older: never a downgrade');
  assert.equal(isOfferable(r('v1.2.0'), '1.2.0'), false, 'same version');
  assert.equal(isOfferable(r('v1.0.0'), '1.2.0'), false);
  assert.equal(isOfferable(r('v9.0.0', { draft: true }), '1.2.0'), false);
  assert.equal(isOfferable(r('v9.0.0', { prerelease: true }), '1.2.0'), false);
  assert.equal(isOfferable(r('v9.0.0-rc.1'), '1.2.0'), false);
});

test('release responses are checked', () => {
  assert.throws(() => parseRelease(null), (e: unknown) => e instanceof UpdateError && e.kind === 'bad-response');
  assert.throws(() => parseRelease('text'), UpdateError);
  assert.throws(() => parseRelease({ ...apiRelease('v1.2.0'), tag_name: 'nightly' }), UpdateError);
  assert.throws(() => parseRelease({ ...apiRelease('v1.2.0'), assets: 'x' }), UpdateError);
  assert.throws(() => parseRelease({ ...apiRelease('v1.2.0'), draft: undefined }), UpdateError);
  assert.throws(() => parseRelease({ ...apiRelease('v1.2.0'), assets: [{ name: 'a' }] }), UpdateError);
  const ok = parseRelease(apiRelease('v1.2.0'));
  assert.equal(ok.version, '1.2.0');
  assert.equal(ok.tag, 'v1.2.0');
  assert.equal(ok.published, Date.parse('2026-12-23T15:19:50Z'));
});

test('installer names match electron-builder.yml, and Rosetta gets the Apple Silicon build', () => {
  assert.equal(installerName('1.2.0', MAC_ARM), 'TreeBrower-1.2.0-mac-arm64.dmg');
  assert.equal(installerName('1.2.0', MAC_INTEL), 'TreeBrower-1.2.0-mac-x64.dmg');
  assert.equal(installerName('1.2.0', MAC_ROSETTA), 'TreeBrower-1.2.0-mac-arm64.dmg');
  assert.equal(installerName('1.2.0', WIN), 'TreeBrower-1.2.0-win-x64.exe');
  assert.equal(installerName('1.2.0', { platform: 'win32', arch: 'x64', translated: true }), 'TreeBrower-1.2.0-win-x64.exe');
  assert.equal(installerName('1.2.0', { platform: 'win32', arch: 'arm64', translated: false }), null);
  assert.equal(installerName('1.2.0', { platform: 'linux', arch: 'x64', translated: false }), null);
});

test('the real v1.1.0 release file names are recognised for every system', () => {
  // Names copied from https://api.github.com/repos/sekliheng/TreeBrower/releases/tags/v1.1.0
  const names = [
    'bench-mac.json', 'bench-win.json', 'TreeBrower-1.1.0-mac-arm64.dmg', 'TreeBrower-1.1.0-mac-arm64.dmg.blockmap',
    'TreeBrower-1.1.0-mac-x64.dmg', 'TreeBrower-1.1.0-mac-x64.dmg.blockmap', 'TreeBrower-1.1.0-win-x64.exe', 'TreeBrower-1.1.0-win-x64.exe.blockmap',
  ];
  const rel = parseRelease(apiRelease('v1.1.0', {}, names));
  assert.equal(chooseInstaller(rel, MAC_ARM, GITHUB_POLICY).asset.name, 'TreeBrower-1.1.0-mac-arm64.dmg');
  assert.equal(chooseInstaller(rel, MAC_INTEL, GITHUB_POLICY).asset.name, 'TreeBrower-1.1.0-mac-x64.dmg');
  assert.equal(chooseInstaller(rel, MAC_ROSETTA, GITHUB_POLICY).asset.name, 'TreeBrower-1.1.0-mac-arm64.dmg');
  assert.equal(chooseInstaller(rel, WIN, GITHUB_POLICY).asset.name, 'TreeBrower-1.1.0-win-x64.exe');
  assert.equal(chooseInstaller(rel, WIN, GITHUB_POLICY).sha256, HEX);
});

test('a missing installer, digest or bad size is an error before anything is downloaded', () => {
  const kind = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return e instanceof UpdateError ? e.kind : 'other';
    }
    return 'none';
  };
  const noWin = parseRelease(apiRelease('v1.2.0', {}, ['TreeBrower-1.2.0-mac-arm64.dmg']));
  assert.equal(kind(() => chooseInstaller(noWin, WIN, GITHUB_POLICY)), 'no-installer');
  const noDigest = parseRelease(apiRelease('v1.2.0'));
  noDigest.assets.forEach((a) => (a.digest = null));
  assert.equal(kind(() => chooseInstaller(noDigest, MAC_ARM, GITHUB_POLICY)), 'verify');
  const md5 = parseRelease(apiRelease('v1.2.0'));
  md5.assets.forEach((a) => (a.digest = 'md5:0123'));
  assert.equal(kind(() => chooseInstaller(md5, MAC_ARM, GITHUB_POLICY)), 'verify');
  const zero = parseRelease(apiRelease('v1.2.0'));
  zero.assets.forEach((a) => (a.size = 0));
  assert.equal(kind(() => chooseInstaller(zero, MAC_ARM, GITHUB_POLICY)), 'bad-response');
  const huge = parseRelease(apiRelease('v1.2.0'));
  huge.assets.forEach((a) => (a.size = 5 * 1024 ** 3));
  assert.equal(kind(() => chooseInstaller(huge, MAC_ARM, GITHUB_POLICY)), 'bad-response');
  assert.equal(sha256Of(`sha256:${HEX.toUpperCase()}`), HEX);
  assert.equal(sha256Of(`sha256:${HEX.slice(1)}`), null);
});

test('only HTTPS release files of this repository are accepted', () => {
  const rel: Release = parseRelease(apiRelease('v1.2.0'));
  const asset = { ...rel.assets[0]! };
  const ok = (url: string) => assetUrlOk({ ...asset, url }, 'v1.2.0', GITHUB_POLICY);
  const base = 'https://github.com/sekliheng/TreeBrower/releases/download';
  assert.equal(ok(`${base}/v1.2.0/${asset.name}`), true);
  assert.equal(ok(`http://github.com/sekliheng/TreeBrower/releases/download/v1.2.0/${asset.name}`), false, 'http');
  assert.equal(ok(`https://github.com/someone/TreeBrower/releases/download/v1.2.0/${asset.name}`), false, 'other repo');
  assert.equal(ok(`https://evil.example/sekliheng/TreeBrower/releases/download/v1.2.0/${asset.name}`), false, 'other host');
  assert.equal(ok(`https://github.com.evil.example/sekliheng/TreeBrower/releases/download/v1.2.0/${asset.name}`), false);
  assert.equal(ok(`${base}/v1.1.0/${asset.name}`), false, 'other tag');
  assert.equal(ok(`${base}/v1.2.0/other.dmg`), false, 'other file');
  assert.equal(ok(`${base}/v1.2.0/../../x/${asset.name}`), false);
  assert.equal(ok(`https://user:pw@github.com/sekliheng/TreeBrower/releases/download/v1.2.0/${asset.name}`), false);
  assert.equal(ok(`${base}/v1.2.0/${asset.name}?x=1`), false);
  assert.equal(ok('file:///etc/passwd'), false);
  assert.equal(ok('not a url'), false);

  const redirect = (u: string) => GITHUB_POLICY.redirectOk(new URL(u));
  assert.equal(redirect('https://release-assets.githubusercontent.com/github-production-release-asset/1/2?sig=x'), true);
  assert.equal(redirect('https://objects.githubusercontent.com/x'), true);
  assert.equal(redirect('https://github.com/x'), true);
  assert.equal(redirect('http://release-assets.githubusercontent.com/x'), false);
  assert.equal(redirect('https://raw.githubusercontent.com/someone/repo/main/x.dmg'), false);
  assert.equal(redirect('https://evil.example/x'), false);
  assert.equal(redirect('https://release-assets.githubusercontent.com:8443/x'), false);

  const mock = mockPolicy('http://127.0.0.1:4567');
  assert.equal(assetUrlOk({ ...asset, url: `http://127.0.0.1:4567/sekliheng/TreeBrower/releases/download/v1.2.0/${asset.name}` }, 'v1.2.0', mock), true);
  assert.equal(mock.redirectOk(new URL('http://127.0.0.1:9999/x')), false);
});

test('release notes become plain text', () => {
  const md = '# TreeBrower 1.2.0\r\n\r\n**New:** check for updates\n\n- Fast <b>bold</b> <img src=x onerror=alert(1)>\n- See [the README](https://github.com/x) and `code`\n\n\n\n---\n<!-- hidden -->&lt;tag&gt;';
  const s = plainNotes(md);
  assert.equal(s, 'TreeBrower 1.2.0\n\nNew: check for updates\n\n• Fast bold \n• See the README (https://github.com/x) and code\n\n<tag>');
  assert.ok(plainNotes('x'.repeat(30_000)).length <= 20_001);
});

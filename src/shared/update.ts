// App updates from GitHub Releases: the rules, with no Electron or network code, so they
// can be unit tested. The network side is src/main/update/runtime.ts.

export const REPO = 'sekliheng/TreeBrower';
export const LATEST_API_URL = `https://api.github.com/repos/${REPO}/releases/latest`;
export const RELEASES_PAGE_URL = `https://github.com/${REPO}/releases`;

/** Largest installer we accept (the real ones are about 115 MB). */
export const MAX_INSTALLER_BYTES = 1024 * 1024 * 1024;
/** Longest release notes kept, in characters. */
export const MAX_NOTES = 20_000;

export type UpdateErrorKind = 'offline' | 'rate-limit' | 'bad-response' | 'no-installer' | 'download' | 'verify' | 'install' | 'cancelled';

export class UpdateError extends Error {
  readonly kind: UpdateErrorKind;
  constructor(kind: UpdateErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

// ------------------------------------------------------------------ versions

export interface Version {
  major: number;
  minor: number;
  patch: number;
  /** Pre-release part after "-", e.g. "beta.1"; empty for a normal release. */
  pre: string;
}

const VERSION_RE = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:-([0-9A-Za-z.-]{1,64}))?(?:\+[0-9A-Za-z.-]{1,64})?$/;

/** "1.10.0" or "v1.10.0" (with optional pre-release and build parts); null if not a version. */
export function parseVersion(text: string): Version | null {
  const m = VERSION_RE.exec(text.trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ?? '' };
}

/** Compares as numbers, part by part: 1.10.0 is newer than 1.9.0. A pre-release sorts before its release. */
export function compareVersions(a: Version, b: Version): number {
  for (const k of ['major', 'minor', 'patch'] as const) if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1;
  if (a.pre === b.pre) return 0;
  if (!a.pre) return 1;
  if (!b.pre) return -1;
  return a.pre < b.pre ? -1 : 1;
}

export function formatVersion(v: Version): string {
  return `${v.major}.${v.minor}.${v.patch}${v.pre ? `-${v.pre}` : ''}`;
}

// ------------------------------------------------------------------ releases

export interface ReleaseAsset {
  name: string;
  size: number;
  url: string;
  /** "sha256:<64 hex>" from the GitHub API, or null when GitHub gave none. */
  digest: string | null;
}

export interface Release {
  version: string;
  tag: string;
  draft: boolean;
  prerelease: boolean;
  notes: string;
  published: number;
  assets: ReleaseAsset[];
}

function bad(why: string): UpdateError {
  return new UpdateError('bad-response', `GitHub sent an unexpected answer (${why}).`);
}

/** Checks the shape of a GitHub "release" object and keeps only what is needed. */
export function parseRelease(json: unknown): Release {
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw bad('not a release');
  const r = json as Record<string, unknown>;
  if (typeof r.tag_name !== 'string') throw bad('no tag');
  const version = parseVersion(r.tag_name);
  if (!version) throw bad(`tag "${r.tag_name.slice(0, 40)}" is not a version number`);
  if (typeof r.draft !== 'boolean' || typeof r.prerelease !== 'boolean') throw bad('no release flags');
  if (!Array.isArray(r.assets)) throw bad('no file list');
  const assets: ReleaseAsset[] = [];
  for (const a of r.assets.slice(0, 200)) {
    if (!a || typeof a !== 'object') throw bad('bad file entry');
    const x = a as Record<string, unknown>;
    if (typeof x.name !== 'string' || typeof x.browser_download_url !== 'string' || typeof x.size !== 'number') throw bad('bad file entry');
    assets.push({
      name: x.name,
      size: x.size,
      url: x.browser_download_url,
      digest: typeof x.digest === 'string' ? x.digest : null,
    });
  }
  const published = typeof r.published_at === 'string' ? Date.parse(r.published_at) : NaN;
  return {
    version: formatVersion(version),
    tag: r.tag_name,
    draft: r.draft,
    prerelease: r.prerelease,
    notes: plainNotes(typeof r.body === 'string' ? r.body : ''),
    published: Number.isFinite(published) ? published : 0,
    assets,
  };
}

/**
 * True only for a published, final release that is newer than the running version.
 * Drafts, pre-releases, the same version and older versions (downgrades) are never offered.
 */
export function isOfferable(release: Release, current: string): boolean {
  if (release.draft || release.prerelease) return false;
  const latest = parseVersion(release.version);
  const cur = parseVersion(current);
  if (!latest || !cur || latest.pre) return false;
  return compareVersions(latest, cur) > 0;
}

// ------------------------------------------------------------------ installers

export interface SystemInfo {
  platform: string;
  arch: string;
  /** An Intel (x64) build running on Apple Silicon through Rosetta, or x64 emulation on Windows on Arm. */
  translated: boolean;
}

/** The installer file name electron-builder.yml gives this computer, or null if we build none for it. */
export function installerName(version: string, sys: SystemInfo): string | null {
  if (sys.platform === 'darwin') {
    // Apple Silicon gets the native build, also when the Intel build runs under Rosetta.
    const arch = sys.arch === 'arm64' || sys.translated ? 'arm64' : sys.arch === 'x64' ? 'x64' : null;
    return arch ? `TreeBrower-${version}-mac-${arch}.dmg` : null;
  }
  // Windows: only an x64 installer is built. It also runs on Windows on Arm (as x64).
  if (sys.platform === 'win32' && sys.arch === 'x64') return `TreeBrower-${version}-win-x64.exe`;
  return null;
}

const DIGEST_RE = /^sha256:([0-9a-f]{64})$/;

/** The lowercase hex SHA-256 from an asset digest, or null if missing or not SHA-256. */
export function sha256Of(digest: string | null): string | null {
  const m = digest ? DIGEST_RE.exec(digest.trim().toLowerCase()) : null;
  return m ? m[1]! : null;
}

// ------------------------------------------------------------------ download URLs

export interface UrlPolicy {
  /** Every installer URL must start with this: the repository's release files. */
  assetPrefix: string;
  /** Hosts a download may be redirected to. */
  redirectOk(url: URL): boolean;
}

const GITHUB_REDIRECT_HOSTS = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);

export const GITHUB_POLICY: UrlPolicy = {
  assetPrefix: `https://github.com/${REPO}/releases/download/`,
  redirectOk: (u) => u.protocol === 'https:' && GITHUB_REDIRECT_HOSTS.has(u.hostname) && !u.username && !u.password && (u.port === '' || u.port === '443'),
};

/** Development tests only: a local mock server that stands in for GitHub. */
export function mockPolicy(origin: string): UrlPolicy {
  const o = new URL(origin).origin;
  return { assetPrefix: `${o}/${REPO}/releases/download/`, redirectOk: (u) => u.origin === o };
}

/** The URL is one of this repository's release files, for exactly this asset and tag. */
export function assetUrlOk(asset: ReleaseAsset, tag: string, policy: UrlPolicy): boolean {
  let u: URL;
  try {
    u = new URL(asset.url);
  } catch {
    return false;
  }
  if (u.username || u.password || u.search || u.hash) return false;
  const prefix = new URL(policy.assetPrefix);
  if (u.protocol !== prefix.protocol || u.host !== prefix.host) return false;
  return u.pathname === `${prefix.pathname}${encodeURIComponent(tag)}/${encodeURIComponent(asset.name)}`;
}

export interface Choice {
  asset: ReleaseAsset;
  sha256: string;
}

/**
 * The installer for this computer from a release, checked: a known name, an allowed URL,
 * a sensible size and a SHA-256 digest. Throws an UpdateError that says what is wrong.
 */
export function chooseInstaller(release: Release, sys: SystemInfo, policy: UrlPolicy): Choice {
  const name = installerName(release.version, sys);
  const asset = name ? release.assets.find((a) => a.name === name) : undefined;
  if (!name || !asset) {
    throw new UpdateError('no-installer', `Version ${release.version} has no installer for this computer (${sys.platform === 'darwin' ? 'macOS' : sys.platform === 'win32' ? 'Windows' : sys.platform}, ${sys.arch}).`);
  }
  if (!assetUrlOk(asset, release.tag, policy)) throw bad('the installer is not a file of this repository');
  if (!Number.isInteger(asset.size) || asset.size <= 0 || asset.size > MAX_INSTALLER_BYTES) throw bad('the installer size is not valid');
  const sha256 = sha256Of(asset.digest);
  if (!sha256) {
    throw new UpdateError('verify', `GitHub gave no SHA-256 checksum for ${asset.name}, so the download could not be verified. It was not downloaded.`);
  }
  return { asset, sha256 };
}

// ------------------------------------------------------------------ notes

/** Release notes (Markdown) as plain text: no HTML, links written out. */
export function plainNotes(md: string): string {
  let s = md.replace(/\r\n?/g, '\n');
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  s = s.replace(/<[^>\n]{1,200}>/g, '');
  s = s.replace(/!\[([^\]\n]*)\]\([^)\n]*\)/g, '$1');
  s = s.replace(/\[([^\]\n]+)\]\(([^)\s\n]+)[^)\n]*\)/g, (_m, t: string, u: string) => (t === u ? t : `${t} (${u})`));
  s = s.replace(/^\s{0,3}#{1,6}\s+/gm, '');
  s = s.replace(/^(\s*)[-*+]\s+/gm, '$1• ');
  s = s.replace(/(\*\*|__)(.+?)\1/g, '$2');
  s = s.replace(/`([^`\n]+)`/g, '$1');
  s = s.replace(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/gm, '');
  s = s.replace(/&(amp|lt|gt|quot|#39);/g, (_m, e: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e] ?? _m);
  s = s.replace(/\n{3,}/g, '\n\n').trim();
  return s.length > MAX_NOTES ? `${s.slice(0, MAX_NOTES)}…` : s;
}

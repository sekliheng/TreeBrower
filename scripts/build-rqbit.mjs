// Builds the torrent helper (rqbit) from its pinned source release.
//
// The crate is downloaded from crates.io and checked against a SHA-256 fixed here before
// anything is unpacked or built. Cargo then builds it with --locked, so every dependency is
// the exact version in rqbit's own Cargo.lock, each checked against its crates.io checksum.
// Nothing is downloaded when TreeBrower runs.
//
// Usage: node scripts/build-rqbit.mjs [--arch arm64|x64] [--force]
// Output: build-cache/rqbit/<platform>-<arch>/rqbit[.exe]
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RQBIT_VERSION = '9.1.0';
export const RQBIT_CRATE_SHA256 = '353893f5e2099bd1dea38c407c2da9bbda3999eb1f0fdab9b6bc0ed7088a112f';
const CRATE_URL = `https://static.crates.io/crates/rqbit/rqbit-${RQBIT_VERSION}.crate`;
// No web UI, no Postgres, no Prometheus, no OpenSSL: only the HTTP API TreeBrower uses,
// with rustls for HTTPS trackers.
const FEATURES = ['--no-default-features', '--features', 'rust-tls'];

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cache = join(root, 'build-cache');
const args = process.argv.slice(2);
const arch = args.includes('--arch') ? args[args.indexOf('--arch') + 1] : process.arch;
const force = args.includes('--force');
const platform = process.platform;

const TRIPLES = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'win32-x64': 'x86_64-pc-windows-msvc',
  'win32-arm64': 'aarch64-pc-windows-msvc',
  'linux-x64': 'x86_64-unknown-linux-gnu',
  'linux-arm64': 'aarch64-unknown-linux-gnu',
};

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

async function download(url, to) {
  const res = await fetch(url, { headers: { 'User-Agent': 'treebrower-build' } });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  writeFileSync(to, Buffer.from(await res.arrayBuffer()));
}

async function main() {
  const key = `${platform}-${arch}`;
  const triple = TRIPLES[key];
  if (!triple) throw new Error(`no rqbit build for ${key}`);
  const exe = platform === 'win32' ? 'rqbit.exe' : 'rqbit';
  const outDir = join(cache, 'rqbit', key);
  const out = join(outDir, exe);
  const stamp = join(outDir, 'BUILD.json');
  const want = { version: RQBIT_VERSION, crateSha256: RQBIT_CRATE_SHA256, features: FEATURES, triple };
  if (!force && existsSync(out) && existsSync(stamp) && readFileSync(stamp, 'utf8') === JSON.stringify(want, null, 2)) {
    console.log(`rqbit ${RQBIT_VERSION} for ${key} is already built: ${out}`);
    return;
  }

  const srcRoot = join(cache, 'rqbit-src');
  mkdirSync(srcRoot, { recursive: true });
  const crate = join(srcRoot, `rqbit-${RQBIT_VERSION}.crate`);
  if (!existsSync(crate) || sha256(crate) !== RQBIT_CRATE_SHA256) {
    console.log(`Downloading ${CRATE_URL}`);
    await download(CRATE_URL, crate);
  }
  const got = sha256(crate);
  if (got !== RQBIT_CRATE_SHA256) {
    rmSync(crate, { force: true });
    throw new Error(`rqbit crate SHA-256 mismatch: expected ${RQBIT_CRATE_SHA256}, got ${got}`);
  }
  console.log(`rqbit-${RQBIT_VERSION}.crate SHA-256 verified`);
  const src = join(srcRoot, `rqbit-${RQBIT_VERSION}`);
  rmSync(src, { recursive: true, force: true });
  execFileSync('tar', ['-xzf', crate, '-C', srcRoot], { stdio: 'inherit' });

  try {
    execFileSync('rustup', ['target', 'add', triple], { stdio: 'inherit' });
  } catch {
    console.log('rustup not available; using the installed Rust toolchain as it is');
  }
  const target = join(cache, 'rqbit-target');
  console.log(`Building rqbit ${RQBIT_VERSION} for ${triple}`);
  execFileSync('cargo', ['build', '--release', '--locked', ...FEATURES, '--target', triple, '--target-dir', target], {
    cwd: src,
    stdio: 'inherit',
    env: { ...process.env, CARGO_TERM_COLOR: 'never' },
  });
  const built = join(target, triple, 'release', exe);
  mkdirSync(outDir, { recursive: true });
  copyFileSync(built, out);
  if (platform === 'darwin') {
    // Symbols are not needed at run time; electron-builder signs the helper with the app.
    execFileSync('strip', ['-x', out]);
    execFileSync('codesign', ['--force', '--sign', '-', out]);
  }
  writeFileSync(stamp, JSON.stringify(want, null, 2));
  console.log(`Built ${out} (${(readFileSync(out).length / 1048576).toFixed(1)} MB)`);
}

// Run as a script (other scripts import the pinned version from here).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}

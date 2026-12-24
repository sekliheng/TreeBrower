// Writes resources/rqbit/THIRD-PARTY-NOTICES.txt: every Rust crate compiled into the torrent
// helper (rqbit and its dependencies, for all systems TreeBrower ships on), with its version,
// license and the license texts found in its source. Run after scripts/build-rqbit.mjs, with
// the same Rust toolchain (it reads the downloaded crate sources).
//
// Usage: node scripts/rqbit-notices.mjs
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RQBIT_VERSION } from './build-rqbit.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'build-cache', 'rqbit-src', `rqbit-${RQBIT_VERSION}`);
if (!existsSync(src)) {
  console.error('Build the helper first: node scripts/build-rqbit.mjs');
  process.exit(1);
}
const FEATURES = ['--no-default-features', '--features', 'rust-tls'];

// The crates actually compiled into the program (normal dependencies, every target).
const tree = execFileSync('cargo', ['tree', '--locked', ...FEATURES, '--target', 'all', '-e', 'normal', '--prefix', 'none', '--format', '{p}'], { cwd: src, encoding: 'utf8' });
const used = new Set();
for (const line of tree.split('\n')) {
  const m = /^(\S+) v(\S+)/.exec(line.trim());
  if (m) used.add(`${m[1]}@${m[2]}`);
}

const meta = JSON.parse(execFileSync('cargo', ['metadata', '--locked', '--format-version', '1', ...FEATURES], { cwd: src, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }));
const pkgs = meta.packages.filter((p) => used.has(`${p.name}@${p.version}`)).sort((a, b) => a.name.localeCompare(b.name));

const texts = new Map(); // license text -> crate names
const lines = [];
for (const p of pkgs) {
  const dir = dirname(p.manifest_path);
  const files = readdirSync(dir).filter((f) => /^(licen[cs]e|copying|notice|unlicense)/i.test(f));
  const repo = p.repository ? ` - ${p.repository}` : '';
  lines.push(`  ${p.name} ${p.version} (${p.license ?? p.license_file ?? 'see its source'})${repo}`);
  for (const f of files) {
    const t = readFileSync(join(dir, f), 'utf8').trim();
    if (!t) continue;
    const names = texts.get(t) ?? [];
    names.push(`${p.name} ${p.version} (${f})`);
    texts.set(t, names);
  }
}

const out = [
  `TreeBrower torrent helper: rqbit ${RQBIT_VERSION} and the Rust crates compiled into it`,
  '',
  `rqbit is by Igor Katson and contributors, licensed under the Apache License 2.0.`,
  `Source: https://github.com/ikatson/rqbit , https://crates.io/crates/rqbit/${RQBIT_VERSION}`,
  `TreeBrower builds it unchanged with: cargo build --release --locked ${FEATURES.join(' ')}`,
  '',
  `${pkgs.length} crates:`,
  ...lines,
  '',
  'License texts, as found in each crate\'s source:',
  '',
];
for (const [t, names] of texts) out.push('='.repeat(78), ...names.map((n) => `  ${n}`), '', t, '');
mkdirSync(join(root, 'resources', 'rqbit'), { recursive: true });
const file = join(root, 'resources', 'rqbit', 'THIRD-PARTY-NOTICES.txt');
writeFileSync(file, out.join('\n'));
console.log(`Wrote ${file}: ${pkgs.length} crates, ${texts.size} distinct license texts`);

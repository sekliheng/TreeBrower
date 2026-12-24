// Builds dist/: main process, preloads, renderer bundles, HTML and CSS. Minified by default.
// Usage: node scripts/build.mjs [--dev]
import { build, transform } from 'esbuild';
import { mkdir, readFile, rm, writeFile, copyFile, cp } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dev = process.argv.includes('--dev');
const out = join(root, 'dist');
const src = join(root, 'src');

const PAGES = ['newtab', 'history', 'bookmarks', 'downloads', 'settings', 'error'];
const TITLES = { newtab: 'New Tab', history: 'History', bookmarks: 'Bookmarks', downloads: 'Downloads', settings: 'Settings', error: 'Error' };
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:";

const common = {
  bundle: true,
  metafile: true,
  minify: !dev,
  sourcemap: dev ? 'inline' : false,
  legalComments: 'none',
  logLevel: 'warning',
  target: 'chrome140',
  define: { __DEV__: JSON.stringify(dev) },
};

async function css(from, to) {
  const code = await readFile(from, 'utf8');
  const r = await transform(code, { loader: 'css', minify: !dev, target: 'chrome140' });
  await writeFile(to, r.code);
}

function pageHtml(name) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="color-scheme" content="light dark">
<title>${TITLES[name]}</title>
<link rel="stylesheet" href="/shared/theme.css">
<link rel="stylesheet" href="/pages/page.css">
<script defer src="/pages/${name}.js"></script>
</head>
<body><main id="root" class="page"></main></body>
</html>
`;
}

// Third-party code bundled into dist/, found from esbuild's metafiles, with each package's
// license text; plus the filter lists inside the bundled ad blocker engines.
const FILTER_NOTICE = `Filter lists (compiled into dist/filters/*.bin; see resources/filters/filters.json)

EasyList and EasyPrivacy - https://easylist.to/
  Dual licensed under the GNU General Public License version 3 (or later) and the
  Creative Commons Attribution-ShareAlike 3.0 Unported license.
  https://easylist.to/pages/licence.html

uBlock Origin filters, privacy filters and resources - https://github.com/uBlockOrigin/uAssets
  GNU General Public License version 3. https://github.com/uBlockOrigin/uAssets/blob/master/LICENSE

The lists are downloaded from Ghostery's mirror:
https://github.com/ghostery/adblocker/tree/master/packages/adblocker/assets
`;

async function notices(results) {
  const pkgs = new Map();
  for (const r of results) {
    for (const input of Object.keys(r?.metafile?.inputs ?? {})) {
      const m = input.match(/node_modules\/((?:@[^/]+\/)?[^/]+)\//);
      if (m) pkgs.set(m[1], join(root, 'node_modules', m[1]));
    }
  }
  const { readdir } = await import('node:fs/promises');
  // Packages sharing one license text (most are MPL-2.0) get that text once.
  const groups = new Map();
  for (const [name, dir] of [...pkgs].sort()) {
    const pj = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
    const lic = (await readdir(dir)).find((f) => /^licen[cs]e/i.test(f));
    const text = lic ? (await readFile(join(dir, lic), 'utf8')).trim() : `${pj.license} (no license file in the package)`;
    const repo = (typeof pj.repository === 'string' ? pj.repository : pj.repository?.url ?? '').replace(/^git\+/, '');
    const g = groups.get(text) ?? [];
    g.push(`  ${name} ${pj.version} (${pj.license}) - source: https://www.npmjs.com/package/${name}/v/${pj.version}${repo ? ` , ${repo}` : ''}`);
    groups.set(text, g);
  }
  const parts = ['TreeBrower third-party notices', '', 'Third-party code bundled into TreeBrower, with where to get its source code and its license.', ''];
  for (const [text, names] of groups) parts.push('='.repeat(78), ...names, '', text, '');
  parts.push('='.repeat(78), FILTER_NOTICE);
  parts.push('='.repeat(78), 'Torrent helper (rqbit, Apache-2.0) and the Rust crates compiled into it: see rqbit/THIRD-PARTY-NOTICES.txt', 'next to the app (Contents/Resources/rqbit on macOS, resources\\rqbit on Windows).', '');
  await writeFile(join(out, 'THIRD-PARTY-NOTICES.txt'), parts.join('\n'));
  return [...pkgs.keys()];
}

async function main() {
  const t0 = performance.now();
  await rm(out, { recursive: true, force: true });
  for (const d of ['main', 'preload', 'filters', 'renderer/ui', 'renderer/overlay', 'renderer/pages', 'renderer/shared']) {
    await mkdir(join(out, d), { recursive: true });
  }

  const results = await Promise.all([
    build({
      ...common,
      // app-update is loaded by main only when an update check runs (src/main/update/controller.ts).
      entryPoints: {
        main: join(src, 'main/main.ts'),
        'filter-worker': join(src, 'main/adblock/update-worker.ts'),
        'app-update': join(src, 'main/update/runtime.ts'),
        // Loaded on demand by the download manager (src/main/downloads.ts).
        'download-engine': join(src, 'main/dl/engine.ts'),
        'download-worker': join(src, 'main/dl/worker.ts'),
        // Joins video tracks (Mediabunny); started only while a video download is joined.
        'video-worker': join(src, 'main/dl/remux-worker.ts'),
        // Torrent list, queue and helper control; loaded on first use (src/main/torrent/service.ts).
        'torrent-engine': join(src, 'main/torrent/manager.ts'),
      },
      outdir: join(out, 'main'),
      platform: 'node',
      format: 'cjs',
      target: 'node24',
      external: ['electron'],
    }),
    build({
      ...common,
      entryPoints: { ui: join(src, 'preload/ui.ts'), page: join(src, 'preload/page.ts') },
      outdir: join(out, 'preload'),
      platform: 'node',
      format: 'cjs',
      external: ['electron'],
    }),
    // Sandboxed preloads can only require 'electron', so the ad blocker's is fully bundled.
    build({
      ...common,
      entryPoints: { adblock: join(src, 'preload/adblock.ts'), video: join(src, 'preload/video.ts') },
      outdir: join(out, 'preload'),
      platform: 'browser',
      format: 'cjs',
      external: ['electron'],
    }),
    // Prebuilt ad blocker engines (scripts/build-filters.ts), so blocking works offline.
    cp(join(root, 'resources/filters'), join(out, 'filters'), { recursive: true }),
    build({
      ...common,
      entryPoints: {
        'ui/ui': join(src, 'renderer/ui/ui.ts'),
        'overlay/overlay': join(src, 'renderer/overlay/overlay.ts'),
        ...Object.fromEntries(PAGES.map((p) => [`pages/${p}`, join(src, `renderer/pages/${p}.ts`)])),
      },
      outdir: join(out, 'renderer'),
      platform: 'browser',
      format: 'iife',
    }),
    css(join(src, 'renderer/shared/theme.css'), join(out, 'renderer/shared/theme.css')),
    css(join(src, 'renderer/ui/ui.css'), join(out, 'renderer/ui/ui.css')),
    css(join(src, 'renderer/overlay/overlay.css'), join(out, 'renderer/overlay/overlay.css')),
    css(join(src, 'renderer/pages/page.css'), join(out, 'renderer/pages/page.css')),
    copyFile(join(src, 'renderer/ui/index.html'), join(out, 'renderer/ui/index.html')),
    copyFile(join(src, 'renderer/overlay/overlay.html'), join(out, 'renderer/overlay/overlay.html')),
    copyFile(join(root, 'build/logo-mark.svg'), join(out, 'renderer/shared/logo-mark.svg')),
    ...PAGES.map((p) => writeFile(join(out, `renderer/pages/${p}.html`), pageHtml(p))),
  ]);
  const bundled = await notices(results);
  console.log(`Bundled third-party packages: ${bundled.join(', ')}`);
  console.log(`Built ${dev ? 'development' : 'release'} bundle in ${Math.round(performance.now() - t0)} ms`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

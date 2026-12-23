// Builds dist/: main process, preloads, renderer bundles, HTML and CSS. Minified by default.
// Usage: node scripts/build.mjs [--dev]
import { build, transform } from 'esbuild';
import { mkdir, readFile, rm, writeFile, copyFile } from 'node:fs/promises';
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

async function main() {
  const t0 = performance.now();
  await rm(out, { recursive: true, force: true });
  for (const d of ['main', 'preload', 'renderer/ui', 'renderer/overlay', 'renderer/pages', 'renderer/shared']) {
    await mkdir(join(out, d), { recursive: true });
  }

  await Promise.all([
    build({
      ...common,
      entryPoints: [join(src, 'main/main.ts')],
      outfile: join(out, 'main/main.js'),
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
  console.log(`Built ${dev ? 'development' : 'release'} bundle in ${Math.round(performance.now() - t0)} ms`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

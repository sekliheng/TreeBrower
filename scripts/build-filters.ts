// Builds the ad blocker engines bundled with the app (resources/filters/), so blocking
// works offline on first launch. Run when you want fresher bundled lists:
//   npm run filters
// Downloads the lists over HTTPS, compiles one engine per mode, checks each one the same
// way the app checks updates, and records the list versions in filters.json.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  BLOCK_MODES, DEFAULT_MIN_NETWORK_FILTERS, buildEngine, listPaths, listUrls, loadAndCheck, resourcesUrl,
} from '../src/main/adblock/lists.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'resources/filters');
mkdirSync(outDir, { recursive: true });

async function get(url: string): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch(url, { headers: { accept: 'text/plain' } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.text();
    } catch (e) {
      if (attempt >= 3) throw new Error(`${url}: ${String(e)}`);
      await new Promise((res) => setTimeout(res, 1000 * attempt));
    }
  }
}

const version = (createRequire(import.meta.url)('@ghostery/adblocker/package.json') as { version: string }).version;
const resources = await get(resourcesUrl());
const meta: Record<string, unknown> = { builtAt: new Date().toISOString(), library: `@ghostery/adblocker ${version}`, modes: {} };

for (const mode of BLOCK_MODES) {
  const texts = await Promise.all(listUrls(mode).map(get));
  const t0 = performance.now();
  const bytes = buildEngine(texts, resources);
  const buildMs = Math.round(performance.now() - t0);
  const { check } = loadAndCheck(bytes, DEFAULT_MIN_NETWORK_FILTERS);
  writeFileSync(join(outDir, `${mode}.bin`), bytes);
  (meta.modes as Record<string, unknown>)[mode] = {
    file: `${mode}.bin`,
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    ...check,
    lists: listPaths(mode).map((p, i) => ({ path: p, sha256: createHash('sha256').update(texts[i]!).digest('hex').slice(0, 16) })),
  };
  console.log(`${mode}: ${(bytes.length / 2 ** 20).toFixed(1)} MB, ${check!.networkFilters} network and ${check!.cosmeticFilters} cosmetic filters, compiled in ${buildMs} ms`);
}

writeFileSync(join(outDir, 'filters.json'), `${JSON.stringify(meta, null, 2)}\n`);
console.log(`Wrote ${outDir}`);

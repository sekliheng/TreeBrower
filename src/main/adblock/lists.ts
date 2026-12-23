// Filter lists and engine building, shared by the bundled-engine build script
// (scripts/build-filters.ts) and the background updater (update-worker.ts).
//
// The lists are Ghostery's mirror of EasyList, EasyPrivacy and uBlock Origin's lists, the
// same set @ghostery/adblocker uses for its prebuilt engines, kept in step with what this
// library version can parse. Peter Lowe's list is deliberately left out.
import { FiltersEngine, Request } from '@ghostery/adblocker';

export type BlockMode = 'ads' | 'ads-trackers';
export const BLOCK_MODES: readonly BlockMode[] = ['ads', 'ads-trackers'];

const MIRROR = 'https://raw.githubusercontent.com/ghostery/adblocker/master/packages/adblocker/assets';

const ADS = [
  'easylist/easylist.txt',
  'ublock-origin/badware.txt',
  'ublock-origin/filters-2020.txt',
  'ublock-origin/filters-2021.txt',
  'ublock-origin/filters-2022.txt',
  'ublock-origin/filters-2023.txt',
  'ublock-origin/filters-2024.txt',
  'ublock-origin/filters.txt',
  'ublock-origin/quick-fixes.txt',
  'ublock-origin/resource-abuse.txt',
  'ublock-origin/unbreak.txt',
];
const TRACKERS = ['easylist/easyprivacy.txt', 'ublock-origin/privacy.txt'];

export function listPaths(mode: BlockMode): string[] {
  return mode === 'ads' ? [...ADS] : [...ADS, ...TRACKERS];
}

export function listUrls(mode: BlockMode, base = MIRROR): string[] {
  return listPaths(mode).map((p) => `${base}/${p}`);
}

/** uBlock Origin's scriptlets and redirect resources (for example a no-op ad script). */
export function resourcesUrl(base = MIRROR): string {
  return `${base}/ublock-origin/resources.json`;
}

/** Engine options. HTML filtering needs response rewriting, which Electron cannot do. */
export const ENGINE_CONFIG = {
  loadCosmeticFilters: true,
  loadNetworkFilters: true,
  loadCSPFilters: true,
  enableHtmlFiltering: false,
  enableMutationObserver: true,
  integrityCheck: true,
};

/** Parses list texts into an engine and returns its serialized form. */
export function buildEngine(lists: string[], resources: string | null): Uint8Array {
  const engine = FiltersEngine.parse(lists.join('\n'), ENGINE_CONFIG);
  if (resources) engine.updateResources(resources, String(resources.length));
  return engine.serialize();
}

/** Fewest network filters a real engine has; an update below this is rejected. */
export const DEFAULT_MIN_NETWORK_FILTERS = 20_000;

export interface EngineCheck {
  networkFilters: number;
  cosmeticFilters: number;
}

/** Ad URLs every real list blocks, and a page script none blocks. */
const CANARY_BLOCKED = [
  { url: 'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js', type: 'script' },
  { url: 'https://securepubads.g.doubleclick.net/tag/js/gpt.js', type: 'script' },
] as const;
const CANARY_ALLOWED = { url: 'https://www.example.com/static/app.js', type: 'script' } as const;
const CANARY_SOURCE = 'https://www.example.com/article.html';

/**
 * Loads a serialized engine and checks it works: the library checks its format version
 * and checksum, then the engine must block known ad scripts and let an ordinary script
 * through, and (when minNetworkFilters is given) hold enough filters. Throws on failure.
 */
export function loadAndCheck(bytes: Uint8Array, minNetworkFilters = 0): { engine: FiltersEngine; check: EngineCheck | null } {
  const engine = FiltersEngine.deserialize(bytes);
  let check: EngineCheck | null = null;
  // Counting decodes every filter, so it is only done for new engines, in the update worker.
  if (minNetworkFilters > 0) {
    const f = engine.getFilters();
    check = { networkFilters: f.networkFilters.length, cosmeticFilters: f.cosmeticFilters.length };
    if (check.networkFilters < minNetworkFilters) {
      throw new Error(`engine has ${check.networkFilters} network filters, expected at least ${minNetworkFilters}`);
    }
  }
  for (const c of CANARY_BLOCKED) {
    const r = Request.fromRawDetails({ url: c.url, type: c.type, sourceUrl: CANARY_SOURCE });
    if (!engine.match(r).match) throw new Error(`engine does not block ${c.url}`);
  }
  const ok = Request.fromRawDetails({ url: CANARY_ALLOWED.url, type: CANARY_ALLOWED.type, sourceUrl: CANARY_SOURCE });
  if (engine.match(ok).match) throw new Error('engine blocks an ordinary first-party script');
  return { engine, check };
}

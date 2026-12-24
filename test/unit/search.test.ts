import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SEARCH_ENGINE, SEARCH_ENGINES, parseInput, searchUrl } from '../../src/shared/url.ts';
import { SettingsManager } from '../../src/main/settings.ts';
import type { SettingsStore } from '../../src/main/db/stores.ts';
import type { Settings } from '../../src/shared/types.ts';

const DEFAULTS: Settings = {
  searchEngine: DEFAULT_SEARCH_ENGINE, homepage: 'treebrower://newtab/', theme: 'system', downloadDir: '/tmp', sleepMinutes: 10,
  showBookmarksBar: false, adblockEnabled: true, adblockMode: 'ads-trackers', autoCheckUpdates: true, showTabMemory: true,
  downloadsMaxActive: 3, downloadSpeedLimit: 0, downloadScheduleEnabled: false, downloadScheduleStart: '02:00', downloadScheduleStop: '07:00', lastDownloadsTab: 'manager', showVideoButton: true, torrentMaxActive: 3, torrentDownloadLimit: 0, torrentUploadLimit: 1024, torrentSeedMode: 'ratio', torrentSeedRatio: 100, torrentUpnp: true, torrentNoticeSeen: false,
};

/** An in-memory stand-in for the SQLite settings table. */
function store(rows: Record<string, unknown>): SettingsStore & { rows: Record<string, unknown> } {
  return { rows, getAll: () => ({ ...rows }), set: (k: string, v: unknown) => { rows[k] = v; } } as unknown as SettingsStore & { rows: Record<string, unknown> };
}

test('Google is the default search engine, with the query URL-encoded', () => {
  assert.equal(DEFAULT_SEARCH_ENGINE, 'google');
  assert.equal(SEARCH_ENGINES[0]!.id, 'google');
  assert.equal(searchUrl('red tree', 'google'), 'https://www.google.com/search?q=red%20tree');
  assert.equal(searchUrl('a&b=c#d?e/f+g', 'google'), 'https://www.google.com/search?q=a%26b%3Dc%23d%3Fe%2Ff%2Bg');
  assert.equal(searchUrl('café 東京 😀', 'google'), `https://www.google.com/search?q=${encodeURIComponent('café 東京 😀')}`);
  assert.equal(searchUrl('100% sure', 'google'), 'https://www.google.com/search?q=100%25%20sure');
  const r = parseInput('what is 2+2', DEFAULT_SEARCH_ENGINE);
  assert.equal(r?.kind === 'search' && r.url, 'https://www.google.com/search?q=what%20is%202%2B2');
  // The other engines stay available.
  assert.deepEqual(SEARCH_ENGINES.map((e) => e.id).sort(), ['bing', 'brave', 'duckduckgo', 'ecosia', 'google', 'startpage']);
});

test('new installs and people on the old default get Google; a chosen engine is kept', () => {
  // New install: nothing saved.
  assert.equal(new SettingsManager(store({}), DEFAULTS).get('searchEngine'), 'google');
  // Earlier versions saved only choices that differed from the default (DuckDuckGo), so
  // someone who never chose has no saved engine and moves to Google.
  assert.equal(new SettingsManager(store({ theme: 'dark' }), DEFAULTS).get('searchEngine'), 'google');
  // Someone who chose an engine keeps it, DuckDuckGo included.
  for (const id of ['bing', 'brave', 'duckduckgo', 'startpage', 'ecosia']) {
    assert.equal(new SettingsManager(store({ searchEngine: id }), DEFAULTS).get('searchEngine'), id);
  }
  // A damaged saved value falls back to Google.
  assert.equal(new SettingsManager(store({ searchEngine: 'not-an-engine' }), DEFAULTS).get('searchEngine'), 'google');
  // Choosing an engine saves it; choosing the default again saves nothing new.
  const s = store({});
  const m = new SettingsManager(s, DEFAULTS);
  m.set('searchEngine', 'google');
  assert.equal(s.rows.searchEngine, undefined);
  m.set('searchEngine', 'bing');
  assert.equal(s.rows.searchEngine, 'bing');
});

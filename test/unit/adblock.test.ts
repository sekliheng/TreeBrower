import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Request } from '@ghostery/adblocker';
import { siteOfHost, siteOfInput, siteOfUrl } from '../../src/shared/site.ts';
import { buildEngine, listPaths, loadAndCheck } from '../../src/main/adblock/lists.ts';
import { cosmeticMessage } from '../../src/main/adblock/messages.ts';

const FILTERS = join(import.meta.dirname, '..', '..', 'resources', 'filters');
const bundled = (mode: string) => new Uint8Array(readFileSync(join(FILTERS, `${mode}.bin`)));

test('site: the registrable domain from the public suffix list', () => {
  assert.equal(siteOfUrl('https://news.example.co.uk/a?b'), 'example.co.uk');
  assert.equal(siteOfUrl('https://www.example.com/'), 'example.com');
  assert.equal(siteOfUrl('https://a.b.c.example.com.au/'), 'example.com.au');
  // Private suffixes: each github.io site is its own site.
  assert.equal(siteOfUrl('https://alice.github.io/x'), 'alice.github.io');
  assert.equal(siteOfUrl('http://localhost:8080/'), 'localhost');
  assert.equal(siteOfUrl('http://127.0.0.1:3000/'), '127.0.0.1');
  assert.equal(siteOfUrl('https://[::1]/'), '::1');
});

test('site: non-web URLs and bare suffixes have no site', () => {
  assert.equal(siteOfUrl('file:///etc/hosts'), null);
  assert.equal(siteOfUrl('treebrower://settings/'), null);
  assert.equal(siteOfUrl('about:blank'), null);
  assert.equal(siteOfUrl('not a url'), null);
  assert.equal(siteOfHost('co.uk'), null);
  assert.equal(siteOfHost(''), null);
});

test('site: typed input (Settings > Allowed sites)', () => {
  assert.equal(siteOfInput('example.co.uk'), 'example.co.uk');
  assert.equal(siteOfInput('  WWW.Example.com/path?q '), 'example.com');
  assert.equal(siteOfInput('https://shop.example.de:8443/cart'), 'example.de');
  assert.equal(siteOfInput('foo bar'), null);
  assert.equal(siteOfInput('user@example.com'), null);
  assert.equal(siteOfInput('javascript:alert(1)'), null);
  assert.equal(siteOfInput(''), null);
});

test('lists: "ads and trackers" adds the tracker lists to "ads only"', () => {
  const ads = listPaths('ads');
  const all = listPaths('ads-trackers');
  assert.ok(ads.every((p) => all.includes(p)));
  assert.ok(all.includes('easylist/easyprivacy.txt') && !ads.includes('easylist/easyprivacy.txt'));
  assert.ok(!all.some((p) => p.includes('peter-lowe')), "Peter Lowe's list is not used");
});

test('engine: bundled engines load and pass the checks', () => {
  for (const mode of ['ads', 'ads-trackers']) {
    const { engine, check } = loadAndCheck(bundled(mode), 20_000);
    assert.ok(check && check.networkFilters > 20_000, `${mode}: ${check?.networkFilters} filters`);
    const ad = Request.fromRawDetails({ url: 'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js', type: 'script', sourceUrl: 'https://news.example.com/' });
    assert.equal(engine.match(ad).match, true);
  }
});

test('engine: trackers are blocked only in "ads and trackers" mode', () => {
  const ga = Request.fromRawDetails({ url: 'https://www.google-analytics.com/collect?v=1', type: 'image', sourceUrl: 'https://news.example.com/' });
  assert.equal(loadAndCheck(bundled('ads')).engine.match(ga).match, false);
  assert.equal(loadAndCheck(bundled('ads-trackers')).engine.match(ga).match, true);
});

test('engine: damaged or wrong-version data is rejected', () => {
  const good = bundled('ads');
  const flipped = good.slice();
  flipped[Math.floor(flipped.length / 2)]! ^= 0xff;
  assert.throws(() => loadAndCheck(flipped), /checksum/);
  const otherVersion = good.slice();
  otherVersion[0] = (otherVersion[0]! + 1) & 0xff;
  assert.throws(() => loadAndCheck(otherVersion), /version/);
  assert.throws(() => loadAndCheck(new Uint8Array(16)));
  assert.throws(() => loadAndCheck(new Uint8Array(0)));
});

test('engine: an update without real ad filters fails the checks', () => {
  assert.throws(() => loadAndCheck(buildEngine(['! empty list'], null), 1), /network filters/);
  // Enough filters, but it does not block the known ad scripts.
  assert.throws(() => loadAndCheck(buildEngine(['||ads.example.org^', '||more.example.org^'], null), 1), /does not block/);
  // Blocks everything, including ordinary first-party scripts.
  assert.throws(() => loadAndCheck(buildEngine(['*$script', '||doubleclick.net^'], null), 1));
  const ok = buildEngine(['||googlesyndication.com^', '||doubleclick.net^'], null);
  assert.equal(loadAndCheck(ok, 2).check?.networkFilters, 2);
});

test('cosmetic messages from pages are checked and capped', () => {
  assert.equal(cosmeticMessage(undefined), undefined);
  assert.deepEqual(cosmeticMessage({ type: 'features', classes: ['a'], ids: ['b'], hrefs: [] }), { classes: ['a'], ids: ['b'], hrefs: [] });
  assert.throws(() => cosmeticMessage({ type: 'features', classes: [1] }));
  assert.throws(() => cosmeticMessage({ type: 'other' }));
  assert.throws(() => cosmeticMessage({ type: 'features', extra: true }));
  assert.throws(() => cosmeticMessage('features'));
  assert.throws(() => cosmeticMessage([]));
  const many = cosmeticMessage({ type: 'features', classes: Array.from({ length: 50_000 }, (_, i) => `c${i}`) });
  assert.equal(many?.classes.length, 20_000);
  const long = cosmeticMessage({ type: 'features', ids: ['x'.repeat(5000), 'ok'] });
  assert.deepEqual(long?.ids, ['ok']);
});

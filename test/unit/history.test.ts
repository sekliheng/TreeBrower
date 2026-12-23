import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../../src/main/db/database.ts';
import { createStores, isHistoryUrl, type Stores } from '../../src/main/db/stores.ts';

let dir: string;
let db: Database;
let s: Stores;
const H = 3_600_000;
const now = Date.UTC(2026, 11, 23, 12);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tb-hist-'));
  db = new Database(join(dir, 'tb.sqlite'), 10_000);
  s = createStores(db);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('visits are batched, then visible to reads', () => {
  s.history.addVisit('https://a.com/', 'A', now - H);
  s.history.addVisit('https://b.com/', 'B', now);
  assert.equal(db.pendingWrites, 4);
  const rows = s.history.query({});
  assert.equal(db.pendingWrites, 0);
  assert.deepEqual(rows.map((r) => r.url), ['https://b.com/', 'https://a.com/']);
});

test('only web pages are recorded', () => {
  s.history.addVisit('treebrower://newtab/', 'New tab', now);
  s.history.addVisit('file:///etc/passwd', 'x', now);
  s.history.addVisit('data:text/html,hi', 'x', now);
  assert.equal(s.history.count(), 0);
  assert.equal(isHistoryUrl('http://x.com'), true);
});

test('search by title or url, with LIKE wildcards escaped', () => {
  s.history.addVisit('https://news.example.com/', 'Daily News', now - 2 * H);
  s.history.addVisit('https://shop.com/100%_off', 'Sale', now - H);
  s.history.addVisit('https://other.org/', 'Other', now);
  assert.deepEqual(s.history.query({ text: 'news' }).map((r) => r.title), ['Daily News']);
  assert.deepEqual(s.history.query({ text: '%_' }).map((r) => r.title), ['Sale']);
  assert.equal(s.history.query({ text: '_' }).length, 1);
});

test('paging by time', () => {
  for (let i = 0; i < 30; i++) s.history.addVisit(`https://site${i}.com/`, `S${i}`, now - i * 1000);
  const first = s.history.query({ limit: 10 });
  const second = s.history.query({ limit: 10, before: first.at(-1)!.visitTime });
  assert.equal(first.length, 10);
  assert.equal(second[0]!.title, 'S10');
});

test('delete one visit; the url goes when its last visit goes', () => {
  s.history.addVisit('https://a.com/', 'A', now - H);
  s.history.addVisit('https://a.com/', 'A', now);
  const rows = s.history.query({});
  assert.equal(rows.length, 2);
  assert.equal(s.history.deleteVisit(rows[0]!.id), true);
  assert.equal(s.history.suggest('a.com').length, 1);
  assert.equal(s.history.deleteVisit(rows[1]!.id), true);
  assert.equal(s.history.suggest('a.com').length, 0);
  assert.equal(s.history.deleteVisit(9999), false);
});

test('clear by time range', () => {
  s.history.addVisit('https://old.com/', 'Old', now - 3 * 24 * H);
  s.history.addVisit('https://mid.com/', 'Mid', now - 5 * H);
  s.history.addVisit('https://new.com/', 'New', now - 10 * 60_000);
  s.history.addVisit('https://mid.com/', 'Mid', now - 20 * 60_000);
  s.history.clearRange('hour', now);
  assert.deepEqual(s.history.query({}).map((r) => r.url), ['https://mid.com/', 'https://old.com/']);
  assert.equal(s.history.suggest('new.com').length, 0);
  s.history.clearRange('day', now);
  assert.deepEqual(s.history.query({}).map((r) => r.url), ['https://old.com/']);
  s.history.clearRange('all', now);
  assert.equal(s.history.count(), 0);
});

test('suggestions rank host prefix, then frequency', () => {
  s.history.addVisit('https://www.example.com/', 'Example', now);
  s.history.addVisit('https://blog.com/about-example', 'Blog', now);
  s.history.addVisit('https://blog.com/about-example', 'Blog', now);
  assert.deepEqual(s.history.suggest('exa').map((r) => r.url), ['https://www.example.com/', 'https://blog.com/about-example']);
  assert.deepEqual(s.history.suggest('blog').map((r) => r.url), ['https://blog.com/about-example']);
  assert.deepEqual(s.history.suggest('  '), []);
});

test('bookmarks add, edit, remove and favicons', () => {
  const b = s.bookmarks.add('https://a.com/', 'A');
  assert.equal(s.bookmarks.add('https://a.com/', 'dup').id, b.id);
  s.bookmarks.add('https://b.com/', 'B');
  assert.equal(s.bookmarks.update(b.id, { title: 'Alpha' }), true);
  assert.equal(s.bookmarks.findByUrl('https://a.com/')!.title, 'Alpha');
  s.bookmarks.move(b.id, 1);
  assert.deepEqual(s.bookmarks.list().map((x) => x.title), ['B', 'Alpha']);
  s.favicons.set('https://a.com/page', 'data:image/png;base64,AA==');
  s.bookmarks.invalidate();
  assert.equal(s.bookmarks.findByUrl('https://a.com/')!.favicon, 'data:image/png;base64,AA==');
  assert.equal(s.bookmarks.remove(b.id), true);
  assert.equal(s.bookmarks.list().length, 1);
});

test('site settings and app settings persist', () => {
  s.site.set('https://a.com', 'perm:camera', 'allow');
  s.site.set('https://a.com', 'zoom', '1.5');
  assert.deepEqual(s.site.permissions(), [{ origin: 'https://a.com', permission: 'camera', allowed: true }]);
  s.site.deleteKeyPrefix('perm:');
  assert.deepEqual(s.site.permissions(), []);
  assert.equal(s.site.get('https://a.com', 'zoom'), '1.5');
  s.settings.set('theme', 'dark');
  assert.deepEqual(s.settings.getAll(), { theme: 'dark' });
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  bytesDone, categoryOf, checkPartResponse, ifRangeOf, isProgram, isStrongEtag, parseContentRange, partsValid, planParts,
  referrerFor, remaining, sameSite, splitLargest, validatorFrom, MIN_SPLIT_BYTES, type Part,
} from '../../src/main/dl/ranges.ts';
import { SpeedMeter, TokenBucket } from '../../src/main/dl/throttle.ts';
import { msToNextBoundary, scheduleOpen } from '../../src/main/dl/schedule.ts';
import { quarantineValue, zoneIdentifier } from '../../src/main/dl/quarantine.ts';
import { Database } from '../../src/main/db/database.ts';
import { createStores } from '../../src/main/db/stores.ts';

const MB = 1024 * 1024;
const V = validatorFrom('"abc"', 'Wed, 01 Jan 2025 00:00:00 GMT');

test('Content-Range is parsed strictly', () => {
  assert.deepEqual(parseContentRange('bytes 100-199/1000'), { start: 100, end: 199, total: 1000 });
  assert.equal(parseContentRange('bytes 100-199/*'), null, 'unknown size');
  assert.equal(parseContentRange('bytes 200-100/1000'), null);
  assert.equal(parseContentRange('bytes 0-1000/1000'), null, 'end past the file');
  assert.equal(parseContentRange('items 0-1/2'), null);
  assert.equal(parseContentRange(''), null);
});

test('only strong ETags count; If-Range prefers the ETag', () => {
  assert.equal(isStrongEtag('"abc"'), true);
  assert.equal(isStrongEtag('W/"abc"'), false);
  assert.equal(isStrongEtag('abc'), false);
  assert.equal(validatorFrom('W/"x"', '').etag, '');
  assert.equal(ifRangeOf(V), '"abc"');
  assert.equal(ifRangeOf(validatorFrom('', 'Wed, 01 Jan 2025 00:00:00 GMT')), 'Wed, 01 Jan 2025 00:00:00 GMT');
  assert.equal(validatorFrom('', 'not a date').lastModified, '');
});

test('a part response is accepted only for exactly the asked range of the same file version', () => {
  const want = { start: 100, end: 199, total: 1000, validator: V };
  const h = (o: Record<string, string>) => ({ etag: '"abc"', 'content-range': 'bytes 100-199/1000', 'content-length': '100', ...o });
  assert.equal(checkPartResponse(206, h({}), want), 'ok');
  assert.equal(checkPartResponse(206, h({ 'content-range': 'bytes 101-199/1000' }), want), 'bad-range');
  assert.equal(checkPartResponse(206, h({ 'content-range': 'bytes 100-199/1001' }), want), 'bad-range', 'other size');
  assert.equal(checkPartResponse(206, h({ 'content-length': '50' }), want), 'bad-range');
  assert.equal(checkPartResponse(206, h({ etag: '"other"' }), want), 'changed');
  assert.equal(checkPartResponse(200, { etag: '"other"' }, want), 'changed', 'If-Range did not match');
  assert.equal(checkPartResponse(200, { etag: '"abc"' }, want), 'no-ranges');
  assert.equal(checkPartResponse(429, {}, want), 'busy');
  assert.equal(checkPartResponse(503, {}, want), 'busy');
  for (const s of [401, 403, 404, 410]) assert.equal(checkPartResponse(s, {}, want), 'expired');
  assert.equal(checkPartResponse(500, {}, want), 'error');
  // Header names in any case.
  assert.equal(checkPartResponse(206, { ETag: '"abc"', 'Content-Range': 'bytes 100-199/1000' }, want), 'ok');
});

test('parts cover the file exactly; the largest part is split in two', () => {
  const total = 40 * MB;
  const parts = planParts(0, total, 4);
  assert.equal(parts.length, 4);
  assert.ok(partsValid(parts, total));
  assert.equal(bytesDone(parts, total), 0);
  parts[0]!.pos = parts[0]!.end + 1; // finished
  parts[1]!.pos += MB;
  const before = remaining(parts[2]!);
  const extra = splitLargest(parts)!;
  assert.ok(extra);
  parts.push(extra);
  assert.ok(partsValid(parts, total), 'still covers the file once');
  assert.ok(remaining(extra) <= before / 2 + 1);
  assert.equal(bytesDone(parts, total), 10 * MB + MB);
  // Too little left to split.
  assert.equal(splitLargest([{ start: 0, end: MIN_SPLIT_BYTES, pos: 0 }]), null);
  // Small files: fewer parts.
  assert.equal(planParts(0, 3 * MB, 4).length, 1);
  // Gaps, overlaps and positions outside the part are rejected.
  const bad = (p: Part[]) => partsValid(p, 100);
  assert.equal(bad([{ start: 0, end: 49, pos: 0 }, { start: 51, end: 99, pos: 51 }]), false);
  assert.equal(bad([{ start: 0, end: 60, pos: 0 }, { start: 50, end: 99, pos: 50 }]), false);
  assert.equal(bad([{ start: 0, end: 99, pos: 101 }]), false);
  assert.equal(bad([{ start: 0, end: 99, pos: 100 }]), true);
});

test('cookies go only to the same site; the Referer follows the default policy', () => {
  assert.equal(sameSite('https://a.example.com/x', 'https://cdn.example.com/y'), true);
  assert.equal(sameSite('https://example.co.uk/x', 'https://dl.example.co.uk/y'), true);
  assert.equal(sameSite('https://example.com/x', 'https://example.net/y'), false);
  assert.equal(sameSite('https://example.com/x', 'http://example.com/y'), false, 'scheme counts');
  assert.equal(referrerFor('https://example.com/page#top', 'https://example.com/file'), 'https://example.com/page');
  assert.equal(referrerFor('https://example.com/page?q=1', 'https://cdn.example.net/file'), 'https://example.com/');
  assert.equal(referrerFor('https://example.com/page', 'http://example.com/file'), '', 'never to plain http');
});

test('categories and programs', () => {
  assert.equal(categoryOf('movie.MKV'), 'video');
  assert.equal(categoryOf('song.flac'), 'music');
  assert.equal(categoryOf('report.pdf'), 'documents');
  assert.equal(categoryOf('setup.exe'), 'programs');
  assert.equal(categoryOf('backup.tar.gz'), 'compressed');
  assert.equal(categoryOf('noext', 'video/mp4'), 'video');
  assert.equal(categoryOf('data.bin'), 'other');
  assert.equal(isProgram('Installer.dmg'), true);
  assert.equal(isProgram('run.command'), true);
  assert.equal(isProgram('photo.jpg'), false);
});

test('token bucket: a limit holds on average, unlimited never waits', () => {
  let now = 0;
  const b = new TokenBucket(1000, () => now);
  assert.equal(new TokenBucket(0).take(1e9), 0);
  let waited = 0;
  for (let i = 0; i < 100; i++) {
    const w = b.take(100);
    waited += w;
    now += w + 1;
  }
  // 10 000 bytes at 1000 B/s: about 10 s, less the starting quarter-second burst.
  assert.ok(waited > 9000 && waited < 10500, `waited ${waited} ms`);
  b.setRate(0);
  assert.equal(b.take(1e6), 0);
});

test('speed meter averages over its window', () => {
  let now = 0;
  const m = new SpeedMeter(2000, () => now);
  for (let i = 0; i < 20; i++) {
    m.add(100_000);
    now += 100;
  }
  assert.ok(Math.abs(m.bytesPerSecond - 1_000_000) < 100_000, String(m.bytesPerSecond));
});

test('schedule: inside, outside, across midnight, and the next change', () => {
  const at = (h: number, m = 0) => new Date(2026, 0, 1, h, m);
  assert.equal(scheduleOpen(at(3), '02:00', '07:00'), true);
  assert.equal(scheduleOpen(at(7), '02:00', '07:00'), false);
  assert.equal(scheduleOpen(at(23), '22:00', '06:00'), true);
  assert.equal(scheduleOpen(at(5), '22:00', '06:00'), true);
  assert.equal(scheduleOpen(at(12), '22:00', '06:00'), false);
  assert.equal(scheduleOpen(at(12), '09:00', '09:00'), true, 'same start and stop: always');
  assert.equal(msToNextBoundary(at(1, 30), '02:00', '07:00'), 30 * 60e3);
  assert.equal(msToNextBoundary(at(8), '02:00', '07:00'), 18 * 3600e3);
});

test('internet mark: Windows zone file and macOS quarantine value', () => {
  const z = zoneIdentifier('https://user:pw@example.com/f.exe#x', 'https://example.com/page', false);
  assert.match(z, /^\[ZoneTransfer\]\r\nZoneId=3\r\n/);
  assert.match(z, /HostUrl=https:\/\/example\.com\/f\.exe\r\n/, 'no password or fragment');
  assert.match(z, /ReferrerUrl=https:\/\/example\.com\/page/);
  const p = zoneIdentifier('https://example.com/f.exe', 'https://example.com/page', true);
  assert.equal(p, '[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=about:internet\r\n', 'private: no addresses');
  assert.match(quarantineValue(Date.UTC(2026, 0, 1)), /^0083;[0-9a-f]{8};TreeBrower;[0-9A-F-]{36}$/);
});

test('database v2 → v4: existing download history survives the migrations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-mig-'));
  try {
    const file = join(dir, 'db.sqlite');
    // A 1.3 database (schema 2) with downloads in it.
    const old = new Database(file);
    old.db.exec('PRAGMA user_version = 2');
    old.close();
    const raw = new DatabaseSync(file);
    raw.exec('DROP TABLE IF EXISTS download_parts');
    raw.exec('DROP TABLE IF EXISTS torrents');
    // Recreate the 1.3 downloads table exactly.
    raw.exec('DROP TABLE downloads');
    raw.exec(`CREATE TABLE downloads (id INTEGER PRIMARY KEY, url TEXT NOT NULL, filename TEXT NOT NULL, path TEXT NOT NULL, state TEXT NOT NULL,
      received INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0, start_time INTEGER NOT NULL,
      etag TEXT NOT NULL DEFAULT '', last_modified TEXT NOT NULL DEFAULT '', mime TEXT NOT NULL DEFAULT '', url_chain TEXT NOT NULL DEFAULT '',
      problem TEXT NOT NULL DEFAULT '', notice TEXT NOT NULL DEFAULT '')`);
    raw.exec("INSERT INTO downloads (url, filename, path, state, received, total, start_time, problem) VALUES ('https://e.com/a.zip', 'a.zip', '/d/a.zip', 'completed', 10, 10, 1, ''), ('https://e.com/b.pdf', 'b.pdf', '/d/b.pdf', 'interrupted', 5, 10, 2, 'network')");
    raw.close();
    const db = new Database(file);
    const rows = createStores(db).downloads.list();
    assert.equal(rows.length, 2);
    const a = rows.find((r) => r.filename === 'a.zip')!;
    assert.equal(a.state, 'completed');
    assert.equal(a.engine, 'chromium');
    assert.equal(a.kind, 'file');
    assert.equal(a.category, 'compressed');
    const b = rows.find((r) => r.filename === 'b.pdf')!;
    assert.equal(b.problem, 'network');
    assert.equal(b.category, 'documents');
    assert.equal((db.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 4);
    // Version 4 adds the torrent list, empty.
    assert.equal(createStores(db).torrents.count(), 0);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

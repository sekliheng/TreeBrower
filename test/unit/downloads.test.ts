import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { PARTIAL_SUFFIX, diagnose, safeFilename, uniquePath } from '../../src/main/download-files.ts';

test('unsafe file names are cleaned', () => {
  assert.equal(safeFilename('../../etc/passwd'), 'passwd');
  assert.equal(safeFilename('a<b>c:d"e|f?g*h.txt'), 'a_b_c_d_e_f_g_h.txt');
  assert.equal(safeFilename('..\\\\windows\\\\evil.exe'), 'evil.exe');
  assert.equal(safeFilename('CON.txt'), '_CON.txt');
  assert.equal(safeFilename('  .hidden. '), 'hidden');
  assert.equal(safeFilename(''), 'download');
  const long = safeFilename(`${'x'.repeat(300)}.tar.gz`);
  assert.equal(long.length, 200);
  assert.ok(long.endsWith('.gz'));
});

test('duplicate names get a number; kept partial files and running downloads count as taken', () => {
  // Paths are built with the platform's separator, as the app builds them.
  const d = (name: string) => join('/d', name);
  const files = new Set([d('a.zip'), d('a (1).zip'), d(`b.zip${PARTIAL_SUFFIX}`)]);
  const exists = (p: string) => files.has(p);
  assert.equal(uniquePath('/d', 'a.zip', new Set(), exists), d('a (2).zip'));
  assert.equal(uniquePath('/d', 'b.zip', new Set(), exists), d('b (1).zip'));
  assert.equal(uniquePath('/d', 'c.zip', new Set([d('c.zip')]), exists), d('c (1).zip'));
  assert.equal(uniquePath('/d', 'new.zip', new Set(), exists), d('new.zip'));
});

test('a stopped download is explained: missing folder, full disk, else network', () => {
  const io = (dirExists: boolean, free: number | null) => ({ exists: () => dirExists, freeBytes: () => free });
  assert.equal(diagnose('/gone/f.bin', 10, io(false, null)), 'no-folder');
  assert.equal(diagnose('/d/f.bin', 500 * 1024 * 1024, io(true, 100 * 1024 * 1024)), 'no-space');
  // Under 1 MB free is full, even when little is left to download.
  assert.equal(diagnose('/d/f.bin', 10, io(true, 1000)), 'no-space');
  assert.equal(diagnose('/d/f.bin', 10 * 1024 * 1024, io(true, 50 * 1024 * 1024 * 1024)), 'network');
  assert.equal(diagnose('/d/f.bin', 10, io(true, null)), 'network');
});

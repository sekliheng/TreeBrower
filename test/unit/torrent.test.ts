import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  bdecode, checkTorrentFiles, parseMagnet, seedingDone, torrentFileInfo, unsafeTorrentPath, MAX_TORRENT_FILES,
} from '../../src/shared/torrent.ts';

const enc = new TextEncoder();
function benc(v: unknown): Uint8Array {
  const parts: Uint8Array[] = [];
  const walk = (x: unknown): void => {
    if (typeof x === 'number') parts.push(enc.encode(`i${x}e`));
    else if (typeof x === 'string' || x instanceof Uint8Array) {
      const b = typeof x === 'string' ? enc.encode(x) : x;
      parts.push(enc.encode(`${b.length}:`), b);
    } else if (Array.isArray(x)) {
      parts.push(enc.encode('l'));
      x.forEach(walk);
      parts.push(enc.encode('e'));
    } else {
      parts.push(enc.encode('d'));
      for (const k of Object.keys(x as object).sort()) {
        walk(k);
        walk((x as Record<string, unknown>)[k]);
      }
      parts.push(enc.encode('e'));
    }
  };
  walk(v);
  return Buffer.concat(parts);
}

test('parseMagnet: hex and base32 info hashes, trackers and name', () => {
  const hex = 'c9e15763f722f23e98a29decdfae341b98d53056';
  const m = parseMagnet(`magnet:?xt=urn:btih:${hex.toUpperCase()}&dn=Debian%20netinst&tr=udp%3A%2F%2Ftracker.example%3A6969&tr=javascript%3Aalert(1)&tr=https%3A%2F%2Ft.example%2Fa`);
  assert.deepEqual(m, { infoHash: hex, name: 'Debian netinst', trackers: ['udp://tracker.example:6969', 'https://t.example/a'] });
  // The same hash in base32.
  const b32 = 'ZHQVOY7XELZD5GFCTXWN7LRUDOMNKMCW';
  assert.equal(parseMagnet(`magnet:?xt=urn:btih:${b32}`)?.infoHash, hex);
  assert.equal(parseMagnet('magnet:?xt=urn:btih:1234'), null);
  assert.equal(parseMagnet('magnet:?dn=nothing'), null);
  assert.equal(parseMagnet('https://example.com/?xt=urn:btih:' + hex), null);
  assert.equal(parseMagnet('magnet:?xt=urn:btih:' + hex + '&x=' + 'a'.repeat(9000)), null);
});

test('unsafeTorrentPath: only plain names inside the folder, on every system', () => {
  assert.equal(unsafeTorrentPath(['folder', 'file.txt']), null);
  assert.equal(unsafeTorrentPath(['Ünïcødé', '日本語.txt']), null);
  assert.match(unsafeTorrentPath(['..', 'x'])!, /outside/);
  assert.match(unsafeTorrentPath(['a', '.'])!, /outside/);
  assert.match(unsafeTorrentPath(['', 'x'])!, /outside/);
  assert.match(unsafeTorrentPath([])!, /no name/);
  assert.match(unsafeTorrentPath(['/etc/passwd'])!, /separator/);
  assert.match(unsafeTorrentPath(['a\\b'])!, /separator/);
  assert.match(unsafeTorrentPath(['C:'])!, /not allowed/);
  assert.match(unsafeTorrentPath(['a\u0000b'])!, /not allowed/);
  assert.match(unsafeTorrentPath(['what?'])!, /not allowed/);
  assert.match(unsafeTorrentPath(['name.'])!, /dot or a space/);
  assert.match(unsafeTorrentPath(['name '])!, /dot or a space/);
  for (const n of ['CON', 'con.txt', 'NUL', 'aux.tar.gz', 'COM1', 'lpt9.log', 'COM¹']) assert.match(unsafeTorrentPath([n])!, /reserves/, n);
  assert.equal(unsafeTorrentPath(['console.txt']), null);
  assert.match(unsafeTorrentPath(['a'.repeat(600), 'b'.repeat(600)])!, /too long/);
});

test('checkTorrentFiles: links, sizes, duplicates and counts', () => {
  const f = (components: string[], length = 1, symlink = false) => ({ components, length, symlink });
  assert.equal(checkTorrentFiles([f(['a']), f(['b', 'c'])]), null);
  assert.match(checkTorrentFiles([])!, /no files/);
  assert.match(checkTorrentFiles([f(['a'], 1, true)])!, /link/);
  assert.match(checkTorrentFiles([f(['a'], -1)])!, /impossible size/);
  assert.match(checkTorrentFiles([f(['Read.me']), f(['read.ME'])])!, /same name/);
  assert.match(checkTorrentFiles([f(['x', '..'])])!, /outside/);
  const many = Array.from({ length: MAX_TORRENT_FILES + 1 }, (_x, i) => f([`f${i}`]));
  assert.match(checkTorrentFiles(many)!, /more than/);
});

test('seedingDone: ratio, finished and forever', () => {
  assert.equal(seedingDone('ratio', 100, 0, 1000), false);
  assert.equal(seedingDone('ratio', 100, 999, 1000), false);
  assert.equal(seedingDone('ratio', 100, 1000, 1000), true);
  assert.equal(seedingDone('ratio', 150, 1400, 1000), false);
  assert.equal(seedingDone('ratio', 150, 1500, 1000), true);
  assert.equal(seedingDone('finished', 100, 0, 1000), true);
  assert.equal(seedingDone('forever', 100, 1e12, 1000), false);
  assert.equal(seedingDone('ratio', 100, 0, 0), true);
});

test('bdecode: values, and malformed input is refused', () => {
  const v = bdecode(benc({ a: 1, b: ['x', -2], c: { d: 'e' } }));
  assert.ok(v instanceof Map);
  assert.equal(v.get('a'), 1);
  const b = v.get('b') as unknown[];
  assert.equal(new TextDecoder().decode(b[0] as Uint8Array), 'x');
  assert.equal(b[1], -2);
  for (const bad of ['i01e', 'i-0e', '5:abc', 'd1:ae', 'l', 'i1ei2e', 'x', '1:ab', 'i99999999999999999999e', 'd' + 'l'.repeat(100) + 'e'.repeat(100) + 'e']) {
    assert.throws(() => bdecode(enc.encode(bad)), /not a torrent file/, bad);
  }
});

test('torrentFileInfo: the info hash range, the name and the private flag', () => {
  const info = { name: 'Sample', 'piece length': 16384, pieces: new Uint8Array(20), length: 5, private: 1 };
  const bytes = benc({ announce: 'http://t.example/announce', info, 'zz after': 'x' });
  const r = torrentFileInfo(bytes);
  assert.equal(r.name, 'Sample');
  assert.equal(r.privateTorrent, true);
  const expected = createHash('sha1').update(benc(info)).digest('hex');
  assert.equal(createHash('sha1').update(bytes.subarray(r.infoStart, r.infoEnd)).digest('hex'), expected);
  assert.equal(torrentFileInfo(benc({ info: { ...info, private: 0 } })).privateTorrent, false);
  assert.throws(() => torrentFileInfo(benc({ announce: 'x' })), /not a torrent file/);
  assert.throws(() => torrentFileInfo(new Uint8Array(10 * 1024 * 1024 + 1)), /larger than 10 MB/);
});

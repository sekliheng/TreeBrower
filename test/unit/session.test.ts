import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSession, serializeSession, parseTab, type SavedWindow } from '../../src/shared/session.ts';

const win: SavedWindow = {
  bounds: { x: 10, y: 20, width: 1200, height: 800 },
  maximized: false,
  activeIndex: 1,
  tabs: [
    { url: 'https://a.com/', title: 'A', pinned: true, muted: false, entries: [{ url: 'https://a.com/', title: 'A', pageState: 'AAAA' }], index: 0, scrollX: 0, scrollY: 120, lastActive: 5 },
    { url: 'https://b.com/2', title: 'B', favicon: 'data:image/png;base64,AA==', pinned: false, muted: true, entries: [{ url: 'https://b.com/1', title: 'B1' }, { url: 'https://b.com/2', title: 'B2' }], index: 1, scrollX: 0, scrollY: 0, lastActive: 9 },
  ],
};

test('round trip keeps windows, tabs and navigation history', () => {
  const back = parseSession(serializeSession([win], 123));
  assert.deepEqual(back, { version: 1, savedAt: 123, windows: [win] });
});

test('missing or corrupt files restore nothing', () => {
  assert.equal(parseSession(null), null);
  assert.equal(parseSession(''), null);
  assert.equal(parseSession('{"version":1,"windows":[{"tabs":[]}]}'), null);
  assert.equal(parseSession('{not json'), null);
  assert.equal(parseSession('{"version":2,"windows":[]}'), null);
  // A crash mid-write leaves a truncated file.
  const full = serializeSession([win]);
  assert.equal(parseSession(full.slice(0, full.length / 2)), null);
});

test('unsafe or invalid tabs are dropped', () => {
  assert.equal(parseTab({ url: 'javascript:alert(1)', title: '', entries: [] }), null);
  assert.equal(parseTab({ url: 'view-source:https://a.com' }), null);
  const t = parseTab({ url: 'https://ok.com/', entries: [{ url: 'chrome://gpu' }, { url: 'https://ok.com/', title: 'x', pageState: 'not base64!' }], index: 99, favicon: 'https://tracker/x.png' })!;
  assert.equal(t.entries.length, 1);
  assert.equal(t.entries[0]!.pageState, undefined);
  assert.equal(t.index, 0);
  assert.equal(t.favicon, undefined);
});

test('bad active index and bounds are corrected', () => {
  const s = parseSession(JSON.stringify({ version: 1, windows: [{ activeIndex: 7, bounds: { x: 0, y: 0, width: 5, height: 5 }, tabs: [{ url: 'https://a.com/', entries: [] }] }] }))!;
  assert.equal(s.windows[0]!.activeIndex, 0);
  assert.equal(s.windows[0]!.bounds, undefined);
  assert.equal(s.windows[0]!.tabs[0]!.index, -1);
});

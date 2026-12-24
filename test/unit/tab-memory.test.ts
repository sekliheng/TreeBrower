import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatMemoryKB, formatSpeed, formatTimeLeft, formatBytes } from '../../src/shared/format.ts';
import { memoryChanged, processKB, readingsOf, shouldMeasure, tabMemory, tabTooltip, totalKB } from '../../src/shared/tab-memory.ts';

const MB = 1024;

test('memory labels: whole MB under 1 GB, then GB with one decimal', () => {
  assert.equal(formatMemoryKB(145 * MB), '145 MB');
  assert.equal(formatMemoryKB(145.6 * MB), '146 MB');
  assert.equal(formatMemoryKB(999 * MB), '999 MB');
  assert.equal(formatMemoryKB(1229 * MB), '1.2 GB');
  assert.equal(formatMemoryKB(2048 * MB), '2.0 GB');
  assert.equal(formatMemoryKB(300), '1 MB');
  assert.equal(formatMemoryKB(0), '0 MB');
});

test('Windows uses private bytes, macOS the working set', () => {
  const m = { pid: 1, memory: { workingSetSize: 200 * MB, privateBytes: 150 * MB } };
  assert.equal(processKB(m, 'win32'), 150 * MB);
  assert.equal(processKB(m, 'darwin'), 200 * MB);
  assert.equal(processKB({ pid: 1, memory: { workingSetSize: 5 } }, 'win32'), 5);
});

test('a tab counts its main frame and subframe processes, each once', () => {
  const readings = new Map([[10, 100 * MB], [11, 40 * MB], [12, 30 * MB]]);
  // Main frame in 10, two frames of an embedded site in 11 (counted once), one in 12.
  const [t] = tabMemory([{ id: 1, pids: [10, 11, 11, 12] }], readings);
  assert.deepEqual(t, { id: 1, kb: 170 * MB, shared: 0 });
});

test('a shared process shows its whole value on each tab, with the number of other tabs', () => {
  const readings = new Map([[10, 120 * MB], [20, 50 * MB], [30, 80 * MB]]);
  const out = tabMemory([
    { id: 1, pids: [10] },
    { id: 2, pids: [10, 20] },
    { id: 3, pids: [10] },
    { id: 4, pids: [30] },
  ], readings);
  assert.deepEqual(out, [
    { id: 1, kb: 120 * MB, shared: 2 },
    { id: 2, kb: 170 * MB, shared: 2 },
    { id: 3, kb: 120 * MB, shared: 2 },
    { id: 4, kb: 80 * MB, shared: 0 },
  ]);
  // The total counts each process once, never the tab numbers added up.
  assert.equal(totalKB(readings), 250 * MB);
  assert.notEqual(totalKB(readings), out.reduce((s, t) => s + (t.kb ?? 0), 0));
});

test('sleeping or unloaded tabs have no number', () => {
  const readings = new Map([[10, 100 * MB]]);
  assert.deepEqual(tabMemory([{ id: 1, pids: [] }, { id: 2, pids: [99] }], readings), [
    { id: 1, kb: null, shared: 0 },
    { id: 2, kb: null, shared: 0 },
  ]);
  assert.equal(tabTooltip('News', true, { id: 1, kb: 100 * MB, shared: 0 }), 'News\nSleeping to save memory');
});

test('tooltips always carry the memory, and the sharing', () => {
  assert.equal(tabTooltip('News', false, { id: 1, kb: 145 * MB, shared: 0 }), 'News\nMemory: 145 MB');
  assert.equal(tabTooltip('News', false, { id: 1, kb: 145 * MB, shared: 1 }), 'News\nMemory: 145 MB (shared with 1 other tab)');
  assert.equal(tabTooltip('News', false, { id: 1, kb: 145 * MB, shared: 3 }), 'News\nMemory: 145 MB (shared with 3 other tabs)');
  assert.equal(tabTooltip('News', false, undefined), 'News');
});

test('only noticeable changes are sent', () => {
  const a = { id: 1, kb: 145 * MB, shared: 0 };
  assert.equal(memoryChanged(undefined, a), true);
  assert.equal(memoryChanged(a, { ...a, kb: 145.3 * MB }), false);
  assert.equal(memoryChanged(a, { ...a, kb: 147 * MB }), true);
  assert.equal(memoryChanged(a, { ...a, shared: 1 }), true);
  assert.equal(memoryChanged(a, { ...a, kb: null }), true);
  assert.equal(memoryChanged({ ...a, kb: 1229 * MB }, { ...a, kb: 1240 * MB }), false);
});

test('the timer stops when the setting is off or no window can be seen', () => {
  assert.equal(shouldMeasure(true, [{ visible: true, minimized: false }]), true);
  assert.equal(shouldMeasure(false, [{ visible: true, minimized: false }]), false);
  assert.equal(shouldMeasure(true, [{ visible: true, minimized: true }, { visible: false, minimized: false }]), false);
  assert.equal(shouldMeasure(true, []), false);
});

test('readings come from app metrics by pid', () => {
  const r = readingsOf([{ pid: 1, memory: { workingSetSize: 10 } }, { pid: 2, memory: { workingSetSize: 20, privateBytes: 5 } }], 'win32');
  assert.deepEqual([...r], [[1, 10], [2, 5]]);
});

test('download speed and time left', () => {
  assert.equal(formatSpeed(4.2 * 1024 * 1024), '4.2 MB/s');
  assert.equal(formatTimeLeft(10 * 1024 * 1024, 1024 * 1024), '10 s left');
  assert.equal(formatTimeLeft(300 * 1024 * 1024, 1024 * 1024), '5 min left');
  assert.equal(formatTimeLeft(3900 * 1024 * 1024, 1024 * 1024), '1 h 5 min left');
  assert.equal(formatTimeLeft(100, 0), null);
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1536), '1.5 KB');
});

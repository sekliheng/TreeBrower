import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sleepBlocker, tabsToSleep, lowMemoryVictims, isLowMemory, type SleepCandidate } from '../../src/shared/sleep.ts';

const MIN = 60_000;
const now = 1_000_000_000;
function tab(id: number, extra: Partial<SleepCandidate> = {}): SleepCandidate {
  return { id, active: false, pinned: false, asleep: false, hasView: true, audible: false, capturing: false, downloads: 0, unsavedInput: false, devTools: false, lastActive: now - 11 * MIN, ...extra };
}

test('an idle background tab sleeps after the timeout', () => {
  assert.deepEqual(tabsToSleep([tab(1)], now, 10 * MIN), [1]);
  assert.deepEqual(tabsToSleep([tab(1, { lastActive: now - 9 * MIN })], now, 10 * MIN), []);
  assert.deepEqual(tabsToSleep([tab(1, { lastActive: now - 10 * MIN })], now, 10 * MIN), [1]);
});

test('sleep time 0 disables timed sleeping', () => {
  assert.deepEqual(tabsToSleep([tab(1, { lastActive: 0 })], now, 0), []);
});

test('protected tabs never sleep', () => {
  const cases: [Partial<SleepCandidate>, string][] = [
    [{ active: true }, 'active'],
    [{ pinned: true }, 'pinned'],
    [{ audible: true }, 'audible'],
    [{ capturing: true }, 'capturing'],
    [{ downloads: 1 }, 'downloading'],
    [{ unsavedInput: true }, 'unsaved-input'],
    [{ devTools: true }, 'devtools'],
    [{ asleep: true }, 'asleep'],
    [{ hasView: false }, 'no-view'],
  ];
  for (const [extra, reason] of cases) {
    const t = tab(1, { ...extra, lastActive: 0 });
    assert.equal(sleepBlocker(t), reason);
    assert.deepEqual(tabsToSleep([t], now, 10 * MIN), [], reason);
    assert.deepEqual(lowMemoryVictims([t], 5, now), [], reason);
  }
});

test('low memory sleeps least recently used eligible tabs first', () => {
  const tabs = [
    tab(1, { lastActive: now - 5 * MIN }),
    tab(2, { lastActive: now - 50 * MIN }),
    tab(3, { lastActive: now - 20 * MIN, pinned: true }),
    tab(4, { lastActive: now - 30 * MIN }),
    tab(5, { lastActive: now - 10_000 }), // within grace period
    tab(6, { active: true, lastActive: now - 99 * MIN }),
  ];
  assert.deepEqual(lowMemoryVictims(tabs, 2, now), [2, 4]);
  assert.deepEqual(lowMemoryVictims(tabs, 10, now), [2, 4, 1]);
  assert.deepEqual(lowMemoryVictims(tabs, 0, now), []);
});

test('low memory threshold', () => {
  const GB = 1024 * 1024;
  assert.equal(isLowMemory({ totalKB: 8 * GB, availableKB: 0.5 * GB }), true);
  assert.equal(isLowMemory({ totalKB: 8 * GB, availableKB: 2 * GB }), false);
  assert.equal(isLowMemory({ totalKB: 2 * GB, availableKB: 300 * 1024 }), true);
  assert.equal(isLowMemory({ totalKB: 0, availableKB: 0 }), false);
});

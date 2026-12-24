import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandFor, type KeyInput } from '../../src/shared/shortcut-keys.ts';

function key(code: string, k: string, mods: Partial<KeyInput> = {}): KeyInput {
  return { type: 'keyDown', key: k, code, control: false, meta: false, shift: false, alt: false, ...mods };
}

test('Inspect: F12 and Ctrl+Shift+I on Windows, Cmd+Option+I on macOS', () => {
  assert.equal(commandFor(key('F12', 'F12'), false), 'devtools');
  assert.equal(commandFor(key('F12', 'F12'), true), 'devtools');
  assert.equal(commandFor(key('KeyI', 'I', { control: true, shift: true }), false), 'devtools');
  // On macOS, Option changes the character: the physical key decides.
  assert.equal(commandFor(key('KeyI', 'ˆ', { meta: true, alt: true }), true), 'devtools');
  // The other platform's combination does nothing special.
  assert.equal(commandFor(key('KeyI', 'I', { meta: true, shift: true }), true), 'blocked');
  assert.equal(commandFor(key('KeyI', 'i', { control: true, alt: true }), false), 'blocked');
});

test('View Page Source: Ctrl+U on Windows, Cmd+Option+U on macOS', () => {
  assert.equal(commandFor(key('KeyU', 'u', { control: true }), false), 'view-source');
  assert.equal(commandFor(key('KeyU', '¨', { meta: true, alt: true }), true), 'view-source');
  // Cmd+U on macOS belongs to the page (underline in editors).
  assert.equal(commandFor(key('KeyU', 'u', { meta: true }), true), null);
});

test("Chromium's other developer shortcuts stay swallowed", () => {
  assert.equal(commandFor(key('KeyJ', 'J', { control: true, shift: true }), false), 'blocked');
  assert.equal(commandFor(key('KeyC', 'C', { control: true, shift: true }), false), 'blocked');
  assert.equal(commandFor(key('KeyJ', '∆', { meta: true, alt: true }), true), 'blocked');
  assert.equal(commandFor(key('KeyC', 'ç', { meta: true, alt: true }), true), 'blocked');
  assert.equal(commandFor(key('F12', 'F12', { shift: true }), false), 'blocked');
});

test('existing shortcuts are unchanged', () => {
  assert.equal(commandFor(key('KeyT', 't', { meta: true }), true), 'new-tab');
  assert.equal(commandFor(key('KeyT', 'T', { control: true, shift: true }), false), 'reopen-tab');
  assert.equal(commandFor(key('KeyJ', 'j', { control: true }), false), 'downloads');
  assert.equal(commandFor(key('KeyJ', 'J', { meta: true, shift: true }), true), 'downloads');
  assert.equal(commandFor(key('Digit3', '3', { control: true }), false), 'tab-3');
  assert.equal(commandFor({ ...key('KeyT', 't', { meta: true }), type: 'keyUp' }, true), null);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { FiltersEngine } from '@ghostery/adblocker';
import { scopedScriptlet } from '../../src/main/adblock/scriptlets.ts';

// The bundled engine's scriptlets for a YouTube page, as the blocker injects them.
function youtubeScriptlets(): string[] {
  const engine = FiltersEngine.deserialize(readFileSync('resources/filters/ads-trackers.bin'));
  const r = engine.getCosmeticsFilters({
    url: 'https://www.youtube.com/watch?v=x', hostname: 'www.youtube.com', domain: 'youtube.com',
    getBaseRules: true, getInjectionRules: true, getExtendedRules: false, getRulesFromHostname: true, getRulesFromDOM: false,
  });
  return r.scripts;
}

/** Runs each script as its own top-level script in one shared global scope, like a page. */
function runAll(scripts: string[]): string[] {
  const errors: string[] = [];
  const context = vm.createContext({ console: { log() {}, error() {} } });
  for (const s of scripts) {
    try {
      vm.runInContext(s, context);
    } catch (e) {
      // Errors from a vm context belong to another realm: instanceof Error is false.
      const err = e as { name?: string; message?: string };
      if (err?.name === 'SyntaxError') errors.push(String(err.message));
    }
  }
  return errors;
}

test('YouTube scriptlets clash when run as separate top-level scripts', () => {
  const scripts = youtubeScriptlets();
  assert.ok(scripts.length >= 5, `expected YouTube scriptlets, got ${scripts.length}`);
  // This is what broke YouTube: helpers such as `class JSONPath` declared twice.
  assert.ok(runAll(scripts).some((m) => /already been declared/.test(m)), 'expected a redeclaration error');
});

test('scoped scriptlets run side by side without clashing', () => {
  assert.deepEqual(runAll(youtubeScriptlets().map(scopedScriptlet)), []);
});

test('a scoped scriptlet keeps its declarations to itself and contains its errors', () => {
  const context = vm.createContext({ out: [] as string[] });
  vm.runInContext(scopedScriptlet('class JSONPath {}; function safeSelf() { return 1; } out.push(typeof JSONPath);'), context);
  vm.runInContext(scopedScriptlet('class JSONPath {}; out.push("second"); throw new Error("x");'), context);
  assert.deepEqual(context.out, ['function', 'second']);
  assert.equal(vm.runInContext('typeof JSONPath + typeof safeSelf', context), 'undefinedundefined');
});

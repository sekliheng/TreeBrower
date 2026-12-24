import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseInput, securityOf, isBlockedUrl, viewSourceTarget, viewSourceUrl, isExternalAllowed, internalPageOf, siteKey, displayUrl, NEW_TAB_URL } from '../../src/shared/url.ts';

const p = (s: string) => parseInput(s, 'duckduckgo');

test('empty input is ignored', () => {
  assert.equal(p(''), null);
  assert.equal(p('   '), null);
});

test('full URLs are kept', () => {
  assert.deepEqual(p('https://example.com/a?b=1'), { kind: 'web', url: 'https://example.com/a?b=1' });
  assert.deepEqual(p('http://example.com'), { kind: 'web', url: 'http://example.com/' });
  assert.deepEqual(p('  HTTPS://Example.COM  '), { kind: 'web', url: 'https://example.com/' });
  assert.deepEqual(p('file:///Users/me/a.html'), { kind: 'web', url: 'file:///Users/me/a.html' });
  assert.deepEqual(p('about:blank'), { kind: 'web', url: 'about:blank' });
});

test('bare domains get https', () => {
  assert.deepEqual(p('example.com'), { kind: 'web', url: 'https://example.com/' });
  assert.deepEqual(p('sub.example.co.uk/path?q=1#x'), { kind: 'web', url: 'https://sub.example.co.uk/path?q=1#x' });
  assert.deepEqual(p('example.com:8443/x'), { kind: 'web', url: 'https://example.com:8443/x' });
  assert.deepEqual(p('xn--bcher-kva.example'), { kind: 'web', url: 'https://xn--bcher-kva.example/' });
});

test('local hosts get http', () => {
  assert.deepEqual(p('localhost'), { kind: 'web', url: 'http://localhost/' });
  assert.deepEqual(p('localhost:3000/app'), { kind: 'web', url: 'http://localhost:3000/app' });
  assert.deepEqual(p('192.168.1.1'), { kind: 'web', url: 'http://192.168.1.1/' });
  assert.deepEqual(p('127.0.0.1:8080'), { kind: 'web', url: 'http://127.0.0.1:8080/' });
  assert.deepEqual(p('[::1]:8080'), { kind: 'web', url: 'http://[::1]:8080/' });
});

test('everything else is a search', () => {
  for (const q of ['hello world', 'hello', 'what is 2+2', 'example . com', '999.1.1.1', 'foo.123', 'node.js tutorial', 'a/b']) {
    const r = p(q);
    assert.equal(r?.kind, 'search', q);
  }
  const r = p('red tree');
  assert.equal(r?.kind === 'search' && r.url, 'https://duckduckgo.com/?q=red%20tree');
  const g = parseInput('a&b', 'google');
  assert.equal(g?.kind === 'search' && g.url, 'https://www.google.com/search?q=a%26b');
  // An unknown saved engine falls back to the default, Google.
  assert.equal((parseInput('x', 'unknown-engine') as { url: string }).url, 'https://www.google.com/search?q=x');
});

test('dangerous schemes are blocked', () => {
  for (const u of ['VIEW-SOURCE:example.com', 'view-source:file:///etc/passwd', 'chrome://gpu', 'devtools://devtools/x', 'javascript:alert(1)', 'chrome-extension://abc/x', 'about:config']) {
    assert.equal(p(u)?.kind, 'blocked', u);
  }
  // Pages can never navigate to view-source:, even for an http page.
  assert.equal(isBlockedUrl('view-source:https://a.com'), true);
  assert.equal(isBlockedUrl('https://a.com'), false);
});

test('view-source: only for http and https pages, and only when the user starts it', () => {
  // Typed in the address bar (the user started it): allowed for http and https.
  assert.deepEqual(p('view-source:https://example.com/a?b=1#c'), { kind: 'view-source', url: 'view-source:https://example.com/a?b=1#c' });
  assert.deepEqual(p('  VIEW-SOURCE:http://example.com '), { kind: 'view-source', url: 'view-source:http://example.com/' });
  for (const u of ['view-source:file:///etc/passwd', 'view-source:treebrower://settings/', 'view-source:javascript:alert(1)', 'view-source:view-source:https://a.com',
    'view-source:data:text/html,<b>x</b>', 'view-source:chrome://gpu', 'view-source:about:blank', 'view-source:', 'view-source:example.com', 'view-source:https://user:pw@a.com/']) {
    assert.equal(p(u)?.kind, 'blocked', u);
    assert.equal(viewSourceTarget(u), null, u);
  }
  assert.equal(viewSourceUrl('https://example.com/x'), 'view-source:https://example.com/x');
  assert.equal(viewSourceUrl('http://localhost:3000/'), 'view-source:http://localhost:3000/');
  for (const u of ['file:///etc/passwd', 'treebrower://newtab/', 'about:blank', 'data:text/html,x', 'javascript:1', 'view-source:https://a.com', '']) {
    assert.equal(viewSourceUrl(u), null, u);
  }
  assert.equal(viewSourceTarget('view-source:https://a.com/p'), 'https://a.com/p');
});

test('external protocols are flagged for confirmation', () => {
  assert.deepEqual(p('mailto:someone@example.com'), { kind: 'external', url: 'mailto:someone@example.com', scheme: 'mailto' });
  assert.equal(p('tel:+15551234')?.kind, 'external');
});

test('internal pages', () => {
  assert.deepEqual(p('treebrower://history'), { kind: 'internal', url: 'treebrower://history/', page: 'history' });
  assert.equal(p('treebrower://evil')?.kind, 'blocked');
  assert.equal(internalPageOf('treebrower://settings/'), 'settings');
  assert.equal(internalPageOf('https://settings/'), null);
});

test('security state', () => {
  assert.equal(securityOf('https://a.com'), 'secure');
  assert.equal(securityOf('http://a.com'), 'insecure');
  assert.equal(securityOf('http://localhost:3000'), 'secure');
  assert.equal(securityOf('https://a.com', true), 'cert-error');
  assert.equal(securityOf('treebrower://newtab/'), 'internal');
  assert.equal(securityOf('file:///a'), 'file');
});

test('site keys and display', () => {
  assert.equal(siteKey('https://a.com:444/x?y'), 'https://a.com:444');
  assert.equal(siteKey('treebrower://history/'), null);
  assert.equal(displayUrl(NEW_TAB_URL), '');
  assert.equal(displayUrl('https://a.com/'), 'https://a.com/');
});

test('only safe external protocols may be handed to other apps', () => {
  assert.equal(isExternalAllowed('mailto:a@b.com'), true);
  assert.equal(isExternalAllowed('tel:+1555'), true);
  assert.equal(isExternalAllowed('zoommtg://zoom.us/join'), true);
  for (const u of ['ms-msdt:/id PCWDiagnostic', 'search-ms:query=x', 'file:///etc/passwd', 'smb://host/share', 'javascript:alert(1)', 'https://a.com', 'view-source:x', 'treebrower://settings']) {
    assert.equal(isExternalAllowed(u), false, u);
  }
});

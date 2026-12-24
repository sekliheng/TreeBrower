// A local stand-in for the GitHub API and release downloads, for the update tests.
// Development runs only point TreeBrower at it (TB_UPDATE_API_URL, TB_UPDATE_ASSET_ORIGIN);
// a packaged app ignores those settings.
const http = require('node:http');
const crypto = require('node:crypto');

const REPO = 'sekliheng/TreeBrower';
const SIZE = 300 * 1024;

/** The bytes of one installer: different for every name, the same every time. */
function bytesOf(name) {
  const seed = crypto.createHash('sha256').update(name).digest();
  const b = Buffer.alloc(SIZE);
  for (let i = 0; i < SIZE; i++) b[i] = seed[i % 32] ^ (i & 0xff);
  return b;
}
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

function defaults() {
  return {
    /** ok | ratelimit | notfound | badjson | badshape */
    api: 'ok',
    version: '9.0.0',
    draft: false,
    prerelease: false,
    /** ok | wrong | missing */
    digest: 'ok',
    /** ok | wrong: the size the API lists is not the real size */
    size: 'ok',
    /** all | none: whether this computer's installer is in the release */
    installers: 'all',
    /** ok | evil: where the download URL redirects to */
    redirect: 'ok',
    slow: false,
    body: '**New:** a faster browser\n\n- one\n- two',
  };
}

function start(port) {
  const state = { ...defaults(), apiHits: [], assetHits: [] };
  const names = (v) => [`TreeBrower-${v}-mac-arm64.dmg`, `TreeBrower-${v}-mac-x64.dmg`, `TreeBrower-${v}-win-x64.exe`, `TreeBrower-${v}-mac-arm64.dmg.blockmap`];

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    const origin = `http://127.0.0.1:${port}`;
    if (u.pathname === `/repos/${REPO}/releases/latest`) {
      state.apiHits.push({ headers: req.headers });
      if (state.api === 'ratelimit') {
        res.writeHead(403, { 'content-type': 'application/json', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 900) });
        return res.end('{"message":"API rate limit exceeded"}');
      }
      if (state.api === 'notfound') {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end('{"message":"Not Found"}');
      }
      if (state.api === 'badjson') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end('<html>this is not JSON</html>');
      }
      if (state.api === 'badshape') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end('{"message":"something else"}');
      }
      const tag = `v${state.version}`;
      let files = names(state.version);
      if (state.installers === 'none') files = files.filter((n) => n.endsWith('.blockmap'));
      const assets = files.map((name) => {
        const b = bytesOf(name);
        return {
          name,
          size: state.size === 'wrong' ? b.length + 1000 : b.length,
          digest: state.digest === 'missing' ? null : `sha256:${state.digest === 'wrong' ? 'f'.repeat(64) : sha256(b)}`,
          browser_download_url: `${origin}/${REPO}/releases/download/${tag}/${name}`,
        };
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({
        tag_name: tag, draft: state.draft, prerelease: state.prerelease, published_at: '2026-12-24T10:00:00Z', body: state.body, assets,
      }));
    }
    const dl = u.pathname.match(new RegExp(`^/${REPO}/releases/download/([^/]+)/([^/]+)$`));
    if (dl) {
      state.assetHits.push({ path: u.pathname, headers: req.headers });
      const target = state.redirect === 'evil' ? `http://evil.example.test:${port}/x/${dl[2]}` : `${origin}/assets/${dl[2]}`;
      res.writeHead(302, { location: target });
      return res.end();
    }
    const asset = u.pathname.match(/^\/assets\/([^/]+)$/);
    if (asset) {
      state.assetHits.push({ path: u.pathname, headers: req.headers });
      const b = bytesOf(decodeURIComponent(asset[1]));
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(b.length) });
      if (!state.slow) return res.end(b);
      let off = 0;
      const iv = setInterval(() => {
        if (res.destroyed || off >= b.length) {
          clearInterval(iv);
          if (!res.destroyed) res.end();
          return;
        }
        res.write(b.subarray(off, off + 8192));
        off += 8192;
      }, 100);
      return;
    }
    if (u.pathname.startsWith('/x/')) state.assetHits.push({ path: u.pathname, headers: req.headers, evil: true });
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve({
    srv, state, bytesOf, sha256,
    reset() {
      Object.assign(state, defaults());
      state.apiHits.length = 0;
      state.assetHits.length = 0;
    },
  })));
}

module.exports = { start };

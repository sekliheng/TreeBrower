// Local server for the download manager tests. Every connection is limited to RATE bytes a
// second (like most real servers), so more connections really download faster.
//
//   /mp/file.bin           ranges, strong ETag; ?v= picks the file version
//   /mp/file.bin?mode=norange     ignores Range (always 200, whole file)
//   /mp/file.bin?mode=badrange    answers ranges with the wrong Content-Range
//   /mp/file.bin?mode=change      after `changeAfter` range requests the file changes (new ETag)
//   /mp/file.bin?mode=busy        the first `busy` range requests get 429 Retry-After: 1
//   /mp/file.bin?mode=login       403 without the cookie sid=ok
//   /mp/t/<token>/file.bin        signed link: a token expires after `expireAfter` range requests
//   /mp/go                        redirects to a fresh signed link (the "page link"); with
//                                 goDead set, to one whose range requests always fail
//   /mp/redir?to=same|cross       302 to /mp/file.bin on this host or on evil.example.test
//   /mp/login                     sets sid=ok
//   /mp/post                      a form posting to /mp/file.bin
//   /mp/small.bin                 4 MiB, ranges (stays with Chromium)
const http = require('node:http');
const crypto = require('node:crypto');

const SIZE = 40 * 1024 * 1024;
const RATE = 4 * 1024 * 1024;
const TICK = 20;

function byteAt(i, v) {
  return (i * 31 + (i >> 12) + v * 7) & 255;
}

const cache = new Map();
function data(v, size) {
  const key = `${v}:${size}`;
  if (!cache.has(key)) {
    const b = Buffer.alloc(size);
    for (let i = 0; i < size; i++) b[i] = byteAt(i, v);
    cache.set(key, { buf: b, sha256: crypto.createHash('sha256').update(b).digest('hex') });
  }
  return cache.get(key);
}

const state = {
  requests: [],
  /** Range requests before mode=change switches to version 2. */
  changeAfter: 3,
  rangeCount: 0,
  busy: 2,
  expireAfter: 2,
  goDead: false,
  tokens: new Map(),
  /** Responses being sent for signed addresses, so killLinks can cut them. */
  live: new Set(),
  rate: RATE,
  /** The first range request waits this long before its response (a slow server). */
  firstRangeDelayMs: 0,
  reset() {
    this.goDead = false;
    this.requests = [];
    this.rangeCount = 0;
    this.busy = 2;
    this.changeAfter = 3;
    this.expireAfter = 2;
    this.tokens = new Map();
    this.live = new Set();
    this.rate = RATE;
    this.firstRangeDelayMs = 0;
  },
  /** Every signed address, given out already or later, is expired from now on. */
  killLinks() {
    this.goDead = true;
    for (const t of this.tokens.values()) t.dead = true;
    // Parts already being sent stop too, so the download has to ask again.
    for (const r of this.live) r.destroy();
    this.live.clear();
  },
};

function sendFile(req, res, v, opts = {}) {
  if (state.firstRangeDelayMs > 0 && req.headers.range && !opts.noRange) {
    const wait = state.firstRangeDelayMs;
    state.firstRangeDelayMs = 0;
    setTimeout(() => sendFile(req, res, v, opts), wait);
    return;
  }
  const size = opts.size || SIZE;
  const { buf } = data(v, size);
  const etag = `"file-v${v}-${size}"`;
  const range = opts.noRange ? null : /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  const ifRange = req.headers['if-range'];
  res.setHeader('content-type', 'application/octet-stream');
  res.setHeader('content-disposition', `attachment; filename="${opts.name || 'file.bin'}"`);
  if (!opts.noRange) res.setHeader('accept-ranges', 'bytes');
  res.setHeader('etag', etag);
  res.setHeader('last-modified', 'Wed, 01 Jan 2025 00:00:00 GMT');
  let start = 0;
  let end = size - 1;
  const rangeOk = range && (!ifRange || ifRange === etag);
  if (rangeOk) {
    start = Number(range[1]);
    end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    res.statusCode = 206;
    const shown = opts.badRange ? `bytes ${start + 1}-${end}/${size}` : `bytes ${start}-${end}/${size}`;
    res.setHeader('content-range', shown);
  }
  res.setHeader('content-length', String(end - start + 1));
  let pos = start;
  const per = Math.max(1024, Math.floor((state.rate * TICK) / 1000));
  const iv = setInterval(() => {
    if (res.destroyed) { clearInterval(iv); return; }
    if (pos > end) { clearInterval(iv); res.end(); return; }
    // Like a real server: nothing more while the client is not reading.
    if (res.writableNeedDrain) return;
    const n = Math.min(per, end - pos + 1);
    res.write(buf.subarray(pos, pos + n));
    pos += n;
  }, TICK);
  res.on('close', () => clearInterval(iv));
}

function handle(req, res, port) {
  const u = new URL(req.url, 'http://localhost');
  const host = (req.headers.host || '').split(':')[0];
  state.requests.push({ path: u.pathname, search: u.search, host, method: req.method, range: req.headers.range || null, ifRange: req.headers['if-range'] || null, cookie: req.headers.cookie || null, referer: req.headers.referer || null });
  const mode = u.searchParams.get('mode') || '';
  const v = Number(u.searchParams.get('v') || 1);
  const isRange = !!req.headers.range;
  if (u.pathname === '/mp/page') {
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><title>Downloads page</title><a id="a" href="/mp/file.bin">file</a>');
    return;
  }
  if (u.pathname === '/mp/login') {
    res.setHeader('set-cookie', 'sid=ok; Path=/');
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><title>Logged in</title>');
    return;
  }
  if (u.pathname === '/mp/post') {
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><title>Post</title><form id="f" method="post" action="/mp/file.bin?posted=1"><input name="a" value="1"></form>');
    return;
  }
  if (u.pathname === '/mp/small.bin') return sendFile(req, res, v, { size: 4 * 1024 * 1024, name: 'small.bin' });
  if (u.pathname === '/mp/redir') {
    const to = u.searchParams.get('to') === 'cross' ? `http://evil.example.test:${port}/mp/file.bin?mode=${u.searchParams.get('then') || ''}` : `/mp/file.bin?mode=${u.searchParams.get('then') || ''}`;
    res.statusCode = 302;
    res.setHeader('location', to);
    res.end();
    return;
  }
  if (u.pathname === '/mp/go') {
    // The "page link": a fresh signed address each time (already expired while goDead is set).
    const token = crypto.randomBytes(6).toString('hex');
    state.tokens.set(token, { uses: 0, dead: state.goDead });
    res.statusCode = 302;
    res.setHeader('location', `/mp/t/${token}/file.bin`);
    res.end();
    return;
  }
  const signed = /^\/mp\/t\/([0-9a-f]+)\/file\.bin$/.exec(u.pathname);
  if (signed) {
    const t = state.tokens.get(signed[1]);
    if (!t) { res.statusCode = 403; res.end('no such link'); return; }
    if (isRange) {
      t.uses++;
      if (t.dead || t.uses > state.expireAfter) { res.statusCode = 403; res.end('expired'); return; }
    }
    state.live.add(res);
    res.on('close', () => state.live.delete(res));
    return sendFile(req, res, 1);
  }
  if (u.pathname === '/mp/file.bin') {
    if (mode === 'login' && !/(^|;\s*)sid=ok(;|$)/.test(req.headers.cookie || '')) { res.statusCode = 403; res.end('login needed'); return; }
    if (mode === 'busy' && isRange && state.busy > 0) {
      state.busy--;
      res.statusCode = 429;
      res.setHeader('retry-after', '1');
      res.end('slow down');
      return;
    }
    let version = v;
    if (mode === 'change') {
      if (isRange) state.rangeCount++;
      if (state.rangeCount > state.changeAfter) version = 2;
    }
    return sendFile(req, res, version, { noRange: mode === 'norange', badRange: mode === 'badrange' });
  }
  res.statusCode = 404;
  res.end();
}

function start(port) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => handle(req, res, port)).listen(port, '127.0.0.1', () => resolve(srv));
  });
}

module.exports = { start, state, data, SIZE };

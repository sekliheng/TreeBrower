// Local server for the ad blocker tests. The browser resolves the test sites and real ad
// network hostnames to it (TB_TEST_HOST_RULES), so the real filter lists apply and nothing
// leaves the machine. It records every request so tests can see what was blocked.
const http = require('node:http');

// Real ad and tracker hosts, mapped to this server.
const AD_HOSTS = ['*.googlesyndication.com', '*.doubleclick.net', '*.amazon-adsystem.com', '*.google-analytics.com', '*.facebook.net', '*.scorecardresearch.com', '*.yandex.ru'];
// Test sites: two subdomains of one registrable domain under a two-part suffix, and others.
const SITE_HOSTS = ['*.adtest.example', '*.adtest.co.uk', 'adtest.co.uk', '*.paysite.test'];

function hostRules(port) {
  return [...AD_HOSTS, ...SITE_HOSTS].map((h) => `MAP ${h} 127.0.0.1:${port}`).join(', ');
}

/** The ad-heavy test page. `t` tags every request so tests can tell runs apart. */
function adsPage(t) {
  const q = `t=${encodeURIComponent(t)}`;
  return `<!doctype html><meta charset="utf-8"><title>Ads ${t}</title>
<body style="margin:0;font-family:system-ui">
<h1 id="content">Article ${t}</h1>
<div id="ad-box" style="height:90px">Advertisement</div>
<script src="/app.js?${q}"></script>
<script src="http://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?${q}"></script>
<iframe id="adframe" src="http://securepubads.g.doubleclick.net/gampad/ads?${q}" width="300" height="50"></iframe>
<img id="adimg" src="http://pagead2.googlesyndication.com/pagead/imgad?${q}" width="10" height="10" alt="">
<script src="http://sb.scorecardresearch.com/beacon.js?${q}"></script>
<img id="pixel" src="http://mc.yandex.ru/watch/1?${q}" width="1" height="1" alt="">
<img id="logo" src="/logo.gif?${q}" width="10" height="10" alt="logo">
<script src="/updated-marker.js?${q}"></script>
</body>`;
}

/** Popup test page. Buttons sit at fixed positions so tests can click them. */
function popupsPage(search) {
  const btn = (id, top, onclick) => `<button id="${id}" style="position:absolute;left:10px;top:${top}px;width:200px;height:40px" onclick="${onclick}">${id}</button>`;
  return `<!doctype html><meta charset="utf-8"><title>Popups</title><body style="margin:0">
${btn('login', 10, "window.open('http://login.paysite.test/login','login','width=420,height=480')")}
${btn('adpop', 60, "window.open('http://ad.doubleclick.net/ddm/clk/1')")}
${btn('blank', 110, "var w=window.open('about:blank','_blank');w.location.href='http://ad.doubleclick.net/ddm/clk/2'")}
${btn('pay', 160, "var w=window.open('about:blank','_blank');w.location.href='http://checkout.paysite.test/pay'")}
${search.includes('auto') ? "<script>setTimeout(function(){window.open('http://login.paysite.test/auto')},300)</script>" : ''}
</body>`;
}

// A tiny but valid filter list for update tests; blocks a marker the real lists allow.
const TEST_LIST = [
  '! Title: TreeBrower test list', '||googlesyndication.com^', '||doubleclick.net^', '/updated-marker.js',
  "||csp.adtest.example^$csp=img-src 'none'",
].join('\n');

function start(port) {
  const hits = [];
  const state = { lists: 'ok', listHeaders: [] };
  const srv = http.createServer((req, res) => {
    const host = (req.headers.host || '').split(':')[0];
    const u = new URL(req.url, `http://${host}`);
    hits.push(`${host}${u.pathname}${u.search}`);
    const send = (type, body, status = 200) => {
      res.statusCode = status;
      res.setHeader('content-type', type);
      res.setHeader('cache-control', 'no-store');
      res.end(body);
    };
    if (u.pathname.startsWith('/lists/')) {
      state.listHeaders.push(req.headers);
      if (state.lists === '500') return send('text/plain', 'server error', 500);
      if (state.lists === 'garbage') return send('text/plain', '<html>not a filter list</html>');
      if (u.pathname.endsWith('resources.json')) return send('application/json', '[]');
      return send('text/plain', TEST_LIST);
    }
    if (u.pathname === '/ads') return send('text/html; charset=utf-8', adsPage(u.searchParams.get('t') || ''));
    if (u.pathname === '/csp') {
      // The site's own policy: only its own scripts (and inline ones) may run.
      res.setHeader('content-security-policy', "script-src 'self' 'unsafe-inline'");
      return send('text/html; charset=utf-8', `<!doctype html><title>CSP</title>
<img id="i" src="/logo.gif?csp" onload="window.imgLoaded = true">
<script>window.inlineRan = true;</script>
<script src="http://other.adtest.example/x.js"></script>`);
    }
    if (u.pathname === '/popups') return send('text/html; charset=utf-8', popupsPage(u.search));
    if (u.pathname === '/app.js') return send('text/javascript', 'window.appLoaded = true;');
    if (u.pathname === '/updated-marker.js') return send('text/javascript', 'window.markerLoaded = true;');
    if (u.pathname.endsWith('.js')) return send('text/javascript', 'window.adScriptLoaded = true;');
    if (u.pathname.endsWith('.gif') || u.pathname.includes('imgad') || u.pathname.includes('watch')) {
      return send('image/gif', Buffer.from('R0lGODlhAQABAIAAAP///wAAACwAAAAAAQABAAACAkQBADs=', 'base64'));
    }
    send('text/html; charset=utf-8', `<!doctype html><title>${host}${u.pathname}</title><h1>${host}</h1>`);
  });
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(port, '127.0.0.1', () => resolve({ srv, hits, state, port }));
  });
}

module.exports = { start, hostRules };

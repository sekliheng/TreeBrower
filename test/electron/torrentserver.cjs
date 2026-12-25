// A local BitTorrent tracker and seeders for the torrent tests: our own sample files, made
// into torrents here. Nothing reaches the internet (the helper runs without DHT, local
// discovery or port mapping in tests).
//
// Tracker: HTTP announce with compact peer lists. Seeders: the peer wire protocol (BEP 3)
// with the extension protocol (BEP 10) and metadata exchange (BEP 9), so magnet links work.
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');

// ------------------------------------------------------------------ bencode

function benc(v) {
  if (typeof v === 'number') return Buffer.from(`i${Math.trunc(v)}e`);
  if (typeof v === 'string') v = Buffer.from(v);
  if (Buffer.isBuffer(v)) return Buffer.concat([Buffer.from(`${v.length}:`), v]);
  if (Array.isArray(v)) return Buffer.concat([Buffer.from('l'), ...v.map(benc), Buffer.from('e')]);
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return Buffer.concat([Buffer.from('d'), ...keys.flatMap((k) => [benc(k), benc(v[k])]), Buffer.from('e')]);
}

/** Decodes one value from buf at pos; returns [value, nextPos]. Strings stay Buffers. */
function bdec(buf, pos = 0) {
  const c = buf[pos];
  if (c === 0x69) {
    const end = buf.indexOf(0x65, pos);
    return [Number(buf.subarray(pos + 1, end).toString()), end + 1];
  }
  if (c === 0x6c) {
    const out = [];
    pos++;
    while (buf[pos] !== 0x65) {
      const [v, n] = bdec(buf, pos);
      out.push(v);
      pos = n;
    }
    return [out, pos + 1];
  }
  if (c === 0x64) {
    const out = {};
    pos++;
    while (buf[pos] !== 0x65) {
      const [k, n] = bdec(buf, pos);
      const [v, m] = bdec(buf, n);
      out[k.toString()] = v;
      pos = m;
    }
    return [out, pos + 1];
  }
  const colon = buf.indexOf(0x3a, pos);
  const len = Number(buf.subarray(pos, colon).toString());
  return [buf.subarray(colon + 1, colon + 1 + len), colon + 1 + len];
}

// ------------------------------------------------------------------ torrents

const torrents = new Map(); // info hash (hex) -> torrent

/**
 * Makes a torrent from files: [{ path: ['dir', 'a.bin'], data }]. One file without folders
 * makes a single-file torrent. `info` adds or replaces info dictionary keys (unsafe tests).
 */
function makeTorrent({ name, files, pieceLength = 32 * 1024, private: priv = false, info: extra = {}, tracker }) {
  const data = Buffer.concat(files.map((f) => f.data));
  const pieces = [];
  for (let i = 0; i < data.length; i += pieceLength) pieces.push(crypto.createHash('sha1').update(data.subarray(i, i + pieceLength)).digest());
  const single = files.length === 1 && files[0].path.length === 1 && !extra.files;
  const info = {
    name,
    'piece length': pieceLength,
    pieces: Buffer.concat(pieces),
    ...(single ? { length: data.length } : { files: files.map((f) => ({ length: f.data.length, path: f.path, ...(f.attr ? { attr: f.attr } : {}) })) }),
    ...(priv ? { private: 1 } : {}),
    ...extra,
  };
  const infoBytes = benc(info);
  const infoHash = crypto.createHash('sha1').update(infoBytes).digest();
  const t = {
    name,
    files,
    data,
    pieceLength,
    pieceCount: pieces.length,
    infoBytes,
    infoHash,
    hex: infoHash.toString('hex'),
    torrent: benc({ announce: tracker, info }),
    magnet: `magnet:?xt=urn:btih:${infoHash.toString('hex')}&dn=${encodeURIComponent(name)}&tr=${encodeURIComponent(tracker)}`,
    served: 0,
  };
  torrents.set(t.hex, t);
  return t;
}

// ------------------------------------------------------------------ seeders

const state = {
  /** Pieces sent wrong this many times before they are sent right: { [hex]: { piece, times } }. */
  corrupt: {},
  /** Wait before each block, in ms (slows a download down for pause tests). */
  blockDelayMs: 0,
  /** Seeders that refuse connections (a torrent with no peers). */
  offline: false,
  connections: 0,
  requests: 0,
  announces: [],
  sockets: new Set(),
  reset() {
    this.corrupt = {};
    this.blockDelayMs = 0;
    this.offline = false;
    this.connections = 0;
    this.requests = 0;
    this.announces = [];
  },
};

const PEER_ID = Buffer.from('-TB0001-' + crypto.randomBytes(6).toString('hex'));
const UT_METADATA = 3;

function message(id, payload = Buffer.alloc(0)) {
  const head = Buffer.alloc(5);
  head.writeUInt32BE(payload.length + 1, 0);
  head[4] = id;
  return Buffer.concat([head, payload]);
}

function serve(socket) {
  if (state.offline) return socket.destroy();
  state.sockets.add(socket);
  socket.on('close', () => state.sockets.delete(socket));
  socket.on('error', () => {});
  state.connections++;
  let buf = Buffer.alloc(0);
  let t = null;
  let theirMetadataId = 0;
  let queue = Promise.resolve();

  const send = (b) => {
    if (!socket.destroyed) socket.write(b);
  };

  const onMessage = (id, p) => {
    if (id === 2) send(message(1)); // interested -> unchoke
    else if (id === 6) {
      const index = p.readUInt32BE(0);
      const begin = p.readUInt32BE(4);
      const length = p.readUInt32BE(8);
      state.requests++;
      queue = queue.then(async () => {
        if (state.blockDelayMs) await new Promise((r) => setTimeout(r, state.blockDelayMs));
        const start = index * t.pieceLength + begin;
        let block = Buffer.from(t.data.subarray(start, start + length));
        const c = state.corrupt[t.hex];
        if (c && c.piece === index && c.times > 0) {
          block = Buffer.alloc(block.length, 0x5a);
          // One wrong delivery per piece: the count drops once the last block of it went out.
          if (begin + length >= Math.min(t.pieceLength, t.data.length - index * t.pieceLength)) c.times--;
        }
        const head = Buffer.alloc(8);
        head.writeUInt32BE(index, 0);
        head.writeUInt32BE(begin, 4);
        send(message(7, Buffer.concat([head, block])));
        t.served += block.length;
      });
    } else if (id === 20) {
      const ext = p[0];
      const [d, end] = bdec(p, 1);
      if (ext === 0) {
        theirMetadataId = d.m && typeof d.m.ut_metadata === 'number' ? d.m.ut_metadata : 0;
      } else if (ext === UT_METADATA && d.msg_type === 0 && theirMetadataId) {
        const piece = d.piece;
        const slice = t.infoBytes.subarray(piece * 16384, (piece + 1) * 16384);
        send(message(20, Buffer.concat([Buffer.from([theirMetadataId]), benc({ msg_type: 1, piece, total_size: t.infoBytes.length }), slice])));
      }
      void end;
    }
  };

  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    if (!t) {
      if (buf.length < 68) return;
      const hash = buf.subarray(28, 48).toString('hex');
      t = torrents.get(hash);
      if (!t) return socket.destroy();
      const reserved = Buffer.alloc(8);
      reserved[5] = 0x10; // extension protocol
      send(Buffer.concat([Buffer.from([19]), Buffer.from('BitTorrent protocol'), reserved, t.infoHash, PEER_ID]));
      send(message(20, Buffer.concat([Buffer.from([0]), benc({ m: { ut_metadata: UT_METADATA }, metadata_size: t.infoBytes.length, v: 'TreeBrower test seeder' })])));
      const bits = Buffer.alloc(Math.ceil(t.pieceCount / 8));
      for (let i = 0; i < t.pieceCount; i++) bits[i >> 3] |= 0x80 >> (i & 7);
      send(message(5, bits));
      buf = buf.subarray(68);
    }
    while (buf.length >= 4) {
      const len = buf.readUInt32BE(0);
      if (buf.length < 4 + len) break;
      if (len > 0) onMessage(buf[4], buf.subarray(5, 4 + len));
      buf = buf.subarray(4 + len);
    }
  });
}

// ------------------------------------------------------------------ tracker

function rawParam(url, name) {
  const q = url.slice(url.indexOf('?') + 1);
  for (const part of q.split('&')) {
    const [k, v = ''] = part.split('=');
    if (k !== name) continue;
    const out = [];
    for (let i = 0; i < v.length; i++) {
      if (v[i] === '%') {
        out.push(parseInt(v.slice(i + 1, i + 3), 16));
        i += 2;
      } else out.push(v.charCodeAt(i));
    }
    return Buffer.from(out);
  }
  return null;
}

async function start(port, seederCount = 2) {
  const seeders = [];
  for (let i = 0; i < seederCount; i++) {
    const s = net.createServer(serve);
    await new Promise((r) => s.listen(0, '127.0.0.1', r));
    seeders.push(s);
  }
  const tracker = http.createServer((req, res) => {
    // A .torrent file as a website offers it, for the download tests.
    const file = /^\/t\/([0-9a-f]{40})\.torrent$/.exec(req.url);
    if (file && torrents.has(file[1])) {
      res.setHeader('content-type', 'application/x-bittorrent');
      res.setHeader('content-disposition', `attachment; filename="${file[1].slice(0, 8)}.torrent"`);
      return res.end(torrents.get(file[1]).torrent);
    }
    const hash = rawParam(req.url, 'info_hash');
    const hex = hash ? hash.toString('hex') : '';
    state.announces.push(hex);
    const peers = state.offline || !torrents.has(hex)
      ? Buffer.alloc(0)
      : Buffer.concat(seeders.map((s) => {
          const b = Buffer.alloc(6);
          b.set([127, 0, 0, 1]);
          b.writeUInt16BE(s.address().port, 4);
          return b;
        }));
    res.setHeader('content-type', 'text/plain');
    res.end(benc({ interval: 5, 'min interval': 2, complete: seeders.length, incomplete: 0, peers }));
  });
  // Port 0: the system picks a free one (on Windows, outside the blocks it reserves).
  await new Promise((r) => tracker.listen(port, '127.0.0.1', r));
  const at = tracker.address().port;
  return {
    port: at,
    announce: `http://127.0.0.1:${at}/announce`,
    base: `http://127.0.0.1:${at}`,
    close() {
      tracker.close();
      for (const s of seeders) s.close();
      for (const so of state.sockets) so.destroy();
    },
  };
}

/** Bytes that depend on their position and a seed, so mixed-up pieces fail their checks. */
function sample(size, seed) {
  const b = Buffer.alloc(size);
  for (let i = 0; i < size; i++) b[i] = (i * 131 + seed * 17 + (i >> 9)) & 255;
  return b;
}

module.exports = { start, makeTorrent, sample, state, benc, bdec, torrents };

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  blockedServiceOf, containerFor, isLocalHost, isoDuration, mayFetchFor, mediaKindOf, parseDash, parseHls, parseXml, qualityLabel, videoFileName,
} from '../../src/shared/video.ts';

const FIX = join(import.meta.dirname, '..', 'fixtures', 'video');
const read = (p: string) => readFileSync(join(FIX, p), 'utf8');

test('media kinds: files, playlists, and segments that are not videos of their own', () => {
  assert.equal(mediaKindOf('https://e.com/a.mp4', 'video/mp4'), 'file');
  assert.equal(mediaKindOf('https://e.com/a', 'video/webm; codecs=vp9'), 'file');
  assert.equal(mediaKindOf('https://e.com/a.mkv', 'application/octet-stream'), 'file');
  assert.equal(mediaKindOf('https://e.com/x/master.m3u8?t=1', 'text/plain'), 'hls');
  assert.equal(mediaKindOf('https://e.com/x/play', 'application/vnd.apple.mpegurl'), 'hls');
  assert.equal(mediaKindOf('https://e.com/x/manifest.mpd', ''), 'dash');
  assert.equal(mediaKindOf('https://e.com/seg-1.ts', 'video/mp2t'), null);
  assert.equal(mediaKindOf('https://e.com/seg-1.m4s', 'video/mp4'), null);
  assert.equal(mediaKindOf('https://e.com/page.html', 'text/html'), null);
  assert.equal(mediaKindOf('not a url', 'video/mp4'), null);
});

test('blocked services include their embedded players and video servers', () => {
  assert.equal(blockedServiceOf(['https://www.youtube.com/watch?v=x']), 'YouTube');
  assert.equal(blockedServiceOf(['https://example.com/', 'https://www.youtube-nocookie.com/embed/x']), 'YouTube');
  assert.equal(blockedServiceOf(['https://rr3---sn.googlevideo.com/videoplayback']), 'YouTube');
  assert.equal(blockedServiceOf(['https://www.netflix.com/watch/1']), 'Netflix');
  assert.equal(blockedServiceOf(['https://open.spotify.com/episode/1']), 'Spotify');
  assert.equal(blockedServiceOf(['https://tv.apple.com/show']), 'Apple TV+');
  assert.equal(blockedServiceOf(['https://www.apple.com/video.mp4']), null, 'only Apple TV+, not all of apple.com');
  assert.equal(blockedServiceOf(['https://example.com/video.mp4', 'https://cdn.example.net/x.m3u8']), null);
  assert.equal(blockedServiceOf(['https://notyoutube.com/']), null);
});

test('public pages cannot make TreeBrower reach the local network', () => {
  for (const h of ['localhost', 'a.localhost', '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.1.1', '[::1]', 'fd00::1', 'fe80::1', 'printer.local', '0.0.0.0', '::ffff:192.168.0.1']) {
    assert.equal(isLocalHost(h), true, h);
  }
  for (const h of ['example.com', '8.8.8.8', '172.32.0.1', '2001:db8::1', '100.128.0.1']) assert.equal(isLocalHost(h), false, h);
  assert.equal(mayFetchFor('https://example.com/', 'http://192.168.1.1/x.ts'), false);
  assert.equal(mayFetchFor('https://example.com/', 'https://cdn.example.net/x.ts'), true);
  assert.equal(mayFetchFor('http://127.0.0.1:8080/', 'http://127.0.0.1:8080/x.ts'), true, 'a local page may use local media');
  assert.equal(mayFetchFor('https://example.com/', 'file:///etc/passwd'), false);
});

test('HLS master: variants, separate audio, and the session key', () => {
  const p = parseHls(read('hls-cmaf/master.m3u8'), 'https://e.com/v/master.m3u8');
  assert.equal(p.type, 'master');
  if (p.type !== 'master') return;
  assert.deepEqual(p.master.variants.map((v) => [v.height, v.audioGroup, v.url]), [
    [360, 'aud', 'https://e.com/v/v360/index.m3u8'],
    [180, 'aud', 'https://e.com/v/v180/index.m3u8'],
  ]);
  assert.deepEqual(p.master.audio.map((a) => [a.group, a.url, a.isDefault]), [['aud', 'https://e.com/v/audio/index.m3u8', true]]);
  assert.equal(p.master.encrypted, false);
  const enc = parseHls('#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://x"\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv.m3u8\n', 'https://e.com/');
  assert.equal(enc.type === 'master' && enc.master.encrypted, true);
});

test('HLS media: segments, init map, byte ranges, keys, live and discontinuities', () => {
  const p = parseHls(read('hls-cmaf/v360/index.m3u8'), 'https://e.com/v/v360/index.m3u8');
  assert.equal(p.type, 'media');
  if (p.type !== 'media') return;
  assert.equal(p.media.init?.url, 'https://e.com/v/v360/init-1.m4s');
  assert.equal(p.media.segments.length, 4);
  assert.equal(p.media.live, false);
  assert.equal(p.media.encrypted, false);
  assert.ok(Math.abs(p.media.duration - 4) < 0.01);

  const ranged = parseHls('#EXTM3U\n#EXT-X-MAP:URI="all.mp4",BYTERANGE="700@0"\n#EXTINF:2,\n#EXT-X-BYTERANGE:1000@700\nall.mp4\n#EXTINF:2,\n#EXT-X-BYTERANGE:500\nall.mp4\n#EXT-X-ENDLIST\n', 'https://e.com/a/p.m3u8');
  assert.ok(ranged.type === 'media');
  if (ranged.type !== 'media') return;
  assert.deepEqual(ranged.media.init, { url: 'https://e.com/a/all.mp4', range: { offset: 0, length: 700 } });
  assert.deepEqual(ranged.media.segments.map((s) => s.range), [{ offset: 700, length: 1000 }, { offset: 1700, length: 500 }]);

  const keyed = parseHls('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k"\n#EXTINF:2,\na.ts\n#EXT-X-ENDLIST\n', 'https://e.com/');
  assert.equal(keyed.type === 'media' && keyed.media.encrypted, true);
  const none = parseHls('#EXTM3U\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:2,\na.ts\n#EXT-X-ENDLIST\n', 'https://e.com/');
  assert.equal(none.type === 'media' && none.media.encrypted, false);
  const live = parseHls('#EXTM3U\n#EXTINF:2,\na.ts\n#EXTINF:2,\nb.ts\n', 'https://e.com/');
  assert.equal(live.type === 'media' && live.media.live, true);
  const vod = parseHls('#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:2,\na.ts\n', 'https://e.com/');
  assert.equal(vod.type === 'media' && vod.media.live, false);
  const ads = parseHls('#EXTM3U\n#EXTINF:2,\na.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:2,\nad.ts\n#EXT-X-ENDLIST\n', 'https://e.com/');
  assert.equal(ads.type === 'media' && ads.media.discontinuous, true);
  // Only http(s) segments; anything else is dropped.
  const odd = parseHls('#EXTM3U\n#EXTINF:2,\nfile:///etc/passwd\n#EXTINF:2,\njavascript:x\n#EXT-X-ENDLIST\n', 'https://e.com/');
  assert.equal(odd.type === 'media' && odd.media.segments.length, 0);
  assert.throws(() => parseHls('<html>', 'https://e.com/'), /not an HLS/);
  assert.throws(() => parseHls(`#EXTM3U\n${'#EXTINF:1,\na.ts\n'.repeat(20_001)}`, 'https://e.com/'), /too many|too large/);
});

test('DASH: representations, SegmentTimeline, templates, lists, protection and live', () => {
  const m = parseDash(read('dash/manifest.mpd'), 'https://e.com/v/dash/manifest.mpd');
  assert.equal(m.live, false);
  assert.equal(m.protected, false);
  assert.equal(m.duration, 4);
  assert.deepEqual(m.videos.map((v) => [v.id, v.height, v.segments.length]), [['v360', 360, 4], ['v180', 180, 4]]);
  assert.equal(m.audios.length, 1);
  assert.equal(m.audios[0]!.segments.length, 5, 'the timeline includes the short last audio segment');
  assert.equal(m.videos[0]!.init?.url, 'https://e.com/v/hls-cmaf/v360/init-1.m4s');
  assert.equal(m.videos[0]!.segments[2]!.url, 'https://e.com/v/hls-cmaf/v360/segment-1-3.m4s');

  const tpl = parseDash(`<MPD type="static" mediaPresentationDuration="PT10S"><BaseURL>https://cdn.e.com/m/</BaseURL><Period>
    <AdaptationSet contentType="video" mimeType="video/mp4"><SegmentTemplate timescale="1000" duration="4000" startNumber="0" media="$RepresentationID$/s$Number%05d$.m4s" initialization="$RepresentationID$/init.mp4"/>
      <Representation id="hd" bandwidth="5000000" width="1920" height="1080" codecs="avc1.640028"/></AdaptationSet></Period></MPD>`, 'https://e.com/a.mpd');
  assert.deepEqual(tpl.videos[0]!.segments.map((s) => s.url), ['https://cdn.e.com/m/hd/s00000.m4s', 'https://cdn.e.com/m/hd/s00001.m4s', 'https://cdn.e.com/m/hd/s00002.m4s']);
  assert.equal(tpl.videos[0]!.init?.url, 'https://cdn.e.com/m/hd/init.mp4');

  const list = parseDash(`<MPD mediaPresentationDuration="PT4S"><Period><AdaptationSet mimeType="audio/webm"><Representation id="a" bandwidth="1"><BaseURL>a.webm</BaseURL>
    <SegmentList><Initialization range="0-99"/><SegmentURL mediaRange="100-199"/><SegmentURL mediaRange="200-299"/></SegmentList></Representation></AdaptationSet></Period></MPD>`, 'https://e.com/m/x.mpd');
  assert.deepEqual(list.audios[0]!.init, { url: 'https://e.com/m/a.webm', range: { offset: 0, length: 100 } });
  assert.deepEqual(list.audios[0]!.segments.map((s) => s.range?.offset), [100, 200]);

  const whole = parseDash('<MPD mediaPresentationDuration="PT4S"><Period><AdaptationSet mimeType="video/webm"><Representation id="v" bandwidth="1" height="240"><BaseURL>v.webm</BaseURL><SegmentBase indexRange="0-9"/></Representation></AdaptationSet></Period></MPD>', 'https://e.com/m/x.mpd');
  assert.deepEqual(whole.videos[0]!.segments, [{ url: 'https://e.com/m/v.webm', range: null }]);

  const drm = parseDash('<MPD><Period><AdaptationSet mimeType="video/mp4"><ContentProtection schemeIdUri="urn:uuid:edef8ba9"/><Representation id="v"/></AdaptationSet></Period></MPD>', 'https://e.com/');
  assert.equal(drm.protected, true);
  assert.equal(parseDash('<MPD type="dynamic"><Period/></MPD>', 'https://e.com/').live, true);
  assert.equal(parseDash('<MPD><Period/><Period/></MPD>', 'https://e.com/').multiPeriod, true);
  assert.throws(() => parseDash('<html></html>', 'https://e.com/'), /not a DASH/);
});

test('XML reader: entities, comments, CDATA and namespaces', () => {
  const x = parseXml('<?xml version="1.0"?><!-- c --><a xmlns:cenc="u"><cenc:pssh v=\'1&amp;2\'><![CDATA[x<y]]></cenc:pssh><b>&lt;t&gt;</b></a>');
  const a = x.children[0]!;
  assert.equal(a.children[0]!.name, 'pssh');
  assert.equal(a.children[0]!.attrs.v, '1&2');
  assert.equal(a.children[0]!.text, 'x<y');
  assert.equal(a.children[1]!.text, '<t>');
  assert.equal(isoDuration('PT1H2M3.5S'), 3723.5);
  assert.equal(isoDuration('P1DT1S'), 86401);
  assert.equal(isoDuration('nonsense'), 0);
});

test('video file names, quality labels and the joined file format', () => {
  assert.equal(videoFileName('My trip: day 1 / part <2>', 'mp4'), 'My trip day 1 part 2.mp4');
  assert.equal(videoFileName('  ...  ', 'webm'), 'video.webm');
  assert.equal(videoFileName('CON', 'mp4'), 'CON video.mp4');
  assert.equal(videoFileName('a\u202Egnp.exe', 'mp4'), 'a gnp.exe.mp4', 'no right-to-left override tricks');
  assert.ok(new TextEncoder().encode(videoFileName('é'.repeat(300), 'mp4')).length <= 190);
  assert.equal(qualityLabel(1080, 1920), '1080p');
  assert.equal(qualityLabel(0), 'Video');
  assert.equal(containerFor(['avc1.640028', 'mp4a.40.2']), 'mp4');
  assert.equal(containerFor(['vp9', 'opus'], ['video/webm', 'audio/webm']), 'webm');
  assert.equal(containerFor(['vp8', 'vorbis']), 'webm');
  assert.equal(containerFor(['vp09.00.10.08', 'opus']), 'mp4', 'VP9 and Opus also fit in MP4');
});

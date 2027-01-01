/**
 * @fileoverview Tests of the .ts sources that have no HLS: the .ts channels of
 * M3U playlists, and the catch-up from a .ts archive. The media are small
 * segments that the test gives to a stub of TsCutter, and the server is a stub
 * of fetch.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {loadApp, test, runTests} = require('./play-harness');
const {SHAKA} = require('./shaka-stub');

const DIR = path.join(__dirname, '..', 'fixtures', 'hls50');
const STREAM = new Uint8Array(Buffer.concat(
    [0, 1, 2].map((i) => fs.readFileSync(path.join(DIR, `seg${i}.ts`)))));
const NOW = Date.parse('2026-12-31T20:00:00Z');
// Each chunk is 1 segment: its start (s) and its length (s). The cutter of the
// app has its own tests.
const CUTTER = `TsCutter = class {
  constructor(o) { this.o = o; this.mediaSecs = 0; this.tail = null; }
  push(b) {
    const s = JSON.parse(new TextDecoder().decode(b));
    if (s.error) { this.o.onError(s.error); return; }
    this.mediaSecs += s.duration;
    if (s.tail) { this.tail = s; return; }
    this.o.onSegment(this.make(s));
  }
  make(s) {
    return {data: new Uint8Array(s.bytes || 1000), start: s.start,
      duration: s.duration, discontinuity: !!s.discontinuity};
  }
  flush() {
    const t = this.tail;
    this.tail = null;
    if (t) this.o.onSegment(this.make(t));
  }
};`;
const json = (s) => new TextEncoder().encode(JSON.stringify(s));

/**
 * The app with an archive channel whose provider has no HLS archive.
 * @param {!Object=} opt `answer`: the answer of the server for a request.
 *     `cutter`: false for the cutter of the app.
 */
async function setup({answer, cutter = true} = {}) {
  const server = {requests: [], answer};
  const fetch = (url, opt = {}) => {
    if (!opt.signal || /player_api/.test(url))
      return Promise.reject(new Error('no network'));
    const r = {url, aborted: false, ctl: null, read: 0};
    r.send = (data) => r.ctl.enqueue(data);
    r.close = () => r.ctl.close();
    server.requests.push(r);
    const body = new ReadableStream(
        {start: (c) => r.ctl = c, pull: () => r.read++}, {highWaterMark: 0});
    opt.signal.addEventListener('abort', () => {
      r.aborted = true;
      try {
        r.ctl.error(new Error('aborted'));
      } catch (_) { /* closed */
      }
    });
    const a = server.answer ? server.answer(r) || {} : {};
    if (a.error) return Promise.reject(new Error(a.error));
    const status = a.status || 200;
    return Promise.resolve({
      ok: status < 400,
      status,
      url: a.url || url,
      headers: {get: (k) => (a.headers || {})[k] || null},
      body
    });
  };
  const app = loadApp({fetch, now: NOW});
  app.run(SHAKA);
  if (cutter) app.run(CUTTER);
  app.run(`_xt = {base: 'http://p', user: 'u', pass: 'p', u: 'u', pw: 'p',
      epgOffsetMin: 0, tz: 'UTC'};
    settings.bestVersion = false;
    currentPlaylistType = 'xtream';
    channels = [1, 2, 3].map(i => ({name: 'C' + i, streamId: i,
      url: 'http://p/live/u/p/' + i + '.m3u8', archive: 3, group: ''}));
    buildChannelIndexMap();
    currentFilteredChannels = channels;
    _catchupHlsFailed = true;`);
  app.server = server;
  app.last = () => server.requests[server.requests.length - 1];
  /**
   * Starts a catch-up of 30 min.
   * @param {number} at The start position (s).
   * @param {number=} late The seconds of the programme start after a minute.
   */
  app.catchup = async (at, late = 0, mins = 30) => {
    app.run(`startCatchup(0, {start: ${NOW} - 7200000 + ${late} * 1000,
      stop: ${NOW} - 7200000 + ${mins} * 60000, title: 'Film'}, ${at})`);
    await app.flush();
    return app.last();
  };
  /** Sends segments of 2 s: from and to are seconds of the media clock. */
  app.media = async (r, from, to, extra = {}) => {
    for (let t = from; t < to; t += 2)
      r.send(json({start: t, duration: 2, ...extra}));
    for (let i = 0; i < 20; i++) await app.flush();
  };
  app.buffered = (a, b) =>
      app.video.buffered = {length: 1, start: () => a, end: () => b};
  return app;
}
const stream = (app, k) => app.run(`_tsStream.${k}`);
const list = (app) => app.run('_tsStream._playlist()');

test('the URLs of .ts channels', async () => {
  const app = await setup();
  const raw = (u) => app.run(`isRawTsUrl('${u}')`);
  for (const u
           of ['http://x/a/b.ts', 'http://x/b.ts?token=1', 'https://x/b.TS#a',
               'http://x/play?id=1&output=ts', 'http://x/s?type=mpegts&a=1',
               'http://x:8080/user/pass/1234', 'http://x/live/user/pass/1234'])
    assert.strictEqual(raw(u), true, u);
  for (const u
           of ['http://x/a.m3u8', 'http://x/a.m3u8?f=b.ts', 'http://x/a.mpd',
               'http://x/movie.mp4', 'rtmp://x/a/b.ts', 'http://x/a/1234',
               'http://x/get?output=m3u8', 'http://x/a.tsx'])
    assert.strictEqual(raw(u), false, u);
});

test('a .ts channel of an M3U playlist plays in Shaka Player', async () => {
  const app = await setup({cutter: false});
  app.run(`_xt = null; currentPlaylistType = 'm3u';
      channels[0].url = 'http://tv/one.ts?t=1'; selectChannel(0)`);
  await app.flush();
  assert.strictEqual(app.last().url, 'http://tv/one.ts?t=1');
  app.last().send(STREAM);
  for (let i = 0; i < 10; i++) await app.flush();
  assert.match(app.run('loads[loads.length - 1].url'), /^iptvts:/);
  assert.strictEqual(app.run('liveEngineName()'), 'Shaka Player');
  assert.strictEqual(app.run('_shakaLoad.url'), 'http://tv/one.ts?t=1');
});

test('a .ts channel that fails plays on the native pipeline', async () => {
  const url = 'http://tv/one.ts';
  for (const a
           of [{headers: {'content-length': '5000'}},
               {headers: {'content-type': 'application/vnd.apple.mpegurl'}},
               {status: 404}]) {
    const app = await setup({answer: () => a});
    app.run(`channels[0].url = '${url}'; selectChannel(0)`);
    await app.flush();
    await app.tick(20);
    assert.strictEqual(app.video.src, url, JSON.stringify(a));
    assert.strictEqual(app.run('liveEngineName()'), 'native');
    // The next start does not try it again
    app.run('selectChannel(1)');
    await app.flush();
    const n = app.server.requests.length;
    app.run('selectChannel(0)');
    await app.flush();
    assert.strictEqual(app.server.requests.length, n);
    assert.strictEqual(app.video.src, url);
  }
});

test('a live server can give a very large length', async () => {
  const app = await setup(
      {answer: () => ({headers: {'content-length': '999999999999'}})});
  app.run(`channels[0].url = 'http://tv/one.ts'; selectChannel(0)`);
  await app.flush();
  await app.media(app.last(), 0, 10);
  assert.strictEqual(app.run('liveEngineName()'), 'Shaka Player');
});

test('slow .ts channels do not go to the native pipeline', async () => {
  const app = await setup();
  for (let i = 0; i < 3; i++) {
    app.run(`channels[${i}].url = 'http://tv/${i}.ts'; selectChannel(${i})`);
    await app.flush();
    await app.tick(6000);  // a tuner that starts slowly
    for (let t = 0; t < 8; t += 2) {
      await app.media(app.last(), t, t + 2);
      await app.tick(2000);
    }
    assert.strictEqual(app.run('liveEngineName()'), 'Shaka Player', `${i}`);
  }
});

test('the setting and hls.js keep .ts channels native', async () => {
  const app = await setup();
  app.run(`channels[0].url = 'http://tv/one.ts';
      settings.xtreamStream = 'hls'; selectChannel(0)`);
  await app.flush();
  assert.strictEqual(app.video.src, 'http://tv/one.ts');
  app.run(`settings.xtreamStream = 'ts'; settings.liveEngine = 'hls';
      selectChannel(1); selectChannel(0)`);
  await app.flush();
  assert.strictEqual(app.video.src, 'http://tv/one.ts');
  assert.strictEqual(app.server.requests.length, 0);
});

test('a .ts archive starts at its position in the programme', async () => {
  const app = await setup();
  const r = await app.catchup(130);
  assert.strictEqual(r.url, 'http://p/timeshift/u/p/28/2026-12-31:18-02/1.ts');
  // The position before the media came
  assert.strictEqual(app.run('catchupPos()'), 130);
  await app.media(r, 5000, 5040);
  assert.strictEqual(app.run('loads[loads.length - 1].start'), 0);
  assert.strictEqual(stream(app, 'base'), 130);
  assert.strictEqual(stream(app, 'end'), 160);
  app.video.currentTime = 4;
  assert.strictEqual(app.run('catchupPos()'), 134);
  app.run('updateLiveOsd()');
  assert.strictEqual(app.els.vodTimePos.textContent, '2:14');
  assert.strictEqual(app.els.vodTimeRem.textContent, '−27:46');
});

test('a programme that does not start at a full minute', async () => {
  const app = await setup();
  const r = await app.catchup(0, 30);
  assert.strictEqual(r.url, 'http://p/timeshift/u/p/30/2026-12-31:18-00/1.ts');
  await app.media(r, 0, 60);
  assert.strictEqual(stream(app, 'base'), 0);
});

test('a slow link starts before the target', async () => {
  const app = await setup();
  const r = await app.catchup(50);
  await app.media(r, 0, 4);
  await app.tick(3500);
  await app.media(r, 4, 14);
  assert.strictEqual(stream(app, 'base'), 4);
  assert.strictEqual(app.run('catchupPos()'), 4);
});

test('seeks: in the buffer, and with 1 new connection', async () => {
  const app = await setup();
  const r = await app.catchup(130);
  await app.media(r, 120, 200);
  app.buffered(0, 40);
  app.video.currentTime = 20;
  app.run('playerStep(1)');
  assert.strictEqual(app.video.currentTime, 30);
  app.video.seeking = false;
  // The media is in the memory of the app
  app.run('catchupSeek(190)');
  assert.strictEqual(app.video.currentTime, 60);
  assert.strictEqual(app.server.requests.length, 1);
  // 3 steps back out of the buffer
  app.video.currentTime = 5;
  for (let i = 0; i < 3; i++) app.run('playerStep(-1)');
  assert.strictEqual(app.run('catchupPos()'), 105);
  await app.tick(1000);
  assert.strictEqual(app.server.requests.length, 2);
  assert.strictEqual(r.aborted, true);
  assert.match(app.last().url, /\/29\/2026-12-31:18-01\/1\.ts$/);
  assert.strictEqual(app.run('catchupPos()'), 105);
  await app.media(app.last(), 60, 120);
  assert.strictEqual(stream(app, 'base'), 104);
  // A long hold to the right
  app.run('catchupSeek(1200)');
  await app.tick(1000);
  assert.match(app.last().url, /\/10\/2026-12-31:18-20\/1\.ts$/);
  assert.strictEqual(app.server.requests.length, 3);
});

test('a seek to media that comes soon keeps the connection', async () => {
  const app = await setup();
  const r = await app.catchup(0);
  await app.media(r, 0, 70);
  app.buffered(0, 70);
  app.video.currentTime = 65;
  app.run('catchupSeek(75)');
  await app.tick(1000);
  assert.strictEqual(app.run('catchupPos()'), 75);
  assert.strictEqual(app.video.currentTime, 65);
  await app.media(r, 70, 80);
  await app.tick(300);
  assert.strictEqual(app.server.requests.length, 1);
  assert.strictEqual(app.video.currentTime, 75);
  assert.strictEqual(app.run('catchup.moveTo'), -1);
});

test('a connection that closes too early continues', async () => {
  const app = await setup();
  const r = await app.catchup(0);
  await app.media(r, 0, 150);
  r.close();
  for (let i = 0; i < 5; i++) await app.flush();
  assert.strictEqual(app.server.requests.length, 2);
  assert.match(app.last().url, /\/28\/2026-12-31:18-02\/1\.ts$/);
  // The same clock: the media from 120 to 150 comes again
  await app.media(app.last(), 120, 160);
  assert.strictEqual(stream(app, 'end'), 160);
  // A new clock: the position removes the media
  app.last().close();
  for (let i = 0; i < 5; i++) await app.flush();
  await app.media(app.last(), 9000, 9050);
  assert.strictEqual(stream(app, 'end'), 170);
  assert.strictEqual((list(app).match(/DISCONTINUITY$/gm) || []).length, 1);
  assert.strictEqual(stream(app, 'base'), 0);
});

test('the end of the programme ends the playlist', async () => {
  const app = await setup();
  const r = await app.catchup(1700);
  await app.media(r, 1680, 1796);
  await app.media(r, 1796, 1798, {tail: true});
  r.close();
  for (let i = 0; i < 5; i++) await app.flush();
  assert.match(list(app), /#EXT-X-ENDLIST\n$/);
  assert.strictEqual(stream(app, 'end'), 1798);
  app.video.pause();  // the watchdog
  await app.tick(60000);
  assert.strictEqual(app.server.requests.length, 1);
  app.run('renderPlayerButtons = () => {}');  // no real DOM
  app.video.dispatchEvent({type: 'ended'});
  await app.flush();
  assert.strictEqual(app.run('catchup'), null);
});

test('an archive that is shorter than the programme ends', async () => {
  const app = await setup();
  const r = await app.catchup(0);
  await app.media(r, 0, 100);
  app.server.answer = () => ({status: 404});
  app.video.pause();
  r.close();
  await app.tick(30000);
  assert.strictEqual(stream(app, 'finished'), true);
  assert.match(list(app), /ENDLIST/);
});

test('the download waits when much media waits', async () => {
  const app = await setup();
  const r = await app.catchup(0);
  await app.media(r, 0, 4);
  for (let t = 4; t < 84; t += 2)
    r.send(json({start: t, duration: 2, bytes: 2e6}));
  for (let i = 0; i < 30; i++) await app.flush();
  const end = stream(app, 'end');
  assert.ok(end > 20 && end < 40, `end ${end}`);
  app.video.pause();
  await app.tick(60000);  // not a stall
  assert.strictEqual(app.server.requests.length, 1);
  assert.strictEqual(r.aborted, false);
  assert.strictEqual(stream(app, 'end'), end);
  for (let i = 0; i < 12; i++) app.run(`_tsStream.segment(${i})`);
  for (let i = 0; i < 30; i++) await app.flush();
  assert.ok(stream(app, 'end') > end);
});

test('a hidden app closes the archive, and continues', async () => {
  const app = await setup();
  const show = async (on) => {
    app.document.hidden = !on;
    app.document.dispatchEvent({type: 'visibilitychange'});
    await app.flush();
  };
  const r = await app.catchup(0);
  await app.media(r, 0, 130);
  await show(false);
  assert.strictEqual(r.aborted, true);
  await app.tick(600000);
  await show(true);
  assert.strictEqual(app.server.requests.length, 2);
  assert.match(app.last().url, /18-02\/1\.ts$/);
  await app.media(app.last(), 120, 140);
  assert.strictEqual(stream(app, 'end'), 140);
});

test('an archive that fails plays on the native pipeline', async () => {
  const app = await setup();
  const r = await app.catchup(130);
  r.send(json({error: 'codec'}));
  await app.flush();
  await app.tick(10);
  assert.match(app.video.src, /\/30\/2026-12-31:18-00\/1\.ts$/);
  app.video.readyState = 1;
  app.video.dispatchEvent({type: 'loadedmetadata'});
  assert.strictEqual(app.video.currentTime, 130);
  assert.strictEqual(app.run('catchupPos()'), 130);
  // The next program of the channel plays there immediately
  const n = app.server.requests.length;
  await app.catchup(0);
  assert.strictEqual(app.server.requests.length, n);
});

test('a programme that is not in the archive', async () => {
  const app = await setup({answer: () => ({status: 404})});
  await app.catchup(130);
  await app.tick(10);
  assert.match(app.video.src, /18-00\/1\.ts$/);
  app.server.answer = null;
  const n = app.server.requests.length;
  await app.catchup(0);
  assert.strictEqual(app.server.requests.length, n + 1);
});

test('a provider that still counts the previous connection', async () => {
  let n = 0;
  const app = await setup({answer: () => n++ < 3 ? {status: 403} : {}});
  await app.catchup(130);
  await app.tick(8000);
  assert.strictEqual(app.server.requests.length, 4);
  await app.media(app.last(), 120, 150);
  assert.strictEqual(stream(app, 'base'), 130);
});

test('the Reload button keeps the position of an archive', async () => {
  const app = await setup();
  const r = await app.catchup(130);
  await app.media(r, 120, 200);
  app.video.currentTime = 40;
  app.run('reloadStream()');
  await app.flush();
  assert.match(app.last().url, /18-02\/1\.ts$/);
  assert.strictEqual(app.run('catchupPos()'), 170);
  await app.media(app.last(), 120, 200);
  assert.strictEqual(stream(app, 'base'), 170);
});

test('a catch-up as HLS that fails changes to the .ts archive', async () => {
  const app = await setup();
  app.run('_catchupHlsFailed = false');
  app.run(`startCatchup(0, {start: ${NOW} - 7200000,
      stop: ${NOW} - 5400000, title: 'Film'}, 130)`);
  await app.flush();
  assert.match(app.run('loads[loads.length - 1].url'), /\.m3u8$/);
  app.run(`_shakaPlayer.fire('error',
      new ShakaError(2, 1, 1001, 'http://p/x', 404, '', {}, 0))`);
  await app.flush();
  assert.match(app.last().url, /18-02\/1\.ts$/);
  await app.media(app.last(), 120, 160);
  assert.strictEqual(stream(app, 'base'), 130);
  assert.strictEqual(app.run('catchupExt()'), 'ts');
});

test('the archive tells nothing about the live channels', async () => {
  const app = await setup();
  const r = await app.catchup(0);
  await app.media(r, 0, 20);
  assert.strictEqual(app.run(`tsProvider('http://p/x').played`), false);
});

runTests();

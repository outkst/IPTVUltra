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
  constructor(o) { this.o = o; this.mediaSecs = 0; this.tail = null;
    this.languages = new Set(); this.subtitles = false; }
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
  // The native pipeline opens the full minute and does not seek
  assert.match(app.video.src, /\/28\/2026-12-31:18-02\/1\.ts$/);
  app.video.readyState = 1;
  app.video.dispatchEvent({type: 'loadedmetadata'});
  assert.strictEqual(app.video.currentTime, 0);
  app.video.currentTime = 7;
  assert.strictEqual(app.run('catchupPos()'), 127);
  // The next program of the channel plays there immediately
  const n = app.server.requests.length;
  await app.catchup(0);
  assert.strictEqual(app.server.requests.length, n);
});

test('a programme that is not in the archive', async () => {
  const app = await setup({answer: () => ({status: 404})});
  await app.catchup(130);
  await app.tick(10);
  assert.match(app.video.src, /18-02\/1\.ts$/);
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

test('a jump to the end of an archive that is too short', async () => {
  // The programme has 1800 s, and the archive has 1774 s
  const app = await setup();
  await app.catchup(1799);
  app.run('stopStallWatchdog()');
  for (let i = 0; i < 4; i++) {
    assert.strictEqual(app.server.requests.length, i + 1);
    await app.media(app.last(), 1740, 1774);
    app.last().close();
    for (let k = 0; k < 5; k++) await app.flush();
    if (i < 3) await app.tick([1000, 2000, 4000][i]);
  }
  assert.strictEqual(stream(app, 'finished'), true);
  assert.strictEqual(stream(app, 'base'), 1764);
  assert.strictEqual(stream(app, 'end'), 1774);
});

test('answers with no data do not end the programme early', async () => {
  const app = await setup();
  const r = await app.catchup(0);
  await app.media(r, 0, 150);
  app.video.pause();
  let n = 0;
  app.server.answer = (q) => {
    if (n++ < 2) setImmediate(() => q.close());
  };
  r.close();
  await app.tick(6000);
  assert.strictEqual(stream(app, 'finished'), false);
  await app.media(app.last(), 120, 180);
  assert.strictEqual(stream(app, 'end'), 180);
});

test('a network error after the last media is the end', async () => {
  const app = await setup();
  const r = await app.catchup(1700);
  await app.media(r, 1680, 1794);
  r.ctl.error(new Error('wrong length'));
  for (let i = 0; i < 5; i++) await app.flush();
  assert.strictEqual(stream(app, 'finished'), true);
  assert.strictEqual(app.server.requests.length, 1);
});

test('a step to just before the buffer stays in the buffer', async () => {
  const app = await setup();
  const r = await app.catchup(0);
  await app.media(r, 0, 60);
  app.buffered(12, 60);
  app.video.currentTime = 22;
  app.run('catchupSeek(11.7)');
  assert.strictEqual(app.video.currentTime, 12.05);
});

test('a new seek replaces a seek that waits', async () => {
  const app = await setup();
  const r = await app.catchup(130);
  app.run('playerStep(1); playerStep(1)');
  assert.strictEqual(app.run('catchupPos()'), 150);
  await app.media(r, 120, 200);  // the load ends
  app.buffered(0, 70);
  assert.strictEqual(app.run('catchupPos()'), 150);
  app.run('playerStep(1)');
  await app.tick(1000);
  assert.strictEqual(app.run('catchupPos()'), 160);
  assert.strictEqual(app.server.requests.length, 2);
});

test('the correction of the guide changes during a catch-up', async () => {
  const app = await setup();
  await app.catchup(0);
  app.run('epgUnshiftTime = (ms) => ms - 3600000; catchupSeek(600)');
  await app.tick(1000);
  assert.match(app.last().url, /18-10\/1\.ts$/);
});

test('the setting changes while a seek waits', async () => {
  const app = await setup();
  const r = await app.catchup(130);
  await app.media(r, 120, 200);
  app.run(`catchupSeek(900); settings.xtreamStream = 'hls'; reloadStream()`);
  await app.flush();
  assert.strictEqual(app.run('catchup.moveTo'), -1);
  assert.strictEqual(app.run('catchup.seekTo'), 900);
  const n = app.server.requests.length;
  await app.tick(1000);
  assert.strictEqual(app.server.requests.length, n);
});

test('the first segments stay until Shaka Player starts', async () => {
  const app = await setup();
  app.run('holdLoad = true');
  const r = await app.catchup(0);
  for (let t = 0; t < 20; t += 2)
    r.send(json({start: t, duration: 2, bytes: 2e6}));
  for (let i = 0; i < 30; i++) await app.flush();
  app.run(`var s = new TsArchiveStream('http://p/a.ts',
      () => ({url: 'http://p/a.ts', from: 0}), 1800, 0, () => {}, () => true);
    for (let i = 0; i < 10; i++) s._add({data: new Uint8Array(2e6),
      start: i * 2, duration: 2, discontinuity: false});`);
  assert.ok(app.run('s.segment(7)'));
  assert.ok(app.run('s.segment(0)'));
  app.run('s.loaded()');
  assert.strictEqual(app.run('s.segment(0) === null'), false);
  // Then the old segments go away
  app.run('for (let i = 1; i < 10; i++) s.segment(i)');
  assert.strictEqual(app.run('s.segment(0) === null'), true);
});

test('1 decode error opens the archive again', async () => {
  const app = await setup();
  const r = await app.catchup(130);
  await app.media(r, 120, 200);
  app.video.currentTime = 40;
  app.run('ShakaError.Code.VIDEO_ERROR = 3016');
  const fail = async () => {
    app.run(`_shakaPlayer.fire('error', new ShakaError(2, 3, 3016))`);
    await app.flush();
  };
  await fail();
  assert.strictEqual(app.run('catchupPos()'), 170);
  assert.strictEqual(app.server.requests.length, 2);
  await app.media(app.last(), 120, 200);
  await fail();
  assert.match(app.video.src, /1\.ts$/);
});

test(
    'a start that is not at a full minute, on the native pipeline',
    async () => {
      const app = await setup();
      const r = await app.catchup(100, 40);
      r.send(json({error: 'codec'}));
      await app.flush();
      await app.tick(10);
      app.video.readyState = 1;
      app.video.dispatchEvent({type: 'loadedmetadata'});
      assert.match(app.video.src, /18-02\/1\.ts$/);
      assert.strictEqual(app.run('catchupPos()'), 80);
    });

test('Shaka Player starts during a .ts catch-up with hls.js', async () => {
  const app = await setup();
  app.run(`settings.liveEngine = 'hls'`);
  await app.catchup(600);
  assert.match(app.video.src, /1\.ts$/);
  app.video.readyState = 1;
  app.video.dispatchEvent({type: 'loadedmetadata'});
  app.run(`var lib = shaka; shaka = undefined; settings.liveEngine = 'shaka';
      loadShakaScript = () => Promise.resolve(true); reloadStream();
      shaka = lib`);
  await app.flush();
  await app.media(app.last(), 600, 640);
  app.video.dispatchEvent({type: 'loadedmetadata'});
  assert.strictEqual(app.video.currentTime, 0);
  assert.strictEqual(app.run('catchupPos()'), 600);
});

test('a tuner with its first data after 9 s plays', async () => {
  const app = await setup();
  app.run(`channels[0].url = 'http://tv/one.ts'; selectChannel(0)`);
  await app.flush();
  await app.tick(9000);
  assert.strictEqual(app.server.requests.length, 1);
  await app.media(app.last(), 0, 10);
  assert.strictEqual(app.run('liveEngineName()'), 'Shaka Player');
});

test('a .ts channel with far key frames goes to native 1 time', async () => {
  const app = await setup();
  app.run(`channels[0].url = 'http://tv/one.ts'; selectChannel(0)`);
  await app.flush();
  await app.media(app.last(), 0, 5, {tail: true});
  await app.tick(4900);  // the next key frame can come soon
  assert.strictEqual(app.server.requests.length, 1);
  await app.tick(200);
  await app.media(app.last(), 5, 6, {tail: true});
  await app.tick(10);
  assert.strictEqual(app.video.src, 'http://tv/one.ts');
  await app.tick(3600000);
  app.run('reloadStream()');
  await app.flush();
  assert.strictEqual(app.server.requests.length, 1);
  assert.strictEqual(app.run(`tsProvider('http://tv/one.ts').bad`), 0);
});

test('a .ts channel tries again after a temporary HTTP 404', async () => {
  let n = 0;
  const app = await setup({answer: () => n++ ? {} : {status: 404}});
  app.run(`channels[0].url = 'http://tv/one.ts'; selectChannel(0)`);
  await app.flush();
  await app.tick(10);
  assert.strictEqual(app.run('liveEngineName()'), 'native');
  app.run('stopStallWatchdog()');
  await app.tick(600000);
  app.run('reloadStream()');
  await app.flush();
  await app.media(app.last(), 0, 10);
  assert.strictEqual(app.run('liveEngineName()'), 'Shaka Player');
});

test('a .ts file with no length does not play again and again', async () => {
  const app = await setup();
  app.run(`channels[0].url = 'http://tv/one.ts'; selectChannel(0)`);
  await app.flush();
  await app.media(app.last(), 10, 210);
  app.last().close();
  await app.flush();
  await app.tick(1100);
  await app.media(app.last(), 10, 20);
  await app.tick(10);
  assert.strictEqual(app.video.src, 'http://tv/one.ts');
  assert.strictEqual(app.server.requests.length, 2);
});

test('the native pipeline gets time after a closed stream', async () => {
  const app = await setup();
  app.run(`channels[0].url = 'http://tv/one.ts'; selectChannel(0)`);
  await app.flush();
  app.last().send(json({error: 'codec'}));
  await app.flush();
  await app.tick(10);
  const fail = () => {
    app.video.error = {code: 4};
    app.video.dispatchEvent({type: 'error'});
  };
  for (let i = 0; i < 7; i++) {
    fail();
    await app.tick(2600);
  }
  assert.ok(app.run('_reloadAttempts') < 2);
});

test('a live relay with the same clock in each connection', async () => {
  const app = await setup();
  app.run(`channels[0].url = 'http://tv/one.ts'; selectChannel(0)`);
  await app.flush();
  await app.media(app.last(), 10, 210);
  app.last().close();
  await app.flush();
  await app.tick(1100);
  await app.media(app.last(), 10, 20, {bytes: 1200});
  assert.strictEqual(app.run('liveEngineName()'), 'Shaka Player');
});

test('a busy provider gets time before a .ts channel is native', async () => {
  let n = 0;
  const app = await setup({answer: () => n++ < 3 ? {status: 403} : {}});
  app.run(`channels[0].url = 'http://tv/one.ts'; selectChannel(0)`);
  await app.flush();
  await app.tick(4500);
  assert.strictEqual(app.server.requests.length, 4);
  await app.media(app.last(), 0, 10);
  assert.strictEqual(app.run('liveEngineName()'), 'Shaka Player');
  assert.strictEqual(app.run(`tsProvider('http://tv/').bad`), 0);
});

test('an archive that stops before the programme end', async () => {
  const app = await setup();
  const r = await app.catchup(0);
  await app.media(r, 0, 150);
  app.video.pause();
  r.close();
  for (let i = 0; i < 2; i++) {
    for (let k = 0; k < 5; k++) await app.flush();
    await app.tick(i ? 1000 : 10);
    await app.media(app.last(), 120, 150);
    app.last().close();
  }
  for (let k = 0; k < 5; k++) await app.flush();
  assert.strictEqual(stream(app, 'finished'), true);
  assert.strictEqual(app.server.requests.length, 3);
});

test('2 steps to media that comes soon keep the connection', async () => {
  const app = await setup();
  const r = await app.catchup(0);
  await app.media(r, 0, 70);
  app.buffered(0, 70);
  app.video.currentTime = 65;
  app.run('playerStep(1); playerStep(1)');
  assert.strictEqual(app.run('catchupPos()'), 85);
  await app.tick(1000);
  await app.media(r, 70, 90);
  await app.tick(300);
  assert.strictEqual(app.video.currentTime, 85);
  assert.strictEqual(app.server.requests.length, 1);
});

test('reloads on the native pipeline keep the position', async () => {
  const app = await setup({answer: () => ({status: 404})});
  await app.catchup(100, 40);
  for (let i = 0; i < 3; i++) {
    await app.tick(10);
    app.video.readyState = 1;
    app.video.dispatchEvent({type: 'loadedmetadata'});
    assert.strictEqual(app.run('catchupPos()'), 80);
    app.run('reloadStream()');
    await app.flush();
  }
});

test('a hidden app does not open the archive for a seek', async () => {
  const app = await setup();
  const r = await app.catchup(0);
  await app.media(r, 0, 20);
  app.run('catchupSeek(900)');
  app.document.hidden = true;
  app.document.dispatchEvent({type: 'visibilitychange'});
  await app.tick(5000);
  assert.strictEqual(app.server.requests.length, 1);
});

test('a new seek replaces a seek that waits for its media', async () => {
  const app = await setup();
  const r = await app.catchup(0);
  await app.media(r, 0, 70);
  app.buffered(0, 70);
  app.video.currentTime = 65;
  app.run('playerStep(1)');
  await app.tick(300);
  app.run('playerStep(-1)');
  await app.tick(1000);
  app.video.currentTime = 69;
  assert.strictEqual(app.run('catchupPos()'), 69);
});

test('the media clock starts again in each answer', async () => {
  const app = await setup();
  const r = await app.catchup(0);
  await app.media(r, 0, 70);
  app.video.pause();
  r.close();
  for (let i = 0; i < 5; i++) await app.flush();
  assert.match(app.last().url, /18-01/);
  await app.media(app.last(), 0, 30);  // the positions 60 to 90
  assert.strictEqual(stream(app, 'end'), 90);
});

test('the native pipeline stays after the archive failed', async () => {
  const app = await setup({answer: (q) => setImmediate(() => q.close())});
  await app.catchup(100);
  await app.tick(20000);
  assert.match(app.video.src, /1\.ts$/);
  const n = app.server.requests.length;
  for (let i = 0; i < 5; i++) {  // the provider is busy
    app.video.error = {code: 4};
    app.video.dispatchEvent({type: 'error'});
    await app.tick(2600);
    assert.match(app.video.src, /1\.ts$/);
  }
  assert.strictEqual(app.server.requests.length, n);
  app.run('reloadStream()');  // the Reload button tries the archive again
  await app.flush();
  assert.strictEqual(app.server.requests.length, n + 1);
});

test('the full length of an archive is open for seeks', async () => {
  const app = await setup();
  const r = await app.catchup(0);
  await app.media(r, 0, 20);
  assert.strictEqual(
      app.run('clocks.length === 1 && clocks[0] > 3600000'), true);
  const c = app.run('configs.find(x => x.streaming && x.manifest)');
  assert.strictEqual(c.manifest.availabilityWindowOverride, Infinity);
  assert.strictEqual(c.streaming.allowMediaSourceRecoveries, false);
  // The media came, but Shaka Player does not permit its last second yet
  app.video.seekable = {length: 1, start: () => 0, end: () => 12};
  app.video.currentTime = 5;
  app.run('catchupSeek(15)');
  assert.strictEqual(app.video.currentTime, 5);
  app.video.seekable = {length: 1, start: () => 0, end: () => 19};
  await app.tick(300);
  assert.strictEqual(app.video.currentTime, 15);
});

// ----- The end of a rewind -----
/** A rewind of 40 min on the channel 1: its program started 60 min ago. */
async function rewind(opt = {}) {
  const app = await setup(opt);
  app.run(`renderPlayerButtons = () => {};
    channels[0].tvgId = 'a';
    epgData.set('a', [
      {start: ${NOW} - 7200000, stop: ${NOW} - 3600000, title: 'Before'},
      {start: ${NOW} - 3600000, stop: ${NOW} + 3600000, title: 'Match'},
      {start: ${NOW} + 3600000, stop: ${NOW} + 7200000, title: 'After'}]);
    _catchupHlsFailed = ${!opt.hls};
    selectChannel(0); stopStallWatchdog()`);
  await app.flush();
  // The load of the archive waits after a quick change
  app.load = async () => {
    for (let i = 0; i < 10; i++) await app.flush();
    await app.tick(400);
    for (let i = 0; i < 10; i++) await app.flush();
  };
  app.to = async (min) => {
    app.run(`rewindIntoArchive(${NOW} - ${min} * 60000); stopStallWatchdog()`);
    await app.load();
  };
  /** The .ts archive plays for `secs`, and its media comes in time. */
  app.playTs = async (secs) => {
    const r = app.last();
    for (let t = 20; t < 20 + secs; t += 2) {
      r.send(json({start: t, duration: 2}));
      for (let i = 0; i < 3; i++) await app.flush();
      await app.tick(2000);
      app.video.currentTime += 2;
    }
  };
  /** The archive ends, `secs` of media later. */
  app.end = async (secs) => {
    await app.tick(secs * 1000);
    app.video.currentTime += secs;
    app.video.readyState = 4;
    app.video.dispatchEvent({type: 'ended'});
    app.run('stopStallWatchdog()');
    await app.load();
  };
  return app;
}
const prog = (app) => app.run(
    'catchup && [catchup.prog.title, (catchup.prog.stop - Date.now()) / 1000]');

test('a rewind into a program that is on continues at its end', async () => {
  const app = await rewind();
  await app.to(40);
  assert.match(app.last().url, /\/40\/2026-12-31:19-20\/1\.ts$/);
  await app.media(app.last(), 0, 20);
  app.run('var opened = 0; enterLivePlayer = showVodOsd = () => opened++');
  await app.playTs(2380);
  await app.end(20);  // it is 20:40, and the picture is at 20:00
  assert.strictEqual(prog(app)[0], 'Match');
  assert.ok(Math.abs(prog(app)[1]) < 1);  // the part until now
  assert.match(app.last().url, /\/4[01]\/2026-12-31:20-00\/1\.ts$/);
  assert.strictEqual(app.run('catchupPos()'), 3600);
  assert.strictEqual(app.run('opened'), 0);  // the banner stays closed
  // Back to live goes to the channel that played
  app.run('catchupBackToLive()');
  await app.load();
  assert.strictEqual(app.run('catchup'), null);
  assert.strictEqual(app.run('currentChannelIndex'), 0);
});

test('a rewind continues in the next program', async () => {
  const app = await rewind();
  await app.to(70);  // the last 10 min of the program before
  assert.match(app.last().url, /\/10\/2026-12-31:18-50\/1\.ts$/);
  await app.media(app.last(), 0, 20);
  await app.playTs(580);
  await app.end(12);  // the last 8 s are not in the archive
  assert.strictEqual(prog(app)[0], 'Match');
  assert.match(app.last().url, /2026-12-31:19-00\/1\.ts$/);
  assert.strictEqual(app.run('catchupPos()'), 0);
});

test('a channel that Shaka Player cannot play rewinds native', async () => {
  const app = await rewind({hls: true});
  app.run('_hlsBroken.add(channels[0].url)');
  const loads = app.run('loads.length');
  await app.to(40);
  assert.strictEqual(app.run('loads.length'), loads);
  assert.match(app.video.src, /2026-12-31:19-20\/1\.ts$/);
  // A step before the metadata counts, and quick steps open 1 connection
  assert.strictEqual(app.run('catchupPos()'), 1200);
  app.run('catchupSeek(catchupPos() - 10)');
  app.run('catchupSeek(catchupPos() - 10)');
  assert.strictEqual(app.run('catchupPos()'), 1180);
  await app.load();
  assert.match(app.video.src, /2026-12-31:19-19\/1\.ts$/);
  app.video.readyState = 1;
  app.video.currentTime = 20;
  assert.strictEqual(app.run('catchupPos()'), 1160);
  // A step forward goes to the next minute, not back to the start of this one
  app.run('catchupSeek(catchupPos() + 10)');
  await app.load();
  assert.match(app.video.src, /2026-12-31:19-20\/1\.ts$/);
  assert.strictEqual(app.run('catchupPos()'), 1200);
  assert.strictEqual(app.run('_seekRange().end'), 3600);
  // After the last full minute, the video plays on
  app.video.readyState = 1;
  app.video.currentTime = 2380;
  app.run('catchupSeek(3590)');
  await app.load();
  assert.match(app.video.src, /2026-12-31:19-20\/1\.ts$/);
  assert.strictEqual(app.run('catchupPos()'), 3580);
  app.run('reloadStream()');
  await app.load();
  assert.strictEqual(app.run('loads.length'), loads);
});

test('a native step near live waits for the recording', async () => {
  const app = await rewind({hls: true});
  app.run('_hlsBroken.add(channels[0].url)');
  await app.to(40);
  app.video.readyState = 1;
  app.video.currentTime = 30;
  app.run('_reloadAttempts = 3');
  app.run('catchupSeek(catchup.dur - 1)');
  await app.load();
  // A new position gets all the automatic reloads
  assert.strictEqual(app.run('_reloadAttempts'), 0);
  assert.strictEqual(app.run('catchup.played'), false);
  app.video.readyState = 0;
  app.video.currentTime = 0;
  assert.strictEqual(app.run('catchupTooNew()'), true);
  assert.strictEqual(app.run('catchupGivesUp()'), true);
  assert.notStrictEqual(app.run('catchup'), null);
  // A program from the guide goes to live
  app.run('catchupStopGrowing(catchup); catchup.follow = false');
  assert.strictEqual(app.run('catchupGivesUp()'), true);
  assert.strictEqual(app.run('catchup'), null);
});

test('a step after the end does not play the same file again', async () => {
  const app = await rewind({hls: true});
  app.run('_hlsBroken.add(channels[0].url)');
  await app.to(40);
  app.video.readyState = 1;
  app.video.currentTime = 60;
  app.run('catchup.growing = true');
  let plays = 0;
  const play = app.video.play;
  app.video.play = () => {
    plays++;
    return play.call(app.video);
  };
  app.video.ended = true;
  app.run('_seekToPos(catchupPos() - 10); _playAfterSeek()');
  assert.strictEqual(plays, 0);
  app.video.ended = false;
  await app.load();
  assert.ok(plays > 0);
});

test(
    'native steps: pause, an error retry, and steps back to the start',
    async () => {
      const app = await rewind({hls: true});
      app.run('_hlsBroken.add(channels[0].url)');
      await app.to(40);
      app.run('stopStallWatchdog()');
      app.video.readyState = 4;
      app.video.currentTime = 50;
      const src = app.video.src;
      // The steps end where they started
      app.run('catchupSeek(catchupPos() + 10)');
      app.run('catchupSeek(catchupPos() - 10)');
      await app.tick(1000);
      assert.strictEqual(app.video.src, src);
      assert.strictEqual(app.run('catchupPos()'), 1250);
      // Pause before the archive opens: it opens after Play
      app.run('catchupSeek(catchupPos() - 60)');
      app.run('videoPlayer.pause()');
      await app.tick(1000);
      assert.strictEqual(app.video.src, src);
      assert.strictEqual(app.video.paused, true);
      app.run('videoPlayer.play()');
      await app.tick(1000);
      assert.match(app.video.src, /2026-12-31:19-19\/1\.ts$/);
      // A step replaces the retry that waits
      app.video.error = {code: 2};
      app.video.dispatchEvent({type: 'error'});
      assert.strictEqual(app.run('!!_errRetryTimer'), true);
      app.run('catchupSeek(600)');
      await app.tick(500);
      assert.strictEqual(app.run('!!_errRetryTimer'), false);
      // The old connection can still count: the error costs no reload
      app.video.dispatchEvent({type: 'error'});
      assert.strictEqual(app.run('_reloadAttempts'), 0);
    });

test(
    'a native archive that stops at the same position gives the error',
    async () => {
      const app = await rewind({hls: true});
      app.run('_hlsBroken.add(channels[0].url)');
      await app.to(40);
      app.video.readyState = 4;
      app.video.currentTime = 50;
      app.run('_reloadAttempts = 2; reloadStream(true)');
      assert.strictEqual(app.run('catchup.failAt'), 1250);
      app.run('startStallWatchdog()');
      app.video.readyState = 4;
      const play = async to => {
        for (let t = app.video.currentTime + 2; t <= to; t += 2) {
          app.video.currentTime = t;
          await app.tick(2000);
        }
      };
      app.video.currentTime = 0;
      await play(48);
      assert.strictEqual(app.run('_reloadAttempts'), 2);
      await play(56);
      assert.strictEqual(app.run('_reloadAttempts'), 0);
    });

/**
 * The native pipeline with an archive that is `lag` s behind live: a
 * connection gives the media that the archive had when it opened. Then the
 * video stops with no event.
 */
async function lagged(lag, stop = Infinity) {
  const app = await rewind({hls: true});
  app.run('_hlsBroken.add(channels[0].url)');
  const v = app.video, now = () => app.run('Date.now()');
  const src = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(v), 'src');
  let start = 0, end = 0, ready = 0;
  app.opens = [];  // how long before live each connection starts (s)
  app.worst = 0;   // the longest time with no movement and no notice (s)
  app.repeat = 0;  // the repeated media (s)
  let still = 0, far = 0;
  Object.defineProperty(v, 'src', {
    get() {
      return src.get.call(this);
    },
    set(url) {
      src.set.call(this, url);
      const m = url.match(/\/(\d+)\/(\d{4}-\d\d-\d\d):(\d\d)-(\d\d)\//);
      start = m ? Date.parse(`${m[2]}T${m[3]}:${m[4]}:00Z`) : 0;
      end = m ?
          Math.min(
              (Math.min(now() - lag * 1000, stop) - start) / 1000, m[1] * 60) :
          1e9;
      ready = now() + 2000;
      v.readyState = v.currentTime = 0;
      app.opens.push(m ? Math.round((now() - start) / 1000) : 'live');
    }
  });
  app.play = async secs => {
    for (let i = 0; i < secs * 2; i++) {
      await app.tick(500);
      if (now() >= ready && !v.readyState) {
        v.readyState = 4;
        v.dispatchEvent({type: 'loadedmetadata'});
        v.dispatchEvent({type: 'playing'});
      }
      const moves = v.readyState === 4 && !v.paused && v.currentTime < end;
      if (moves) {
        v.currentTime += 0.5;
        const at = start + v.currentTime * 1000;
        if (start && at <= far) app.repeat += 0.5;
        if (start) far = Math.max(far, at);
        v.dispatchEvent({type: 'timeupdate'});
      }
      const shown = !app.els.liveNotice.classList.contains('hidden');
      still = moves || shown || v.paused ? 0 : still + 0.5;
      app.worst = Math.max(app.worst, still);
    }
  };
  return app;
}

test(
    'a native rewind near live stops with a notice, not a frozen picture',
    async () => {
      for (const second of [1, 5, 35, 50]) {
        const app = await lagged(52);
        await app.tick(second * 1000);
        app.opens.length = 0;
        app.run('enterLivePlayer(); playerStep(-1)');
        await app.play(1200);
        // The first minute is in the archive, and it is not the newest
        assert.ok(app.opens[0] >= 70 && app.opens[0] <= 130, app.opens[0]);
        assert.ok(app.worst <= 8, app.worst);
        // Then the connections come each 3 minutes, and no media repeats
        const repeat = app.repeat;
        await app.play(1200);
        assert.strictEqual(app.repeat, repeat);
        assert.ok(app.opens.length <= 18, app.opens.join());
        assert.ok(app.run('!!catchup'));
      }
    });

test('a native rewind continues after the time where it started', async () => {
  const app = await lagged(52);
  await app.tick(5000);
  app.run('rewindIntoArchive(Date.now() - 600000)');
  await app.play(300);
  // Left: the URL still ends at the time of the rewind
  app.run('enterLivePlayer(); playerStep(-1)');
  await app.play(1500);
  assert.ok(app.worst <= 8, app.worst);
  assert.ok(app.run('!!catchup && catchup.follow'));
  assert.ok(app.opens[app.opens.length - 1] < 1000, app.opens.join());
  // A step far back forgets the tries of a wait near live
  app.run(
      'catchup.tries = catchup.triesBefore = 2;' +
      'catchupSeek(catchupPos() - 2400)');
  await app.play(2);
  assert.strictEqual(app.run('catchup.tries'), 0);
});

test(
    'a guide program on the native pipeline goes to live at its end',
    async () => {
      const app = await lagged(52);
      app.run(`startCatchup(0, {start: ${NOW} - 7200000,
         stop: ${NOW} - 7200000 + 600000, title: 'G'}, 0)`);
      await app.play(590);
      assert.ok(app.run('!!catchup'));
      await app.play(40);
      assert.strictEqual(app.run('catchup'), null);
      assert.strictEqual(app.repeat, 0);
    });

test(
    'a busy provider does not stop a native rewind at the next part',
    async () => {
      const app = await lagged(52);
      app.run('rewindIntoArchive(Date.now() - 1800000)');
      await app.play(20);
      app.run(
          'catchup.next = Math.ceil(Date.now() / 60000) * 60000' +
          ' - 1680000');
      const n = app.opens.length;
      let shown = false;
      while (app.opens.length === n) await app.play(1);
      // The provider refuses for 12 s
      for (let i = 0; i < 4; i++) {
        app.video.readyState = 0;
        app.video.error = {code: 4};
        app.video.dispatchEvent({type: 'error'});
        await app.tick(3000);
        shown = shown || !app.els.liveNotice.classList.contains('hidden');
      }
      app.video.error = null;
      await app.play(20);
      assert.strictEqual(shown, false);
      assert.ok(app.run('!!catchup && catchupPos() > catchup.from + 5'));
    });

test('a native rewind goes to live when the recording stops', async () => {
  const app = await lagged(52, NOW + 120000);
  await app.tick(35000);
  app.run('enterLivePlayer(); playerStep(-1)');
  await app.play(900);
  assert.strictEqual(app.opens[app.opens.length - 1], 'live');
  assert.strictEqual(app.run('catchup'), null);
});

test('steps and pause during the wait of a native rewind', async () => {
  const app = await lagged(52);
  await app.tick(11000);
  app.run('enterLivePlayer(); playerStep(-1)');
  await app.play(35);
  assert.strictEqual(app.run('catchup.growing'), true);
  // Right: the archive has no later minute, so the wait continues
  const n = app.opens.length;
  app.run('playerStep(1)');
  await app.play(1);
  assert.strictEqual(app.opens.length, n);
  assert.strictEqual(app.run('catchup.growing'), true);
  app.run('toggleLivePause()');
  await app.play(60);
  assert.strictEqual(app.opens.length, n);
  assert.strictEqual(app.video.paused, true);
  app.run('toggleLivePause()');
  await app.play(90);
  assert.ok(app.opens.length > n);
  assert.strictEqual(app.video.paused, false);
  // The program from the guide opens the archive again at a full minute
  const guide = await lagged(52);
  guide.run(`startCatchup(0, {start: Date.now() - 600000,
    stop: Date.now() + 1200000, title: 'G'}, 0)`);
  await guide.play(1300);
  assert.strictEqual(guide.repeat, 0);
  assert.ok(guide.worst <= 3, guide.worst);
  assert.ok(guide.opens.length >= 2);
});

test('a rewind continues as HLS and on the native pipeline', async () => {
  const hls = await rewind({hls: true});
  await hls.to(40);
  assert.match(hls.run('loads[loads.length - 1].url'), /19-00\/1\.m3u8$/);
  await hls.end(2400);
  const load = hls.run('loads[loads.length - 1]');
  assert.match(load.url, /\/10[01]\/2026-12-31:19-00\/1\.m3u8$/);
  assert.strictEqual(load.start, 3600);
  const native = await rewind();
  native.run(`settings.liveBuffer = 0`);
  await native.to(40);
  // Near the full minute: no second plays again
  await native.end(2396);
  assert.match(native.video.src, /\/40\/2026-12-31:20-00\/1\.ts$/);
  native.video.readyState = 1;
  native.video.dispatchEvent({type: 'loadedmetadata'});
  assert.strictEqual(native.video.currentTime, 0);
  assert.strictEqual(native.run('catchupPos()'), 3600);
});

test('a rewind waits for the recording, then it continues', async () => {
  const app = await rewind();
  await app.to(1);
  await app.media(app.last(), 0, 20);
  const n = app.server.requests.length;
  app.run('_tsStream._finish()');
  await app.end(20);  // the archive is 40 s behind live
  const at = app.run('catchup.prog.start + catchupPos() * 1000');
  const shown = () => !app.els.liveNotice.classList.contains('hidden');
  assert.strictEqual(app.run('catchup.growing'), true);
  assert.strictEqual(shown(), true);
  await app.tick(30000);
  assert.strictEqual(app.server.requests.length, n);  // no connection
  // Pause during the wait, and then Play
  app.run('toggleLivePause()');
  await app.tick(60000);
  assert.strictEqual(app.server.requests.length, n);
  app.run('toggleLivePause()');
  await app.tick(1000);
  await app.load();
  assert.strictEqual(app.server.requests.length, n + 1);
  assert.strictEqual(shown(), true);  // until the new media plays
  app.video.dispatchEvent({type: 'playing'});
  assert.strictEqual(
      Math.round(app.run('catchup.prog.start + catchupPos() * 1000') - at), 0);
  assert.strictEqual(shown(), false);
  assert.strictEqual(app.run('catchup.growing'), false);
});

test('a rewind that played shows an error, not the wait', async () => {
  const app = await rewind();
  app.run('settings.liveBuffer = 0');  // the native pipeline
  await app.to(3);
  app.video.readyState = 4;
  assert.strictEqual(app.run('catchupTooNew()'), true);
  app.video.dispatchEvent({type: 'playing'});
  app.video.currentTime = 20;
  assert.strictEqual(app.run('catchupTooNew()'), false);
  assert.strictEqual(app.els.liveNotice.classList.contains('hidden'), true);
});

test('the wait for the recording stops for a seek or live', async () => {
  for (const act
           of ['catchupSeek(catchupPos() - 5)', 'catchupBackToLive()',
               'selectChannel(1)', 'goToHomeScreen()']) {
    const app = await rewind();
    await app.to(1);
    await app.media(app.last(), 0, 20);
    app.run('_tsStream._finish()');
    await app.end(20);
    assert.strictEqual(app.run('catchup.growing'), true);
    const c = app.run('catchup');
    app.run(act);
    await app.load();
    app.run('stopStallWatchdog()');
    const n = app.server.requests.length;
    assert.strictEqual(
        app.els.liveNotice.classList.contains('hidden'), true, act);
    const same = app.run('catchup') === c;
    assert.strictEqual(same, /Seek/.test(act), act);
    app.video.pause();
    await app.tick(61000);
    assert.ok(!same || !c.growing, act);
    assert.strictEqual(
        app.server.requests.slice(n)
            .filter((r) => /timeshift/.test(r.url))
            .length,
        0, act);
  }
});

test('a rewind goes to live when the recording does not grow', async () => {
  const app = await rewind();
  app.run('settings.liveBuffer = 0');  // the native pipeline
  await app.to(3);
  app.video.currentTime = 20;
  const t = app.run('Date.now()');
  for (let i = 0; i < 12 && app.run('catchup'); i++) {
    await app.end(0);
    await app.tick(61000);
    await app.load();
    app.run('stopStallWatchdog()');
    if (app.run('catchup'))
      app.video.currentTime = app.run('catchup.from - catchup.base');
  }
  assert.strictEqual(app.run('catchup'), null);
  const min = (app.run('Date.now()') - t) / 60000;
  assert.ok(min > 5 && min < 9, String(min));
});

test('a rewind that is too new for the recording waits', async () => {
  const app = await rewind({hls: true});
  await app.to(1);
  app.video.paused = false;
  app.video.readyState = 1;
  app.video.currentTime = app.run('catchup.seekTo');  // no picture comes
  app.run('startStallWatchdog()');
  const at = app.run('catchup.prog.start + catchup.seekTo * 1000');
  for (let i = 0; i < 40 && !app.run('catchup.growing'); i++)
    await app.tick(1000);
  assert.strictEqual(app.run('catchup.growing'), true);
  // Keys during the wait do not count as tries
  app.run('onVodEnded(); onVodEnded()');
  assert.strictEqual(app.run('catchup.tries'), 1);
  await app.tick(60000);
  await app.load();
  assert.strictEqual(app.run('catchup.triesBefore'), 1);
  assert.strictEqual(
      Math.round(app.run('catchup.prog.start + catchup.seekTo * 1000') - at),
      0);
});

test('a program from the guide goes to live at its end', async () => {
  const app = await rewind();
  app.run(`startCatchup(0, epgData.get('a')[0]); stopStallWatchdog()`);
  await app.load();
  await app.media(app.last(), 0, 20);
  await app.end(3600);
  assert.strictEqual(app.run('catchup'), null);
});

test('the archive continues at the exact position', async () => {
  // The program started 30 s after a minute, and it stopped 2 min ago
  const app = await rewind({hls: true});
  const progs = (list) => app.run(`epgData.set('a', ${JSON.stringify(list)})`);
  const T = NOW - 3600000 + 30000;
  progs([
    {start: T, stop: NOW - 120000, title: 'Short'},
    {start: NOW - 120000, stop: NOW + 3600000, title: 'Next'}
  ]);
  await app.to(10);
  const load = () => app.run('loads[loads.length - 1]');
  // The URL starts at the minute, and it has the last minute of the program
  assert.match(load().url, /\/58\/2026-12-31:19-00\/1\.m3u8$/);
  assert.strictEqual(load().start, 3000);
  // The provider is late: its archive ended 40 s before the program
  await app.end(440);
  assert.strictEqual(prog(app)[0], 'Short');
  assert.strictEqual(load().start, 3440);
  // Now the last seconds come, and some seconds of the next program
  await app.end(50);
  assert.strictEqual(prog(app)[0], 'Next');
  assert.ok(Math.abs(app.run('catchup.from') - 10) < 1);
});

test('a rewind to the last seconds of a program continues', async () => {
  const app = await rewind({hls: true});
  await app.to(60.1);  // the last 6 s
  assert.strictEqual(prog(app)[0], 'Before');
  await app.end(6);
  assert.strictEqual(prog(app)[0], 'Match');
});

test('a time with no program stops at the next program', async () => {
  const app = await rewind({hls: true});
  app.run(`epgData.set('a', [{start: ${NOW} - 600000, stop: ${NOW} + 600000,
      title: 'Next'}])`);
  await app.to(20);
  assert.deepStrictEqual(Array.from(prog(app), Math.round), [NaN, -600]);
  await app.end(600);
  assert.strictEqual(prog(app)[0], 'Next');
});

test('a rewind that gets no media goes to live', async () => {
  for (const follow of [true, false]) {
    const app = await rewind();
    app.run('settings.liveBuffer = 0');
    if (follow)
      await app.to(40);
    else
      app.run(`startCatchup(0, epgData.get('a')[0]); stopStallWatchdog()`);
    for (let i = 0; i < 40 && app.run('catchup'); i++) {
      app.video.error = {code: 4};
      app.video.dispatchEvent({type: 'error'});
      await app.tick(21000);
      app.run('stopStallWatchdog()');
    }
    assert.strictEqual(app.run('catchup === null'), follow);
  }
});

test('a slow archive plays from its first connection', async () => {
  const app = await setup();
  await app.catchup(0);
  await app.tick(11000);
  assert.strictEqual(app.server.requests.length, 1);
  await app.media(app.last(), 0, 10);
  assert.strictEqual(stream(app, '_seq'), 5);
});

test('an archive that grows slowly gets few connections', async () => {
  for (const broken of [false, true]) await growsSlowly(broken);
});
async function growsSlowly(broken) {
  const app = await setup();
  let end = 20;
  app.server.answer = (r) => {
    setImmediate(() => {
      const from = 60 * /18-(\d\d)/.exec(r.url)[1];  // the minute
      for (let t = from; t < end; t += 2) r.send(json({start: t, duration: 2}));
      // A full length that the server does not send is a network error
      if (broken)
        setTimeout(() => r.ctl.error(new Error('network')), 1);
      else
        r.close();
    });
  };
  await app.catchup(0);
  for (let i = 0; i < 60; i++) {
    for (let k = 0; k < 6; k++) await app.flush();
    end += 2;
    await app.tick(1000);
    app.video.currentTime = Math.min(app.video.currentTime + 1, end - 12);
    app.buffered(0, end - 2);
  }
  const n = app.server.requests.length;
  assert.ok(n > 5 && n < 20, `${broken} ${n}`);
}

test('2 providers can have the same stream ID', async () => {
  const app = await setup();
  await app.catchup(0);
  app.run(`tsStreamFailed(catchup.url, 'more tracks', true)`);
  assert.strictEqual(
      app.run('catchup.native = false, catchupTsPlays(catchup.url)'), false);
  app.run(`_xt = {..._xt, base: 'http://other'}`);
  assert.strictEqual(app.run('catchupTsPlays(catchup.url)'), true);
});

test('the watchdog waits while a connection sends old media', async () => {
  const app = await setup();
  const r = await app.catchup(0);
  await app.media(r, 0, 20);
  const attempts = async (overlaps) => {
    app.run(`_reloadAttempts = 0; Object.defineProperty(_tsStream, 'overlaps',
        {get: () => ${overlaps}, configurable: true});
      _tsStream._tick && clearInterval(_tsStream._tick); startStallWatchdog()`);
    app.video.paused = false;
    await app.tick(60000);
    return app.run('_reloadAttempts');
  };
  assert.strictEqual(await attempts(true), 0);
  assert.ok(await attempts(false) > 0);
});

test('a longer rewind after a short one continues at the end', async () => {
  const app = await rewind();
  app.run('settings.liveBuffer = 0');
  await app.to(0.2);
  app.run('catchupSeek(catchupPos() - 600)');
  await app.load();
  app.video.currentTime = 0;
  app.run('stopStallWatchdog()');
  await app.end(590);  // the archive is 10 s late
  assert.strictEqual(prog(app)[0], 'Match');
});

test('a network failure in a rewind keeps the position', async () => {
  const app = await rewind();
  app.run('settings.liveBuffer = 0; tryAlternateSource = () => false');
  await app.to(60);
  Object.assign(app.video, {readyState: 4, currentTime: 1200});
  for (let i = 0; i < 6; i++) {
    app.run('_tsHandOverAt = 0');
    app.video.error = {code: 2};
    app.video.dispatchEvent({type: 'error'});
    await app.tick(3000);
    app.run('stopStallWatchdog()');
  }
  assert.ok(app.run('catchup && catchup.seekTo') >= 1200);
});

// ----- More tracks, and the hand-over -----
test('a .ts source with 2 audio languages plays native', async () => {
  for (const [info, native] of [
           [`languages = new Set(['eng', 'spa'])`, true],
           [`languages = new Set(['eng'])`, false],
           [`subtitles = true`, false]]) {
    for (const archive of [false, true]) {
      const app = await setup();
      app.run(`var push = TsCutter.prototype.push;
        TsCutter.prototype.push = function(b) {
          this.${info}; push.call(this, b); };`);
      if (archive) {
        await app.catchup(0);
      } else {
        app.run(`channels[0].url = 'http://tv/one.ts'; selectChannel(0)`);
        await app.flush();
      }
      await app.media(app.last(), 0, 10);
      await app.tick(10);
      assert.strictEqual(
          app.run('liveEngineName()') === 'native', native, info + archive);
    }
  }
});

test('the native pipeline gets time after each answer', async () => {
  for (const a of [{headers: {'content-length': '5000'}}, {status: 509}]) {
    const app = await setup({answer: () => a});
    app.run(`channels[0].url = 'http://tv/one.ts'; selectChannel(0)`);
    await app.flush();
    await app.tick(10000);
    assert.ok(app.run('_tsHandOverAt') > 0, JSON.stringify(a));
  }
  const app = await setup();
  app.run(`channels[0].url = 'http://tv/one.ts'; selectChannel(0)`);
  await app.flush();
  await app.media(app.last(), 0, 10);
  app.run(`_shakaPlayer.fire('error', new ShakaError(2, 4, 4032))`);
  await app.flush();
  await app.tick(10);
  assert.strictEqual(app.video.src, 'http://tv/one.ts');
  assert.ok(app.run('_tsHandOverAt') > 0);
});

test('1 decode error gives 1 new connection', async () => {
  const app = await setup();
  const r = await app.catchup(0);
  await app.media(r, 0, 60);
  app.run('ShakaError.Code.VIDEO_ERROR = 3016');
  app.video.error = {code: 3};
  app.video.dispatchEvent({type: 'error'});
  app.run(`_shakaPlayer.fire('error', new ShakaError(2, 3, 3016))`);
  await app.flush();
  app.video.error = null;
  app.video.pause();
  await app.tick(5000);
  assert.strictEqual(app.server.requests.length, 2);
});

test('a .ts channel leaves a new connection with no data', async () => {
  const app = await setup();
  app.run(`channels[0].url = 'http://tv/one.ts'; selectChannel(0)`);
  await app.flush();
  await app.media(app.last(), 0, 20);
  app.video.pause();
  app.last().close();
  await app.flush();
  await app.tick(40000);
  assert.ok(app.server.requests.length > 2);
  assert.strictEqual(
      app.server.requests.filter((r, i, l) => !r.aborted && i).length, 1);
});

runTests();

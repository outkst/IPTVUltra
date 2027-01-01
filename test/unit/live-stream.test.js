/**
 * @fileoverview Tests of the continuous stream of an Xtream live channel: the
 * playlist, the segments, new connections, and the change to HLS. The stream
 * is the MPEG-TS fixture, and the server is a stub of fetch.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {loadApp, test, runTests} = require('./play-harness');
const {SHAKA} = require('./shaka-stub');

const DIR = path.join(__dirname, '..', 'fixtures', 'hls50');
const SEGS = [0, 1, 2].map(
    (i) => new Uint8Array(fs.readFileSync(path.join(DIR, `seg${i}.ts`))));
const STREAM = new Uint8Array(Buffer.concat(SEGS));  // 6 s of media

/** The app with 4 Xtream channels, and a server that the test controls. */
async function setup(answer) {
  const server = {requests: [], answer};
  const fetch = (url, opt = {}) => {
    if (!/\.ts$/.test(url)) return Promise.reject(new Error('no network'));
    const r = {url, aborted: false, ctl: null};
    r.send = (data) => r.ctl.enqueue(data);
    r.close = () => r.ctl.close();
    server.requests.push(r);
    const body = new ReadableStream({start: (c) => r.ctl = c});
    opt.signal.addEventListener('abort', () => {
      r.aborted = true;
      try {
        r.ctl.error(new Error('aborted'));
      } catch (_) { /* closed */
      }
    });
    const a = server.answer ? server.answer(r) : {};
    if (a.error) return Promise.reject(new Error(a.error));
    const status = a.status || 200;
    return Promise.resolve({
      ok: status < 400,
      status,
      url: a.url || url,
      headers: {get: () => a.type || 'video/mp2t'},
      body
    });
  };
  const app = loadApp({fetch});
  app.run(SHAKA);
  app.run(`_xt = {base: 'http://p', user: 'u', pass: 'p', u: 'u', pw: 'p',
      epgOffsetMin: 0};
    settings.bestVersion = false;
    currentPlaylistType = 'xtream';
    channels = [1, 2, 3, 4, 5].map(i => ({name: 'C' + i, streamId: i,
      url: 'http://p/live/u/p/' + i + '.m3u8', archive: 0, group: ''}));
    buildChannelIndexMap();
    currentFilteredChannels = channels;`);
  app.server = server;
  app.play = async (i) => {
    app.run(`selectChannel(${i})`);
    await app.flush();
    return server.requests[server.requests.length - 1];
  };
  app.send = async (r, data) => {
    r.send(data);
    await app.flush();
  };
  /** Gets the next playlist as Shaka Player does. */
  app.playlist = () => {
    app.run(`var got = null;
      Net.schemes.iptvts(_tsStream.playlistUrl).promise.then(
          r => got = r.data, () => got = 'failed')`);
    return {text: () => app.run('got')};
  };
  return app;
}
const lastLoad = (app) => app.run('loads[loads.length - 1].url');
const HLS = (i) => `http://p/live/u/p/${i}.m3u8`;

test('a channel plays from its .ts stream as a live playlist', async () => {
  const app = await setup();
  const r = await app.play(0);
  assert.strictEqual(r.url, 'http://p/live/u/p/1.ts');
  assert.strictEqual(app.server.requests.length, 1);
  assert.match(lastLoad(app), /^iptvts:\/\/live\/\d+\/index\.m3u8$/);
  await app.send(r, STREAM);
  assert.strictEqual(app.video.readyState, 4);
  const seqs = app.run('_tsStream._segments.map(s => s.seq)');
  assert.ok(seqs.length >= 2, `${seqs.length} segments`);
  const text = app.run('_tsStream._playlist()');
  assert.match(text, /^#EXTM3U\n/);
  assert.match(text, /#EXT-X-MEDIA-SEQUENCE:0\n/);
  assert.ok(!/ENDLIST|#EXT-X-DISCONTINUITY\n/.test(text));
  // A segment starts with the PAT and comes from memory
  const uri = text.match(/iptvts:.*\/0\.ts/)[0];
  const seg = await app.run(`Net.schemes.iptvts('${uri}').promise`);
  assert.strictEqual(seg.data[0], 0x47);
  assert.strictEqual(seg.data[1] & 0x1f | seg.data[2], 0);
  assert.strictEqual(seg.fromCache, true);
  // The next period starts a request for the playlist after the load
  assert.ok(app.run(`configs.some(c => c.manifest &&
      c.manifest.updatePeriod > 0)`));
});

test('a playlist request waits for the next segment', async () => {
  const app = await setup();
  const r = await app.play(0);
  await app.send(r, STREAM.subarray(0, STREAM.length * 0.5));
  const next = app.playlist();
  await app.flush();
  assert.strictEqual(next.text(), null);
  await app.send(r, STREAM.subarray(STREAM.length * 0.5));
  assert.match(next.text(), /#EXTM3U/);
});

test('a channel change stops the stream', async () => {
  const app = await setup();
  const a = await app.play(0);
  await app.send(a, STREAM);
  const b = await app.play(1);
  assert.strictEqual(a.aborted, true);
  assert.strictEqual(b.url, 'http://p/live/u/p/2.ts');
  assert.strictEqual(b.aborted, false);
  assert.strictEqual(app.run('_tsRefused.size'), 0);
  // The start page stops it too
  app.run('goToHomeScreen()');
  assert.strictEqual(b.aborted, true);
  assert.strictEqual(app.run('_tsStream'), null);
});

test('quick changes open only the first and the last stream', async () => {
  const app = await setup();
  await app.play(0);
  for (const i of [1, 2, 3]) {
    app.run(`selectChannel(${i})`);
    await app.tick(50);
  }
  await app.tick(400);
  assert.deepStrictEqual(
      app.server.requests.map((r) => r.url.match(/\d+(?=\.ts)/)[0]),
      ['1', '4']);
  assert.deepStrictEqual(
      app.server.requests.map((r) => r.aborted), [true, false]);
});

test('a provider without .ts streams: HLS, then no more tries', async () => {
  for (const answer
           of [{status: 404}, {type: 'application/vnd.apple.mpegurl'}]) {
    const app = await setup(() => answer);
    for (const i of [0, 1, 2, 3, 4]) {
      await app.play(i);
      assert.strictEqual(lastLoad(app), HLS(i + 1));
      assert.strictEqual(app.run('liveEngineName()'), 'Shaka Player');
      assert.strictEqual(app.run('_tsStream'), null);
    }
    assert.strictEqual(app.server.requests.length, 3);
    assert.strictEqual(app.run('_hlsBroken.size'), 0);
    // The setting lets the app try again
    app.run('tsForgetFailures()');
    await app.play(0);
    assert.strictEqual(app.server.requests.length, 4);
  }
});

test('a stream that is not MPEG-TS plays as HLS', async () => {
  const app = await setup();
  const r = await app.play(0);
  await app.send(r, new TextEncoder().encode('<html>busy</html>'));
  r.close();
  await app.flush();
  assert.strictEqual(lastLoad(app), HLS(1));
});

test('a busy provider gets 1 more try, then HLS', async () => {
  const app = await setup(() => ({status: 403}));
  await app.play(0);
  assert.strictEqual(app.server.requests.length, 1);
  await app.tick(1100);
  assert.strictEqual(app.server.requests.length, 2);
  assert.strictEqual(lastLoad(app), HLS(1));
  // The channel gets a new try after some minutes
  await app.play(1);
  await app.tick(1100);
  await app.tick(6 * 60000);
  const before = app.server.requests.length;
  await app.play(0);
  assert.strictEqual(app.server.requests.length, before + 1);
});

test('no picture in 15 s: HLS', async () => {
  const app = await setup();
  const r = await app.play(0);
  await app.tick(7000);
  assert.strictEqual(lastLoad(app).slice(0, 6), 'iptvts');
  await app.tick(9000);
  assert.strictEqual(lastLoad(app), HLS(1));
  assert.ok(r.aborted);
});

test('a new connection continues without the media it sent', async () => {
  const app = await setup();
  const a = await app.play(0);
  await app.send(a, STREAM);
  a.close();
  await app.flush();
  await app.tick(10);
  assert.strictEqual(app.server.requests.length, 2);
  const end = app.run('_tsStream._end'), n = app.run('_tsStream._seq');
  assert.ok(n >= 2);
  // The same 6 s again: no new segment
  await app.send(app.server.requests[1], STREAM);
  assert.strictEqual(app.run('_tsStream._seq'), n);
  assert.strictEqual(app.run('_tsStream._end'), end);
  // A different time is a discontinuity
  app.run(`_tsStream._end += 1000; _tsStream._lost('test')`);
  await app.tick(1100);
  await app.send(app.server.requests[2], STREAM);
  assert.ok(app.run('_tsStream._seq') > n);
  assert.match(app.run('_tsStream._playlist()'), /#EXT-X-DISCONTINUITY\n/);
});

test('a stream without data gets a new connection', async () => {
  const app = await setup();
  const a = await app.play(0);
  await app.send(a, STREAM);
  await app.tick(7500);
  assert.strictEqual(app.server.requests.length, 1);
  await app.tick(1000);
  assert.strictEqual(a.aborted, true);
  assert.strictEqual(app.server.requests.length, 2);
});

test('a stream that sends the same clip again goes to HLS', async () => {
  const app = await setup();
  const a = await app.play(0);
  await app.send(a, STREAM);
  a.close();
  await app.flush();
  await app.tick(10);
  await app.send(app.server.requests[1], STREAM);
  app.server.requests[1].close();
  await app.flush();
  assert.strictEqual(lastLoad(app), HLS(1));
  // The black picture of an event, after a redirect
  const b = await setup(() => ({url: 'http://p/a/black.ts'}));
  await b.play(0);
  assert.strictEqual(lastLoad(b), HLS(1));
});

test('a relay that starts again with a new clock continues', async () => {
  const app = await setup();
  const a = await app.play(0);
  await app.send(a, STREAM);
  app.run(`_tsStream._end += 60; _tsStream._lost('test')`);
  await app.tick(10);
  const n = app.run('_tsStream._seq');
  await app.send(app.server.requests[1], STREAM.subarray(0, 188 * 20));
  await app.tick(6000);  // after the time of an overlap
  await app.send(app.server.requests[1], STREAM.subarray(188 * 20));
  assert.ok(app.run('_tsStream._seq') > n);
  assert.ok(app.run('_tsStream._segments.some(s => s.discontinuity)'));
});

test('a dead stream goes to HLS, but not while it is paused', async () => {
  const app = await setup();
  const a = await app.play(0);
  await app.send(a, STREAM);
  app.video.pause();
  app.server.answer = () => ({error: 'dead'});
  a.close();
  await app.flush();
  await app.tick(60000);
  assert.ok(app.server.requests.length > 8);
  assert.match(lastLoad(app), /^iptvts/);
  app.video.play();
  await app.tick(9000);
  assert.strictEqual(lastLoad(app), HLS(1));
});

test('a hidden app closes the connection', async () => {
  const app = await setup();
  const a = await app.play(0);
  await app.send(a, STREAM);
  const show = async (hidden) => {
    app.document.hidden = hidden;
    app.document.dispatchEvent({type: 'visibilitychange'});
    await app.flush();
  };
  await show(true);
  assert.strictEqual(a.aborted, true);
  await app.tick(20000);
  assert.strictEqual(app.server.requests.length, 1);
  await show(false);
  assert.strictEqual(app.server.requests.length, 2);
  assert.match(lastLoad(app), /^iptvts/);
});

test('the watchdog changes a stream with no picture to HLS', async () => {
  const app = await setup();
  const a = await app.play(0);
  await app.send(a, STREAM);
  for (let i = 0; i < 90; i++) {
    a.aborted || a.send(new Uint8Array(1));
    await app.tick(1000);
  }
  assert.strictEqual(
      app.run(`loads.filter(l => /^iptvts/.test(l.url)).length`), 1);
  assert.ok(app.run(`loads.some(l => l.url === '${HLS(1)}')`));
});

test('captions come in a multivariant playlist', async () => {
  const app = await setup();
  const r = await app.play(0);
  await app.send(r, STREAM);
  assert.strictEqual(app.run('_tsStream.mainPlaylist()'), '');
  app.run(`_tsCaptions.get(_tsStream.url).add('SERVICE1').add('CC1')`);
  const text = app.run('_tsStream.mainPlaylist()');
  assert.match(
      text,
      /NAME="CC1",INSTREAM-ID="CC1"\n.*NAME="svc1",INSTREAM-ID="SERVICE1"/);
  assert.match(text, /\/media\.m3u8\n$/);
});

test('an error of Shaka Player in the stream goes to HLS first', async () => {
  const app = await setup();
  const r = await app.play(0);
  await app.send(r, STREAM);
  app.run(`_shakaPlayer.fire('error', new ShakaError(2, 3, 3018, 'x'))`);
  await app.flush();
  assert.strictEqual(lastLoad(app), HLS(1));
  assert.strictEqual(app.run('_hlsBroken.size'), 0);
  assert.ok(r.aborted);
  // The same error as HLS: the native pipeline plays the .ts stream
  app.run(`_shakaPlayer.fire('error', new ShakaError(2, 3, 3018, 'x'))`);
  await app.flush();
  assert.strictEqual(app.video.src, 'http://p/live/u/p/1.ts');
});

test('the memory for segments has a limit', async () => {
  const app = await setup();
  const r = await app.play(0);
  await app.send(r, STREAM);
  const add = (n, sent) => app.run(`for (let i = 0; i < ${n}; i++) {
      _tsStream._add({data: new Uint8Array(3e6), start: _tsStream._end,
        duration: 2, discontinuity: false});
      if (${sent}) _tsStream.segment(_tsStream._seq - 1);
    }
    _tsStream._segments.reduce((n, s) => n + s.data.length, 0)`);
  assert.ok(add(40, true) < 20e6);
  const first = +/SEQUENCE:(\d+)/.exec(app.run('_tsStream._playlist()'))[1];
  assert.ok(first > 20, `first ${first}`);
  // A removed segment gives an error, not a wait
  assert.strictEqual(app.run('_tsStream.segment(0)'), null);
  // A long pause: the download stops, and no segment goes away
  app.video.pause();
  const from = app.run('_tsStream._seq');
  add(15, false);
  assert.strictEqual(r.aborted, false);
  add(3, false);
  assert.strictEqual(r.aborted, true);
  assert.strictEqual(app.run('_tsStream.full'), true);
  await app.tick(60000);
  assert.strictEqual(app.server.requests.length, 1);
  // The download starts again before the last segments play
  for (let i = 0; i < 17; i++) app.run(`_tsStream.segment(${from + i})`);
  await app.flush();
  assert.strictEqual(app.run('_tsStream.full'), false);
  assert.strictEqual(app.server.requests.length, 2);
});

test('a provider without a fast start plays as HLS', async () => {
  const app = await setup();
  const slow = async (i) => {
    const r = await app.play(i);
    const step = Math.ceil(STREAM.length / 24);
    for (let k = 0; k < 24; k++) {  // 6 s of media in 6 s
      await app.send(r, STREAM.subarray(k * step, (k + 1) * step));
      await app.tick(250);
    }
    assert.match(lastLoad(app), /^iptvts/);
    assert.strictEqual(app.video.readyState, 4);
  };
  await slow(0);
  await slow(1);
  await app.play(2);
  assert.strictEqual(lastLoad(app), HLS(3));
});

test('HLS stays for the setting, hls.js, and other URLs', async () => {
  const app = await setup();
  assert.strictEqual(
      app.run(`tsLiveUrl('${HLS(1)}')`), 'http://p/live/u/p/1.ts');
  assert.strictEqual(app.run(`tsLiveUrl('http://x/a.m3u8')`), '');
  assert.strictEqual(app.run(`tsLiveUrl('http://p/live/u/p/1.ts')`), '');
  app.run(`settings.xtreamStream = 'hls'`);
  await app.play(0);
  assert.strictEqual(lastLoad(app), HLS(1));
  assert.strictEqual(app.server.requests.length, 0);
});

runTests();

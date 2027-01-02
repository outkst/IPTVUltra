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
      headers: {
        get: (k) => /length/.test(k) ? a.length || null : a.type || 'video/mp2t'
      },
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

test('no picture: HLS after 5 s without data, 15 s with data', async () => {
  const app = await setup();
  const r = await app.play(0);
  await app.tick(4000);
  assert.strictEqual(lastLoad(app).slice(0, 6), 'iptvts');
  await app.tick(1500);
  assert.strictEqual(lastLoad(app), HLS(1));
  assert.ok(r.aborted);
  // A slow link: some media came
  const next = async (i) => {
    await app.play(i);
    await app.tick(400);  // a quick change waits
    return app.server.requests[app.server.requests.length - 1];
  };
  const b = await next(1);
  await app.send(b, STREAM.subarray(0, 188 * 20));
  for (let i = 0; i < 7; i++) {
    await app.tick(1000);
    await app.send(b, STREAM.subarray(188 * (20 + i), 188 * (21 + i)));
  }
  assert.strictEqual(lastLoad(app).slice(0, 6), 'iptvts');
  // Key frames far apart: 5 s of media and no end of the first segment
  const c = await next(2);
  await app.send(c, STREAM.subarray(0, 188 * 20));
  app.run(`Object.defineProperty(_tsStream._cutter, 'mediaSecs', {value: 5})`);
  await app.tick(5500);
  assert.strictEqual(lastLoad(app), HLS(3));
  assert.strictEqual(app.run(`tsProvider('http://p/').bad`), 1);
});

test('a text page from a provider that played gets 1 more try', async () => {
  const app = await setup();
  await app.send(await app.play(0), STREAM);
  const r = await app.play(1);
  const page = new TextEncoder().encode('<html>busy</html>'.repeat(5000));
  await app.send(r, page);
  assert.match(lastLoad(app), /^iptvts/);
  await app.tick(1100);
  assert.strictEqual(app.server.requests.length, 3);
  await app.send(app.server.requests[2], page);
  assert.strictEqual(lastLoad(app), HLS(2));
  // Not for always
  assert.ok(app.run(`_tsRefused.get('${HLS(2)}') < Infinity`));
});

test('a stream that stops again and again goes to HLS', async () => {
  const app = await setup();
  let r = await app.play(0);
  await app.send(r, STREAM);
  for (let i = 0; i < 12 && /^iptvts/.test(lastLoad(app)); i++) {
    app.run(`_tsStream._add({data: new Uint8Array(188),
        start: _tsStream._end, duration: 1, discontinuity: false})`);
    r.close();
    await app.flush();
    await app.tick(1100);
    r = app.server.requests[app.server.requests.length - 1];
  }
  assert.strictEqual(lastLoad(app), HLS(1));
  assert.ok(app.server.requests.length <= 10);
  assert.strictEqual(app.run(`tsProvider('http://p/').bad`), 1);
});

test('only a stop of the picture counts as a bad connection', async () => {
  const run = async (gap) => {
    const app = await setup();
    let r = await app.play(0);
    await app.send(r, STREAM);
    for (let i = 0; i < 4 && /^iptvts/.test(lastLoad(app)); i++) {
      // The buffer is 1 s at the loss, and `gap` when new media comes
      app.run(`var wait = 1; _tsStream._canWait = s => wait > s`);
      r.close();
      await app.flush();
      await app.tick(1100);
      if (!/^iptvts/.test(lastLoad(app))) break;
      app.run(`wait = ${gap}; _tsStream._add({data: new Uint8Array(188),
          start: _tsStream._end, duration: 1, discontinuity: false})`);
      await app.flush();
      r = app.server.requests[app.server.requests.length - 1];
    }
    return lastLoad(app);
  };
  assert.match(await run(0.8), /^iptvts/);
  assert.strictEqual(await run(0), HLS(1));
});

test('HLS for a provider is not for always', async () => {
  const app = await setup();
  const bad = (i) => app.run(`tsProviderCount('${HLS(i)}', 'bad')`);
  bad(1);
  bad(1);  // the same channel again
  assert.ok(app.run(`tsLiveUrl('${HLS(1)}')`));
  bad(2);
  assert.strictEqual(app.run(`tsLiveUrl('${HLS(1)}')`), '');
  await app.tick(9 * 60000);
  assert.strictEqual(app.run(`tsLiveUrl('${HLS(1)}')`), '');
  await app.tick(2 * 60000);
  assert.ok(app.run(`tsLiveUrl('${HLS(1)}')`));
  bad(3);
  assert.strictEqual(app.run(`tsLiveUrl('${HLS(1)}')`), '');
});

test('good playback removes the bad results of a provider', async () => {
  const app = await setup();
  const r = await app.play(0);
  await app.send(r, STREAM);
  app.run(`tsProviderCount('${HLS(2)}', 'bad');
      _tsStream._canWait = () => true`);
  const play = async (min) => {
    for (let i = 0; i < min * 60; i++) {
      app.run('_tsStream._idle = 0; videoPlayer.currentTime += 1');
      await app.tick(1000);
    }
    return app.run(`tsProvider('http://p/').bad`);
  };
  assert.strictEqual(await play(4), 1);
  assert.strictEqual(await play(2), 0);
});

/** MPEG-TS packets with no data. */
const NULLS = new Uint8Array(188 * 20).fill(255);
for (let i = 0; i < NULLS.length; i += 188) NULLS.set([0x47, 0x1f, 255, 16], i);

test('a start with no more media goes to HLS', async () => {
  const app = await setup();
  const r = await app.play(0);
  for (let k = 0; !app.run('_tsStream._seq'); k += 188 * 8) {
    await app.send(r, STREAM.subarray(k, k + 188 * 8));
    await app.tick(40);
  }
  assert.strictEqual(app.run('_tsStream._started'), false);
  for (let i = 0; i < 16 && !r.aborted; i++) {
    await app.send(r, NULLS);
    await app.tick(1000);
  }
  assert.strictEqual(lastLoad(app), HLS(1));
  // The same after the app was hidden during the start
  const b = await setup();
  await b.play(0);
  await b.tick(2000);
  for (const hidden of [true, false]) {
    b.document.hidden = hidden;
    b.document.dispatchEvent({type: 'visibilitychange'});
    await b.tick(6000 * hidden);
  }
  const r2 = b.server.requests[1];
  for (let i = 0; i < 16 && !r2.aborted; i++) {
    await b.send(r2, NULLS);
    await b.tick(1000);
  }
  assert.strictEqual(lastLoad(b), HLS(1));
});

test('the start of a channel with captions counts 1 time', async () => {
  const app = await setup();
  app.run(`_tsCaptions.set('http://p/live/u/p/1.ts', new Set(['CC1']))`);
  const r = await app.play(0);
  app.run(`Net.schemes.iptvts(_tsStream.playlistUrl).promise.then(() =>
      Net.schemes.iptvts(_tsStream.playlistUrl.replace('index', 'media')))`);
  const step = Math.ceil(STREAM.length / 24);
  for (let k = 0; k < 24; k++) {
    await app.send(r, STREAM.subarray(k * step, (k + 1) * step));
    await app.tick(250);
  }
  assert.strictEqual(app.run(`tsProvider('http://p/').slow`), 1);
});

test('media in large parts is not a dead connection', async () => {
  const app = await setup();
  const r = await app.play(0);
  await app.send(r, STREAM);
  for (const full of [true, false]) {
    app.run(`_tsStream._canWait = () => ${full}`);
    await app.tick(6000);
    await app.send(r, NULLS);
  }
  assert.strictEqual(r.aborted, false);
  await app.tick(9000);
  assert.strictEqual(r.aborted, true);
});

test('the track menu keeps its focus during a load', async () => {
  const app = await setup();
  await app.send(await app.play(0), STREAM);
  app.run(`audios = [{id: 1, language: 'en', label: '', active: true},
        {id: 2, language: 'es', label: '', active: false}];
      livePlayer.active = true;
      _tsCaptions.get(_tsStream.url).add('CC1');
      openVodTracks();
      moveVodTracksFocus(1)`);
  const focus = () => app.run('vodPlay.tracksItems[vodPlay.tracksFocus].label');
  assert.strictEqual(focus(), 'Closed captions (CC1)');
  app.run('var all = audios; audios = []; activateVodTrack()');
  await app.flush();
  app.run(`_shakaPlayer.fire('trackschanged')`);
  app.run(`audios = all; texts = [{id: 9, language: 'CC1',
        originalTextId: 'CC1', mimeType: 'application/cea-608'}];
      _shakaPlayer.fire('trackschanged')`);
  assert.strictEqual(focus(), 'Closed captions (CC1)');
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
  app.run('_tsStream._canWait = () => true');
  await app.tick(7500);
  assert.strictEqual(app.server.requests.length, 1);
  await app.tick(1000);
  assert.strictEqual(a.aborted, true);
  assert.strictEqual(app.server.requests.length, 2);
  // Earlier when the buffer is almost empty
  app.run('_tsStream._canWait = () => false');
  await app.tick(2500);
  assert.strictEqual(app.server.requests[1].aborted, false);
  await app.tick(1500);
  assert.strictEqual(app.server.requests[1].aborted, true);
});

test('a stream that sends the same clip again goes to HLS', async () => {
  const app = await setup();
  const a = await app.play(0);
  await app.send(a, STREAM);
  app.run('_tsStream._canWait = () => true');
  a.close();
  await app.flush();
  await app.tick(10);
  // A connection with no media is not the same clip
  app.server.requests[1].send(new Uint8Array(188));
  app.server.requests[1].close();
  await app.flush();
  await app.tick(1100);
  for (const i of [2, 3]) {
    assert.match(lastLoad(app), /^iptvts/);
    await app.send(app.server.requests[i], STREAM);
    app.server.requests[i].close();
    await app.flush();
    await app.tick(4100);
  }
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
  app.run(`_tsStream._canWait = () => true;
      _tsStream._end += 60; _tsStream._lost('test')`);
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

test('the type of the first playlist stays', async () => {
  // The stub of Shaka Player gets the first playlist
  const first = async (ids) => {
    const app = await setup();
    const r = await app.play(0);
    app.run(`_tsCaptions.set(_tsStream.url, new Set(${JSON.stringify(ids)}));
        var first = null, media = null;
        Net.schemes.iptvts(_tsStream.playlistUrl)
            .promise.then(r => first = r.data);`);
    await app.send(r, STREAM);
    return app;
  };
  // Captions at the start: the media playlist comes with no wait
  const a = await first(['CC1']);
  assert.match(a.run('first'), /INSTREAM-ID="CC1"/);
  a.run(`Net.schemes.iptvts(_tsStream.playlistUrl.replace('index', 'media'))
      .promise.then(r => media = r.data)`);
  await a.flush();
  assert.match(a.run('media'), /#EXTINF/);
  // Captions after the start: an update stays a media playlist, and the menu
  // has the captions
  const b = await first([]);
  assert.match(b.run('first'), /#EXTINF/);
  b.run(`_tsCaptions.get(_tsStream.url).add('SERVICE1').add('CC1');
      _tsStream._served = -1`);
  const p = b.playlist();
  await b.flush();
  assert.match(p.text(), /#EXTINF/);
  assert.strictEqual(
      b.run(`tsLateCaptions([{originalTextId: 'CC1'}]).join()`), 'svc1');
});

test('Shaka Player reads the codecs, and has no time limit', async () => {
  const app = await setup();
  assert.strictEqual(
      app.run(`[shakaConfig(300, false, true), shakaConfig(300)].map(c => [
        c.manifest.hls.disableCodecGuessing,
        c.manifest.retryParameters.connectionTimeout === 0,
        c.streaming.rebufferingGoal].join()).join(' ')`),
      'true,true,0.5 false,false,2');
});

test('the clock can start again at 0 between 2 segments', async () => {
  const app = await setup();
  await app.send(await app.play(0), STREAM);
  app.run(`_tsStream._end = TS_WRAP_SECS - 0.0001;
      _tsStream._add({data: new Uint8Array(188), start: 0, duration: 1,
        discontinuity: false})`);
  assert.strictEqual(
      app.run(
          '_tsStream._segments[_tsStream._segments.length - 1]' +
          '.discontinuity'),
      false);
});

test('a failure in a pause waits until you resume', async () => {
  const app = await setup();
  await app.send(await app.play(0), STREAM);
  app.video.pause();
  app.run(`_tsStream._fail('x', false)`);
  await app.flush();
  assert.match(lastLoad(app), /^iptvts/);
  app.video.paused = false;
  app.video.dispatchEvent({type: 'play'});
  await app.flush();
  assert.strictEqual(lastLoad(app), HLS(1));
});

test('go to live after the download stopped loads the channel', async () => {
  const app = await setup();
  await app.send(await app.play(0), STREAM);
  app.run(`_tsStream.full = true; liveGoLive()`);
  await app.flush();
  assert.strictEqual(app.server.requests.length, 2);
});

test('an empty video buffer goes to HLS, not to native', async () => {
  const app = await setup();
  await app.send(await app.play(0), STREAM);
  app.run(`liveEngine.segments = 3; shakaNoVideo()`);
  await app.flush();
  assert.strictEqual(lastLoad(app), HLS(1));
  assert.strictEqual(app.run('_hlsBroken.size'), 0);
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
  assert.strictEqual(app.run(`tsLiveUrl('http://x/a.mpd')`), '');
  app.run(`settings.xtreamStream = 'hls'`);
  await app.play(0);
  assert.strictEqual(lastLoad(app), HLS(1));
  assert.strictEqual(app.server.requests.length, 0);
});

test('the clock is correct after a long pause', async () => {
  const app = await setup();
  const r = await app.play(0);
  await app.send(r, STREAM);
  const total = app.run('_tsStream._total');
  app.run(`_shakaPlayer.range = {start: 0, end: ${total}}`);
  app.video.buffered = {length: 1, start: () => 0, end: () => total};
  app.video.currentTime = total - 2;
  const behind = () => Math.round(app.run('liveBehindSecs()'));
  assert.strictEqual(behind(), 2);
  app.video.pause();
  app.run(`for (let i = 0; i < 20; i++) _tsStream._segments.push({seq: 1e6 + i,
      data: new Uint8Array(3e6), duration: 0, sent: false});
      _tsStream._trim()`);
  assert.strictEqual(app.run('_tsStream.full'), true);
  await app.tick(3600000);
  assert.strictEqual(behind(), 3602);
  // The inverse: a step of 1 s back
  app.run(`_liveSeekToWall(liveWallTimeAt(videoPlayer.currentTime) - 1000)`);
  assert.ok(Math.abs(app.video.currentTime - (total - 3)) < 0.01);
  // The download continues: the new media is live, and the old media is not
  app.run(`_tsStream._add({data: new Uint8Array(9), duration: 4,
      start: _tsStream._end + 3590, discontinuity: false});
      _shakaPlayer.range = {start: 0, end: ${total} + 4}`);
  assert.strictEqual(behind(), 3597);
  app.video.currentTime = total + 1;
  assert.strictEqual(behind(), 3);
});

test('a channel that is hidden during a quick change', async () => {
  const app = await setup();
  const show = (on) => {
    app.document.hidden = !on;
    app.document.dispatchEvent({type: 'visibilitychange'});
  };
  app.run('selectChannel(0); selectChannel(1)');
  await app.flush();
  show(false);
  await app.tick(400);
  const open = () => app.server.requests.filter((r) => !r.aborted).length;
  assert.strictEqual(open(), 0);
  show(true);
  await app.flush();
  assert.strictEqual(open(), 1);
  await app.send(app.server.requests[app.server.requests.length - 1], STREAM);
  app.video.pause();
  await app.tick(20000);  // the time limit of the start is off
  assert.match(lastLoad(app), /^iptvts/);
});

test('a stream that failed in a pause does not connect again', async () => {
  const app = await setup();
  const r = await app.play(0);
  await app.send(r, STREAM);
  app.video.pause();
  app.run(`_tsStream._fail('test', false)`);
  const n = app.server.requests.length;
  app.run('_tsStream.hide(); _tsStream.show()');
  await app.tick(1000);
  assert.strictEqual(app.server.requests.length, n);
});

test('automatic subtitles have a track for late captions', async () => {
  const app = await setup();
  app.run('settings.subAuto = true');
  const r = await app.play(0);
  await app.send(r, STREAM);
  assert.match(app.run('_tsStream.mainPlaylist()'), /INSTREAM-ID="CC1"/);
});

/** A .ts channel of an M3U playlist, that plays. */
async function playRaw(app) {
  app.run(`channels[0].url = 'http://tv/one.ts'; selectChannel(0)`);
  await app.flush();
  return app.server.requests[app.server.requests.length - 1];
}

test('a text page with a length does not stop a .ts channel', async () => {
  const page = {type: 'text/html', length: '18'};
  const app = await setup(() => page);
  app.run(`tsProvider('http://tv/one.ts').played = true`);
  const r = await playRaw(app);
  await app.send(r, new TextEncoder().encode('<h1>Too many</h1>'.repeat(40)));
  app.server.answer = null;  // the provider is free again
  for (let i = 0; i < 10 && app.server.requests.length < 2; i++)
    await app.tick(1000);
  await app.send(app.server.requests[1], STREAM);
  assert.match(lastLoad(app), /^iptvts/);
  assert.strictEqual(app.run('_tsRefused.size'), 0);
  // A short clip with a length: native, but not for always
  const clip = await setup(() => ({length: '5000'}));
  await playRaw(clip);
  assert.ok(Number.isFinite(clip.run(`_tsRefused.get('http://tv/one.ts')`)));
});

test('a text page before the first picture is not for always', async () => {
  const app = await setup();
  const r = await app.play(0);
  await app.send(r, new TextEncoder().encode('<h1>Too many</h1>'.repeat(40)));
  r.close();
  await app.flush();
  assert.strictEqual(lastLoad(app), HLS(1));
  assert.ok(Number.isFinite(app.run(`_tsRefused.get('${HLS(1)}')`)));
});

test('a .ts channel that refuses always gets no more time', async () => {
  const app = await setup(() => ({status: 403}));
  const at = app.run('Date.now()');
  await playRaw(app);
  for (let i = 0; i < 20 && app.run('liveEngineName()') !== 'native'; i++)
    await app.tick(1000);
  assert.ok(app.run('Date.now()') - at > 3000);
  assert.ok(app.run('_tsHandOverAt') - at < 100);
});

test('the native pipeline gets 20 s, and then the tries count', async () => {
  const app = await setup();
  const r = await playRaw(app);
  await app.send(r, STREAM);
  app.run(`tsStreamFailed(liveEngine.url, 'test', true)`);
  const fail = () => {
    app.run('stopStallWatchdog()');
    app.video.error = {code: 4};
    app.video.dispatchEvent({type: 'error'});
  };
  fail();
  assert.strictEqual(app.run('_reloadAttempts'), 0);
  await app.tick(21000);
  app.run('_reloadAttempts = 0');
  fail();
  assert.strictEqual(app.run('_reloadAttempts'), 1);
});

test('only .ts sources go native for more tracks', async () => {
  for (const [raw, subAuto, native] of [
           [true, true, true], [true, false, false], [false, true, false]]) {
    const app = await setup();
    app.run(`settings.subAuto = ${subAuto};
      var push = TsCutter.prototype.push;
      TsCutter.prototype.push = function(b) {
        push.call(this, b); this.subtitles = true; }`);
    const r = raw ? await playRaw(app) : await app.play(0);
    await app.send(r, STREAM.subarray(0, 188 * 20));  // no segment yet
    assert.strictEqual(
        app.run('liveEngineName()') === 'native', native, `${raw} ${subAuto}`);
    if (!raw || subAuto) continue;
    // The setting changes during the play, and then the other way
    await app.send(r, STREAM);
    const set = (v) =>
        app.run(`settingsRows().find(x => x.id === 'subAuto').set(${v})`);
    set(true);
    await app.tick(500);
    await app.send(
        app.server.requests[app.server.requests.length - 1],
        STREAM.subarray(0, 188 * 20));
    assert.strictEqual(app.run('liveEngineName()'), 'native');
    set(false);
    assert.strictEqual(app.run('_tsRefused.size'), 0);
  }
});

test('many decode errors change the engine', async () => {
  const app = await setup();
  app.run('ShakaError.Code.VIDEO_ERROR = 3016');
  const r = await app.play(0);
  await app.send(r, STREAM);
  const recovered = async (ms) => {
    app.run(`_shakaPlayer.fire('mediasourcerecovered')`);
    await app.flush();
    app.run(`_tsStream && (_tsStream._idle = 0)`);
    app.video.pause();
    await app.tick(ms);
  };
  await recovered(40000);
  await recovered(40000);
  await recovered(1000);
  assert.match(lastLoad(app), /^iptvts/);  // 2 in 1 min
  await recovered(1000);
  app.video.play();  // a failure waits during a pause
  app.video.dispatchEvent({type: 'play'});
  await app.tick(1000);
  await app.flush();
  assert.strictEqual(lastLoad(app), HLS(1));
});

test('the clock is correct after hidden times and new clocks', async () => {
  const app = await setup();
  const r = await app.play(0);
  await app.send(r, STREAM);
  app.run(`var add = (start, duration) => _tsStream._add(
      {data: new Uint8Array(9), start, duration, discontinuity: false})`);
  const first = app.run('_tsStream._total') - 1;
  app.video.pause();
  app.run('_tsStream.hide()');
  await app.tick(100000);
  assert.ok(Math.abs(app.run(`_tsStream.lag(${first})`) - 100) < 1);
  app.run('_tsStream._hidden = false; _tsStream._firstByteAt = 1');
  app.run('add(5000, 4)');  // in real time, with a new clock
  const lag = app.run(`_tsStream.lag(${first})`);
  assert.ok(lag > 88 && lag < 101, String(lag));
  assert.strictEqual(app.run('_tsStream.lag(_tsStream._total)'), 0);
  // The scrub bar uses the same clock
  const total = app.run('_tsStream._total');
  app.run(`_shakaPlayer.range = {start: 0, end: ${total}}`);
  app.video.buffered = {length: 1, start: () => 0, end: () => total};
  app.video.currentTime = total - 1;
  const span = app.run('Date.now() - _liveScrubLimits().bufStart') / 1000;
  assert.ok(Math.abs(span - total - lag) < 0.1, `${span} ${total} ${lag}`);
});

test('the decode errors of a channel do not count for the next', async () => {
  const app = await setup();
  app.run('ShakaError.Code.VIDEO_ERROR = 3016');
  await app.send(await app.play(0), STREAM);
  for (let i = 0; i < 2; i++)
    app.run(`_shakaPlayer.fire('mediasourcerecovered')`);
  await app.send(await app.play(1), STREAM);
  app.run(`_shakaPlayer.fire('mediasourcerecovered')`);
  await app.flush();
  assert.match(lastLoad(app), /^iptvts/);
});

test('files do not stop the .ts streams of their provider', async () => {
  const app = await setup(() => ({length: '5000'}));
  for (let i = 0; i < 4; i++) {
    app.run(
        `channels[${i}].url = 'http://tv/file${i}.ts'; selectChannel(${i})`);
    await app.flush();
    await app.tick(1000);
  }
  assert.strictEqual(
      app.run(`tsLiveUrl('http://tv/live.ts')`), 'http://tv/live.ts');
});

test('a hidden live channel opens no connection', async () => {
  const app = await setup();
  await app.send(await app.play(0), STREAM);
  app.document.hidden = true;
  app.document.dispatchEvent({type: 'visibilitychange'});
  const n = app.server.requests.length;
  await app.tick(200000);
  assert.strictEqual(app.server.requests.length, n);
  assert.strictEqual(app.run('currentChannelIndex'), 0);
});

runTests();

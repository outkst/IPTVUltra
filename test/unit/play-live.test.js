/**
 * @fileoverview Tests of the live player with a stub of Shaka Player: the
 * catch-up position, a paused channel, the selected tracks, the versions of a
 * channel, the captions, and AV sync. One test uses the hls.js of the app.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {loadApp, test, runTests} = require('./play-harness');

// The parts of Shaka Player that live-engine.js uses. `loads` has each load.
const SHAKA = `
class ShakaError extends Error {
  constructor(severity, category, code, ...data) {
    super('shaka ' + code);
    Object.assign(this, {severity, category, code, data});
  }
}
ShakaError.Severity = {RECOVERABLE: 1, CRITICAL: 2};
ShakaError.Category = {NETWORK: 1, MEDIA: 3, MANIFEST: 4, PLAYER: 7};
ShakaError.Code = {BAD_HTTP_STATUS: 1001, HTTP_ERROR: 1002, TIMEOUT: 1003,
  QUOTA_EXCEEDED_ERROR: 3017, HLS_PLAYLIST_HEADER_MISSING: 4015};
class Net {
  registerRequestFilter() {}
  registerResponseFilter(f) { this.onResponse = f; }
}
Net.RequestType = {MANIFEST: 0, SEGMENT: 1};
Net.PluginPriority = {APPLICATION: 3};
Net.schemes = {};
Net.registerScheme = (scheme, plugin) => Net.schemes[scheme] = plugin;
class Operation {
  constructor(promise, onAbort) { this.promise = promise; this.end = onAbort; }
  async abort() { this.end(); }
  static failed(e) {
    const op = new Operation(Promise.reject(e), () => {});
    op.promise.catch(() => {});
    return op;
  }
}
// The requests with no answer: {uri, aborted}
var requests = [];
const send = (uri) => {
  const r = {uri, aborted: false};
  requests.push(r);
  return new Operation(new Promise(() => {}), () => r.aborted = true);
};
var loads = [], texts = [], audios = [], stats = {}, holdLoad = false;
var shaka = {
  polyfill: {installAll() {}},
  util: {Error: ShakaError, AbortableOperation: Operation, StringUtils:
      {fromUTF8: (d) => d, toUTF8: (d) => d}},
  text: {NativeTextDisplayer: class { setTextVisibility() {} }},
  net: {NetworkingEngine: Net,
      HttpFetchPlugin: {isSupported: () => true, parse: send}},
  Player: class {
    constructor() { this.on = {}; this.net = new Net(); this.media = null; }
    static isBrowserSupported() { return true; }
    configure(c) { this.config = c; }
    getConfiguration() {
      return {abr: Object.assign({defaultBandwidthEstimate: 1e6},
          this.config.abr), streaming: {bufferingGoal: 1}};
    }
    getStats() { return stats; }
    addEventListener(t, f) { (this.on[t] = this.on[t] || []).push(f); }
    fire(t, detail) { (this.on[t] || []).forEach(f => f({detail})); }
    getNetworkingEngine() { return this.net; }
    getMediaElement() { return this.media; }
    async attach(v) { this.media = v; }
    async load(url, start) {
      loads.push({url, start});
      if (holdLoad) await Net.schemes.http(url).promise;
      texts.forEach(t => t.active = false);
      audios.forEach((t, i) => t.active = i === 0);
      Object.assign(this.media, {readyState: 4, currentTime: start || 0,
        paused: false});
      this.media.attrs.src = 'blob:x';
    }
    async detach() {
      Object.assign(this.media, {readyState: 0, currentTime: 0});
      delete this.media.attrs.src;
      this.media = null;
    }
    isBuffering() { return false; }
    getTextTracks() { return texts; }
    getAudioTracks() { return audios; }
    getVariantTracks() { return []; }
    selectTextTrack(t) { texts.forEach(x => x.active = x === t); }
    selectAudioTrack(t) { audios.forEach(x => x.active = x === t); }
    seekRange() { return {start: 0, end: 0}; }
  }
};`;
const NETWORK_ERROR =
    `new ShakaError(2, 1, 1001, 'http://p/seg.ts', 502, '', {}, 1)`;
const REFRESH_ERROR =
    `new ShakaError(1, 1, 1001, 'http://p/x.m3u8', 509, '', {}, 0)`;

/** 2 versions of 1 channel. The first one has an archive. */
async function setup() {
  const app = loadApp({now: Date.parse('2026-12-31T20:00:00Z')});
  app.run(SHAKA);
  app.run(`_xt = {base: 'http://p', user: 'u', pass: 'p', u: 'u', pw: 'p',
      epgOffsetMin: 0};
    currentPlaylistType = 'xtream';
    channels = [
      {name: 'ESPN HD', url: 'http://p/live/u/p/1.m3u8', streamId: 1,
       archive: 3, tvgId: 'espn', group: ''},
      {name: 'ESPN FHD', url: 'http://p/live/u/p/2.m3u8', streamId: 2,
       archive: 0, tvgId: 'espn', group: ''}];
    buildChannelIndexMap();
    currentFilteredChannels = channels;`);
  app.fire = async (error) => {
    app.run(`_shakaPlayer.fire('error', ${error})`);
    await app.flush();
  };
  return app;
}
/** A catch-up that is at 40 min. */
async function catchupAt40(played = true) {
  const app = await setup();
  app.run(`startCatchup(0, {start: Date.now() - 7200000,
      stop: Date.now() - 3600000, title: 'Film'})`);
  await app.flush();
  if (played) {
    app.video.currentTime = 2400;
    app.run('liveEngine.segments = 400');
  }
  return app;
}
async function metadata(app) {
  app.video.readyState = 1;
  app.video.dispatchEvent({type: 'loadedmetadata'});
  await app.flush();
}

test('a catch-up keeps its position after a network error', async () => {
  const app = await catchupAt40();
  await app.fire(NETWORK_ERROR);
  assert.match(app.video.src, /\/timeshift\/.*\.ts$/);
  await metadata(app);
  assert.strictEqual(app.video.currentTime, 2400);
  // The archive played as HLS: the next catch-up uses HLS again
  assert.strictEqual(app.run('catchupExt()'), 'm3u8');
});

test(
    'a catch-up that did not start as HLS uses .ts for the session',
    async () => {
      const app = await catchupAt40(false);
      await app.fire(NETWORK_ERROR);
      assert.strictEqual(app.run('catchupExt()'), 'ts');
    });

test(
    'a catch-up keeps its position when the error occurs in a hidden app',
    async () => {
      const app = await catchupAt40();
      const show = async (on) => {
        app.document.hidden = !on;
        app.document.dispatchEvent({type: 'visibilitychange'});
        await app.flush();
      };
      await show(false);
      await app.fire(NETWORK_ERROR);
      await show(true);
      assert.strictEqual(app.run('loads.length'), 2);
      assert.strictEqual(app.run('loads[1].start'), 2400);
    });

test(
    'a paused live channel stays paused when the playlist refresh fails',
    async () => {
      const app = await setup();
      app.run('selectChannel(0)');
      await app.flush();
      const loads = app.run('loads.length');
      app.video.pause();
      for (let i = 0; i < 4; i++) await app.fire(REFRESH_ERROR);
      assert.strictEqual(app.video.paused, true);
      assert.strictEqual(app.run('loads.length'), loads);
      // After you resume, the channel starts again
      app.video.play();
      await app.fire(REFRESH_ERROR);
      assert.strictEqual(app.run('loads.length'), loads);
      await app.fire(REFRESH_ERROR);
      assert.strictEqual(app.run('loads.length'), loads + 1);
    });

test('a paused live channel stays paused when the relay restarts', async () => {
  const app = await setup();
  app.run('selectChannel(0)');
  await app.flush();
  const refresh = async (seq) => {
    app.run(`var res = {uri: 'http://r/x.m3u8', data: '#EXTM3U\\n' +
            '#EXT-X-MEDIA-SEQUENCE:${seq}\\n#EXTINF:10,\\n/s${seq}.ts\\n'};
          _shakaPlayer.net.onResponse(0, res)`);
    await app.flush();
    return app.run('res.data');
  };
  const good = await refresh(500);
  const loads = app.run('loads.length');
  app.video.currentTime = 300;
  app.video.pause();
  for (const seq of [0, 1, 2]) assert.strictEqual(await refresh(seq), good);
  assert.strictEqual(app.video.paused, true);
  assert.strictEqual(app.video.currentTime, 300);
  assert.strictEqual(app.run('loads.length'), loads);
  // After you resume, the channel starts again at the next refresh
  app.video.play();
  await refresh(3);
  assert.strictEqual(app.run('loads.length'), loads + 1);
  await refresh(4);
  assert.strictEqual(app.run('loads.length'), loads + 1);
});

/** Selects a row of the tracks menu. */
const pick = (app, cond) => app.run(`livePlayer.active = true;
    openVodTracks();
    vodPlay.tracksFocus = vodPlay.tracksItems.findIndex(t => ${cond});
    activateVodTrack()`);
const active = (app, list) =>
    app.run(`${list}.filter(t => t.active).map(t => t.id).join()`);
const loadAgain = async (app, code) => {
  app.run(code);
  await app.flush();
  // New track objects, as after a load
  app.run(`texts = texts.map(t => ({...t, id: t.id + 10}));
      audios = audios.map(t => ({...t, id: t.id + 10}));
      _shakaPlayer.fire('trackschanged')`);
};
test(
    'the selected captions and audio stay after a reload of the channel',
    async () => {
      const app = await setup();
      app.run('selectChannel(0)');
      await app.flush();
      app.run(`texts = [
           {id: 1, language: 'en', label: '', originalTextId: 'CC1',
            mimeType: 'application/cea-608', active: false},
           {id: 2, language: 'en', label: '', originalTextId: 'CC3',
            mimeType: 'application/cea-608', active: false}];
         audios = [{id: 1, language: 'en', label: '', active: true},
           {id: 2, language: 'es', label: '', active: false}];
         _shakaPlayer.fire('trackschanged')`);
      assert.strictEqual(active(app, 'texts'), '');
      pick(app, `t.kind === 'sub' && t.shaka && t.shaka.id === 2`);
      pick(app, `t.kind === 'audio' && t.shaka.id === 2`);
      await loadAgain(app, `reloadStream(true, 'watchdog')`);
      assert.strictEqual(active(app, 'texts'), '12');
      assert.strictEqual(active(app, 'audios'), '12');
      // "Off" also stays, when the settings start the subtitles
      app.run(`settings.subAuto = true; settings.subLang = 'any'`);
      pick(app, `t.kind === 'sub' && !t.shaka`);
      await loadAgain(app, `reloadStream(true, 'watchdog')`);
      assert.strictEqual(active(app, 'texts'), '');
      // A change of the subtitle settings applies
      app.run('reapplySubtitlePrefs()');
      assert.strictEqual(active(app, 'texts'), '21');
      // A different channel starts with the settings
      pick(app, `t.kind === 'sub' && !t.shaka`);
      await loadAgain(app, `selectChannel(1)`);
      assert.strictEqual(active(app, 'texts'), '31');
      assert.strictEqual(active(app, 'audios'), '31');
    });

/** hls.js with a stub network. `en` has more attributes of the first track. */
async function hlsApp(en) {
  const media = (type, name, lang, more) =>
      `#EXT-X-MEDIA:TYPE=${type},GROUP-ID="g",NAME="${name}",LANGUAGE="${
          lang}",AUTOSELECT=YES,${more}URI="/${type}${lang}.m3u8"\n`;
  const master = '#EXTM3U\n' + media('AUDIO', 'English', 'en', 'DEFAULT=YES,') +
      media('AUDIO', 'Spanish', 'es', '') +
      media('SUBTITLES', 'English', 'en', en) +
      media('SUBTITLES', 'Spanish', 'es', '') +
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000,CODECS="avc1.4d401f,mp4a.40.2",' +
      'AUDIO="g",SUBTITLES="g"\n/v.m3u8\n';
  const list = '#EXTM3U\n#EXT-X-TARGETDURATION:10\n' +
      '#EXT-X-MEDIA-SEQUENCE:5\n#EXTINF:10,\n/5.ts\n';
  class Xhr {
    open(method, url) {
      this.url = this.responseURL = url;
      this.readyState = 1;
    }
    setRequestHeader() {}
    getResponseHeader() {
      return null;
    }
    getAllResponseHeaders() {
      return '';
    }
    abort() {
      this.stopped = true;
    }
    send() {
      setImmediate(() => {
        if (this.stopped || /\.ts/.test(this.url)) return;
        this.status = 200;
        this.response = this.responseText =
            /live/.test(this.url) ? master : list;
        for (this.readyState = 2; this.readyState <= 4; this.readyState += 2)
          this.onreadystatechange && this.onreadystatechange();
      });
    }
  }
  class SourceBuffer {
    appendBuffer() {}
    remove() {}
  }
  class MediaSource {
    static isTypeSupported() {
      return true;
    }
    addEventListener() {}
    removeEventListener() {}
  }
  class Url extends URL {
    static createObjectURL() {
      return 'blob:1';
    }
    static revokeObjectURL() {}
  }
  const app = loadApp({
    realTime: true,
    globals: {XMLHttpRequest: Xhr, SourceBuffer, MediaSource, URL: Url}
  });
  app.video.addTextTrack = () =>
      ({mode: 'hidden', cues: [], addCue() {}, removeCue() {}});
  const dir =
      process.env.APP_DIR || path.join(__dirname, '..', '..', 'IPTVUltra');
  app.run('globalThis.self = globalThis');
  app.run(fs.readFileSync(path.join(dir, 'hls.min.js'), 'utf8'));
  app.run(`settings.liveEngine = 'hls'; currentPlaylistType = 'm3u';
    channels = [{name: 'A', url: 'http://p/live.m3u8', group: '', tvgId: ''}];
    buildChannelIndexMap();
    currentFilteredChannels = channels;`);
  /** Runs `code`, and waits for the tracks of the next hls.js. */
  app.load = async (code) => {
    app.run(`globalThis.oldHls = liveEngine.hls; ${code}`);
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 10));
      if (app.run(`!!liveEngine.hls && liveEngine.hls !== oldHls &&
              liveEngine.hls.subtitleTracks.length === 2`))
        break;
    }
    await new Promise((r) => setTimeout(r, 20));
  };
  app.tracks = () => app.run(`[liveEngine.hls.subtitleTrack,
      liveEngine.hls.subtitleDisplay, liveEngine.hls.audioTrack].join()`);
  return app;
}
for (const en of ['', 'DEFAULT=YES,'])
  test(
      `hls.js: the selected captions stay after a reload${
          en && ' (with a default track)'}`,
      async () => {
        const app = await hlsApp(en);
        await app.load('selectChannel(0)');
        assert.strictEqual(app.tracks(), '-1,false,0');
        pick(app, `t.kind === 'sub' && t.hls === 1`);
        pick(app, `t.kind === 'audio' && t.hls === 1`);
        assert.strictEqual(app.tracks(), '1,true,1');
        await app.load(`reloadStream(true, 'watchdog')`);
        assert.strictEqual(app.tracks(), '1,true,1');
        // "Off" also stays
        pick(app, `t.kind === 'sub' && t.hls === -1`);
        await app.load(`reloadStream(true, 'watchdog')`);
        assert.strictEqual(app.tracks(), '-1,false,1');
        // The setting that starts the subtitles
        app.run(`settings.subAuto = true; settings.subLang = 'any';
            _livePick.sub = undefined`);
        await app.load(`reloadStream(true, 'watchdog')`);
        assert.strictEqual(app.tracks(), '0,true,1');
      });

test(
    'a version that failed gets a new try after 5 min of good playback',
    async () => {
      const app = await setup();
      app.run('selectChannel(0)');
      await app.flush();
      const playing = () => app.run('currentChannelIndex');
      const stall = async () => {
        const i = playing();
        for (let n = 0; n < 200 && playing() === i; n++) await app.tick(1000);
      };
      const play = async (secs) => {
        for (let i = 0; i < secs; i++) {
          app.video.currentTime++;
          await app.tick(1000);
        }
      };
      await stall();
      assert.strictEqual(playing(), 1);
      await play(60);
      assert.strictEqual(app.run('_altTried.size'), 2);
      await play(300);
      await stall();
      assert.strictEqual(playing(), 0);
    });

test('sentence case of captions with accents', () => {
  const app = loadApp();
  for (const [a, b] of [
           ['ÁNDALE YA. ÉL ES MI HERMANO.', 'Ándale ya. Él es mi hermano.'],
           ['¿ÉL VIENE?', '¿Él viene?'],
           ['ÊTES-VOUS PRÊT ?', 'Êtes-vous prêt ?'],
           ['IL A OBÉI.', 'Il a obéi.'],
           ['I THINK I\'M OK.', 'I think I\'m ok.'],
           ['>> THE FIRST DOWN. A 2ND RUN.', '>> The first down. A 2nd run.']])
    assert.strictEqual(
        app.run(`_capSentenceEnd = true; captionSentenceCase(${
            JSON.stringify(a)})`),
        b);
});

/** A rooted TV. `tv` has its sound settings. */
async function rooted(tv, storage) {
  const service = {
    request(uri, {parameters: {command}, onSuccess}) {
      const m = /settingsservice\/(\w+) '(.*)'$/.exec(command);
      if (m && m[1] === 'setSystemSettings')
        Object.assign(tv, JSON.parse(m[2]).settings);
      onSuccess({stdoutString: m ? JSON.stringify({settings: tv}) : 'hb-ok'});
    }
  };
  const app = loadApp({storage, globals: {webOS: {service}}});
  await app.run('hbProbe()');
  return app;
}
test(
    'AV sync: the TV gets its value back after the app stopped with no event',
    async () => {
      const tv = {avSync: 'off', avSyncSpeaker: '5', soundOutput: 'tv_speaker'};
      const storage = {};
      let app = await rooted(tv, storage);
      await app.run('avSyncApply(10)');
      await app.run('avSyncApply(20)');
      assert.strictEqual(tv.avSyncSpeaker, '20');
      // The app stops here. The next run:
      app = await rooted(tv, storage);
      await app.run('avSyncApply(20)');
      assert.strictEqual(tv.avSyncSpeaker, '20');
      await app.run('avSyncRestore()');
      assert.deepStrictEqual([tv.avSync, tv.avSyncSpeaker], ['off', '5']);
      assert.strictEqual(storage.iptv_avsync_orig, undefined);
    });

test(
    'AV sync: a value that you set on the TV after such a stop stays',
    async () => {
      const tv = {avSync: 'on', avSyncSpeaker: '7', soundOutput: 'tv_speaker'};
      const app = await rooted(tv, {
        iptv_avsync_orig: JSON.stringify({
          key: 'avSyncSpeaker',
          set: '20',
          orig: {avSync: 'off', avSyncSpeaker: '5'}
        })
      });
      await app.run('avSyncApply(20)');
      await app.run('avSyncRestore()');
      assert.deepStrictEqual([tv.avSync, tv.avSyncSpeaker], ['on', '7']);
    });

test(
    'a channel change stops the request of the channel that starts',
    async () => {
      const app = await setup();
      app.run('settings.bestVersion = false; holdLoad = true');
      app.run('selectChannel(0)');
      await app.flush();
      assert.strictEqual(app.run('requests.length'), 1);
      assert.strictEqual(app.run('requests[0].aborted'), false);
      app.run('holdLoad = false; selectChannel(1)');
      await app.flush();
      assert.strictEqual(app.run('requests[0].aborted'), true);
      // The failed load of the first channel is not an error of the second one
      assert.strictEqual(app.run('_hlsBroken.size'), 0);
      await app.tick(400);  // QUICK_ZAP_MS
      await app.flush();
      assert.strictEqual(
          app.run('loads[loads.length - 1].url'), 'http://p/live/u/p/2.m3u8');
      assert.strictEqual(app.run('liveEngineName()'), 'Shaka Player');
      assert.strictEqual(app.run('_shakaStopping'), null);
      assert.strictEqual(app.run('_shakaRequests.size'), 0);
    });

test('Shaka Player starts with the last measured speed', async () => {
  const app = await setup();
  app.run('selectChannel(0)');
  await app.flush();
  const speed = (bps) => {
    app.run(`stats = {estimatedBandwidth: ${bps}}; noteShakaSpeed(_shakaPlayer)`);
    return app.run('_shakaSpeed');
  };
  assert.strictEqual(speed('NaN'), 0);
  assert.strictEqual(speed(1e6), 0);  // the start value, not a measurement
  assert.strictEqual(speed(4e7), 4e7);
  assert.strictEqual(speed(4.1e7), 4e7);  // a small change
  assert.strictEqual(speed(2e7), 2e7);
  assert.strictEqual(
      app.run('shakaConfig(300).abr.defaultBandwidthEstimate'), 2e7);
  assert.strictEqual(
      app.run('shakaConfig(300).streaming.inaccurateManifestTolerance'), 0);
  assert.strictEqual(
      app.run('shakaConfig(300, true).streaming.inaccurateManifestTolerance'),
      2);
});

test('the best version is the same with and without the index', async () => {
  const app = await setup();
  const same = app.run(`(() => {
    const tags = ['HD', 'FHD', '4K', 'SD', ''], sizes = [480, 720, 1080, 2160];
    let n = 7;
    const rnd = (k) => ((n = (n * 48271) % 2147483647) >> 8) % k;
    channels = [];
    for (let i = 0; i < 600; i++)
      channels.push({name: ('Channel ' + rnd(90) + ' ' + tags[rnd(5)]).trim(),
        url: 'http://p/live/u/p/' + i + '.m3u8', streamId: i,
        tvgId: rnd(3) ? 'id' + rnd(90) : '',
        group: rnd(9) ? 'News' : 'PPV EVENTS'});
    _activePlaylistKey = 'x:test';
    buildChannelIndexMap();
    for (let i = 0; i < 200; i++)
      _streamTech['x:test|s:' + rnd(600)] =
          {w: 1, h: sizes[rnd(4)], fps: rnd(2) ? 50 : 25, at: 1};
    const quick = channels.map((c, i) => {
      _altIndex = null;
      _altSources.clear();
      return betterMeasuredVersion(i);
    });
    alternateSources(0);
    const full = channels.map((c, i) => betterMeasuredVersion(i));
    return [quick.join() === full.join(), quick.some((i) => i >= 0)];
  })()`);
  assert.deepStrictEqual([...same], [true, true]);
});

test('a channel number that cannot be longer tunes after 0.7 s', async () => {
  const app = await setup();
  const longer = (nums, digits) => app.run(`(() => {
    _chanByNum = new Map(${JSON.stringify(nums)}.map((n) => [n, 0]));
    return longerChannelNumber('${digits}');
  })()`);
  assert.strictEqual(longer([5, 52, 530], '5'), true);
  assert.strictEqual(longer([5, 52, 530], '52'), false);
  assert.strictEqual(longer([5, 52, 530], '053'), true);
  assert.strictEqual(longer([5, 52, 530], '0'), true);
  assert.strictEqual(longer([5, 52, 530], '9'), false);
  // All digits of an incorrect number go into 1 number
  app.run(`_chanByNum = new Map([[99, 0], [999, 1]]);
      mainApp.style.display = 'flex'; var got = [];
      selectChannel = (i) => got.push(i);
      digitEntryAllowed = () => true`);
  for (let k = 0; k < 5; k++) {
    app.run('onDigitKey(9)');
    await app.tick(300);
  }
  await app.tick(3000);
  assert.strictEqual(app.run('got.join()'), '');
  for (let k = 0; k < 3; k++) app.run('onDigitKey(9)');
  await app.tick(600);
  assert.strictEqual(app.run('got.join()'), '');
  await app.tick(200);
  assert.strictEqual(app.run('got.join()'), '1');
});

runTests();

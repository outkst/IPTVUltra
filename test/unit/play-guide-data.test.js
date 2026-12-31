/**
 * @fileoverview Tests of the guide data and the playlist data: the Xtream
 * channel list, the EPG requests, XMLTV, the EPG timezone, and the redaction of
 * secrets.
 */
const assert = require('assert');
const {loadApp, test, runTests} = require('./play-harness');

const HOUR = 3600000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const reply = (body, status = 200) => new Response(
    typeof body === 'string' ? body : JSON.stringify(body), {status});
/** A request with no answer. It stops only when the app aborts it. */
const noAnswer = (init) => new Promise((_, reject) => {
  if (init && init.signal)
    init.signal.addEventListener(
        'abort', () => reject(new DOMException('aborted', 'AbortError')));
});
const xmlTime = (t) =>
    new Date(t).toISOString().replace(/[-:T]/g, '').slice(0, 14) + ' +0000';
/** A program of 2 h that starts `h` hours from now. */
const prog = (id, title, h = -1, stop = true) => {
  const s = Date.now() + h * HOUR;
  return `<programme start="${xmlTime(s)}"${
      stop ? ` stop="${xmlTime(s + 2 * HOUR)}"` :
             ''} channel="${id}"><title>${title}</title></programme>`;
};
const CHANNELS =
    '<tv><channel id="A&amp;E.us"><display-name>x</display-name></channel>' +
    '<channel id="cnn.us"><display-name>y</display-name></channel>';
const now = (app, i) => app.run(`(() => {
  const p = getCurrentProgramme(channels[${i}].tvgId, channels[${i}]);
  return p ? p.title : null;
})()`);

/** A provider with 2 channels in 2 categories. `net` can change the answers. */
function provider(net) {
  const streams = [
    {num: 1, name: 'US: A&E', stream_id: 1, epg_channel_id: 'A&E.us'},
    {num: 2, name: 'US: CNN', stream_id: 2, epg_channel_id: 'cnn.us'}
  ].map((s, i) => ({...s, category_id: String(i + 1), ...(net.over || {})}));
  return async (url, init) => {
    net.log.push(url);
    if (/get_live_categories/.test(url))
      return net.cats ? net.cats(init) : reply([
        {category_id: '1', category_name: 'Shows'},
        {category_id: '2', category_name: 'News'}
      ]);
    if (/get_live_streams/.test(url)) return reply(streams);
    if (/get_short_epg/.test(url))
      return net.epg ? net.epg(init) : reply({epg_listings: []});
    if (/epg\d?\.xml/.test(url)) return net.xml(url);
    return net.auth ? net.auth(init) : reply({user_info: {auth: 1}});
  };
}
async function xtream(net, opt = {}) {
  net.log = [];
  const app = loadApp({realTime: true, fetch: provider(net), ...opt});
  await app.run(`loadXtreamPlaylist('http://p', 'u', 'pw', '')`);
  return app;
}
const KEY = 'x:http://p|u';

for (const [what, cats] of [
         ['HTTP 502', () => reply('<html>', 502)], ['no list', () => reply({})],
         ['an empty list', () => reply([])],
         ['a network error', () => Promise.reject(new Error('net'))]])
  test(
      `a refresh keeps the groups when the categories give ${what}`,
      async () => {
        const net = {};
        const app = await xtream(net);
        await sleep(5);
        const at = app.stores.playlists.get(KEY).at;
        assert.ok(at > 0);
        net.cats = cats;
        await app.run('refreshPlaylistInBackground(true)');
        await sleep(5);
        assert.strictEqual(
            app.run(`channels.map(c => c.group).join()`), 'Shows,News');
        const rec = app.stores.playlists.get(KEY);
        assert.strictEqual(rec.at, at);
        assert.strictEqual(rec.channels[1].group, 'News');
      });

test(
    'a first load with no categories shows the channels, and the next start ' +
        'loads the list again',
    async () => {
      const app = await xtream({cats: () => reply('x', 502)});
      await sleep(5);
      assert.strictEqual(app.run('channels.length'), 2);
      assert.strictEqual(app.stores.playlists.get(KEY).at, 0);
    });

test('numbers in the name and the EPG id become text', async () => {
  const net = {over: {epg_channel_id: 10035, name: 360}};
  const app = await xtream(net);
  assert.strictEqual(app.run('channels.length'), 2);
  assert.strictEqual(app.run('channels[0].tvgId'), '10035');
  app.run(`searchChannels('a')`);
  app.run('alternateSources(0)');
  // Also a list from the cache of an earlier version
  app.run(`applyXtreamChannels([{name: 1917, tvgId: 501, group: '',
      streamId: 9}], 'http://p', 'u', 'pw', true, 'UTC')`);
  app.run(`searchChannels('a')`);
  app.run('alternateSources(0)');
});

test('EPG requests with no answer stop, and the queue continues', async () => {
  const net = {epg: noAnswer};
  const app = await xtream(net);
  app.run('NET_ANSWER_MS = 250');
  app.run(`queueEpgFetch(['A&E.us', 'cnn.us'], true)`);
  await sleep(180);
  assert.strictEqual(app.run('_epgInFlight'), 2);
  await sleep(400);
  assert.strictEqual(app.run('_epgInFlight'), 0);
  assert.strictEqual(app.run(`_epgFetchMeta.get('cnn.us').status`), 'error');
});

test(
    'a different playlist does not wait for the EPG requests of the previous ' +
        'one',
    async () => {
      const net = {epg: noAnswer};
      const app = await xtream(net);
      app.run(`queueEpgFetch(['A&E.us', 'cnn.us'], true)`);
      await sleep(150);
      assert.strictEqual(app.run('_epgInFlight'), 2);
      app.run('goToHomeScreen()');
      await sleep(5);
      assert.strictEqual(app.run('_epgInFlight'), 0);
    });

test('a login with no answer ends with an error', async () => {
  const net = {auth: noAnswer, log: []};
  const app = loadApp({realTime: true, fetch: provider(net)});
  app.run('NET_ANSWER_MS = 30');
  app.run(`void loadXtreamPlaylist('http://p', 'u', 'pw', '')`);
  await sleep(100);
  assert.strictEqual(app.run('isLoading'), false);
  assert.match(
      app.els.startStatusMessage.textContent, /the server does not answer/);
});

test('a slow list that continues to send data does not stop', async () => {
  const app = loadApp({
    realTime: true,
    fetch: async () => new Response(new ReadableStream({
      async start(ctl) {
        for (const s of ['\ufeff', '\u00e9'.repeat(3), 'b', 'c']) {
          await sleep(25);
          ctl.enqueue(new TextEncoder().encode(s));
        }
        ctl.close();
      }
    }))
  });
  assert.strictEqual(
      await app.run(`netFetch('http://x', 60, netText)`),
      '\u00e9\u00e9\u00e9bc');
});

const b64 = (s, enc = 'utf8') => Buffer.from(s, enc).toString('base64');
test('Base64 titles in each script, and with no letter', () => {
  const app = loadApp();
  const decode = (s) => app.run(`decodeBase64Field(${JSON.stringify(s)})`);
  for (const t
           of ['1923', '24', '9-1-1', '300', 'News', 'E!', 'Новости', 'الأخبار',
               '新聞', 'Ειδήσεις', 'Café Olé', 'M*A*S*H', 'Line 1\r\nLine 2',
               'A long description with 1 bad\u0002 character in the text.'])
    assert.strictEqual(decode(b64(t)), t);
  assert.strictEqual(decode(b64('Café Olé', 'latin1')), 'Café Olé');
  assert.strictEqual(decode(b64('¿Qué pasó?', 'latin1')), '¿Qué pasó?');
  for (const t
           of ['1923', '2024', 'News', 'Kids', 'Football', 'Seinfeld',
               'Survivor', 'Simpsons', 'Hannibal', ''])
    assert.strictEqual(decode(t), t);
});

const OK_XML = CHANNELS + prog('A&amp;E.us', 'Storage Wars') +
    prog('cnn.us', 'Newsroom') + '</tv>';
const CDATA_XML =
    '<tv><channel id="n1"><display-name><![CDATA[US: CNN]]></display-name>' +
    '</channel><channel id="A&amp;E.us"><display-name/></channel>' +
    prog('n1', '<![CDATA[Newsroom]]>') +
    prog('A&amp;E.us', ' <![CDATA[ Tom & Jerry <3 ]]> ') + '</tv>';
for (const [what, opt] of [
         ['', {}],
         [' (no TextDecoderStream)', {without: ['TextDecoderStream']}]])
  test(`Xtream XMLTV: an id with an entity, and CDATA${what}`, async () => {
    const net = {xml: () => reply(OK_XML)};
    const app = await xtream(net, opt);
    assert.strictEqual(
        await app.run(`loadXtreamXmltv(['http://e/epg.xml'])`), 2);
    assert.strictEqual(now(app, 0), 'Storage Wars');
    assert.strictEqual(now(app, 1), 'Newsroom');
    net.xml = () => reply(CDATA_XML);
    await app.run(`loadXtreamXmltv(['http://e/epg.xml'])`);
    assert.strictEqual(now(app, 0), 'Tom & Jerry <3');
    assert.strictEqual(now(app, 1), 'Newsroom');
  });

test('Xtream XMLTV: programs with no stop attribute', async () => {
  const xml = CHANNELS + prog('cnn.us', 'Old', -30, false) +
      prog('cnn.us', 'Over', -4, false) + prog('cnn.us', 'Before', -3, false) +
      prog('cnn.us', 'Now', -0.5, false) + prog('cnn.us', 'Next', 1, false) +
      '</tv>';
  const app = await xtream({xml: () => reply(xml)});
  await app.run(`loadXtreamXmltv(['http://e/epg.xml'])`);
  assert.strictEqual(
      app.run(`xmltvProgsOf('cnn.us').map(p => p.title).join()`),
      'Before,Now,Next');
  assert.strictEqual(
      app.run(`(() => { const l = xmltvProgsOf('cnn.us');
        return (l[1].stop - l[2].start) + '|' + (l[2].stop - l[2].start); })()`),
      `0|${HOUR}`);
});

test(
    'an empty title element does not take the text of the next element', () => {
      const app = loadApp();
      const p =
          app.run(`xmltvProgramme('<programme start="20300101000000 +0000" ' +
      'stop="20300101010000 +0000"><title/><title lang="en">B</title>' +
      '<desc></desc>', 0, 9e12)`);
      assert.strictEqual(p.title, 'B');
      assert.strictEqual(p.desc, '');
    });

test(
    '1 XMLTV source with an error: its programs stay, and the next try is soon',
    async () => {
      let fail = false;
      const net = {
        xml: (u) => /epg1/.test(u) ?
            (fail ? reply('x', 503) :
                    reply(CHANNELS + prog('cnn.us', 'Main') + '</tv>')) :
            reply(CHANNELS + prog('A&amp;E.us', 'Second') + '</tv>')
      };
      const app = await xtream(net);
      const load = () => app.run(
          `loadXtreamXmltv(['http://e/epg1.xml', 'http://e/epg2.xml'])`);
      const wait = () => app.run('_xmltv.due') - Date.now();
      await load();
      assert.ok(wait() > 11.9 * HOUR);
      fail = true;
      await load();
      assert.strictEqual(now(app, 0), 'Second');
      assert.strictEqual(now(app, 1), 'Main');
      assert.ok(wait() <= 0.5 * HOUR, `${wait()}`);
      assert.ok(
          app.stores.playlists.get('xmltv|' + KEY).due < Date.now() + HOUR);
      await load();
      assert.ok(wait() > 0.9 * HOUR && wait() <= HOUR, `${wait()}`);
      fail = false;
      await load();
      assert.ok(wait() > 11.9 * HOUR);
    });

const M3U = '#EXTM3U\n#EXTINF:-1 tvg-id="A&E.us",US: A&E\nhttp://x/1\n' +
    '#EXTINF:-1 tvg-id="cnn.us",US: CNN\nhttp://x/2\n';
test('M3U XMLTV: an id with an entity, and CDATA', async () => {
  let xml = OK_XML;
  const app = loadApp(
      {realTime: true, fetch: async (u) => reply(/m3u/.test(u) ? M3U : xml)});
  await app.run(`loadM3UFromUrl('http://p/a.m3u', 'http://e/epg.xml')`);
  await app.run(`epgM3uLoad('http://e/epg.xml')`);
  assert.strictEqual(now(app, 0), 'Storage Wars');
  assert.strictEqual(now(app, 1), 'Newsroom');
  xml = CDATA_XML;
  await app.run(`epgM3uLoad('http://e/epg.xml')`);
  assert.strictEqual(now(app, 0), 'Tom & Jerry <3');
  assert.strictEqual(now(app, 1), 'Newsroom');
});

test(
    'M3U XMLTV: a first download that fails or does not end gets a new try',
    async () => {
      let answer = () => reply('x', 503), tries = 0;
      const app = loadApp({
        fetch: async (u, init) => {
          if (/m3u/.test(u)) return reply(M3U);
          tries++;
          return answer(init);
        }
      });
      app.run(`void loadM3UFromUrl('http://p/a.m3u', 'http://e/epg.xml')`);
      for (let i = 0; i < 20; i++) await app.tick(10);
      assert.strictEqual(app.run('channels.length'), 2);
      await app.tick(5000);
      assert.strictEqual(tries, 1);
      answer = noAnswer;
      await app.tick(3 * 60000);
      assert.strictEqual(tries, 2);
      assert.strictEqual(app.run('epgLoading'), true);
      answer = () => reply('x', 503);
      await app.tick(16 * 60000);
      assert.strictEqual(tries, 3);
      // Then each 30 min
      await app.tick(25 * 60000);
      assert.strictEqual(tries, 3);
      answer = () => {
        const t = app.run('Date.now()');
        return reply(`<tv><programme start="${xmlTime(t - HOUR)}" stop="${
            xmlTime(
                t +
                HOUR)}" channel="cnn.us"><title>Back</title></programme></tv>`);
      };
      await app.tick(8 * 60000);
      assert.strictEqual(tries, 4);
      assert.strictEqual(now(app, 1), 'Back');
      await app.tick(60 * 60000);
      assert.strictEqual(tries, 4);
    });

test('the EPG timezone is correct on the days of a DST change', () => {
  const app = loadApp();
  const cases = [
    ['America/New_York', '2027-03-14T01:30', '2027-03-14T06:30'],
    ['America/New_York', '2027-03-14T03:30', '2027-03-14T07:30'],
    ['America/New_York', '2027-03-14T06:30', '2027-03-14T10:30'],
    ['America/New_York', '2026-11-01T00:30', '2026-11-01T04:30'],
    ['America/New_York', '2026-11-01T02:30', '2026-11-01T07:30'],
    ['America/New_York', '2026-11-01T05:30', '2026-11-01T10:30'],
    ['Europe/Berlin', '2027-03-28T01:30', '2027-03-28T00:30'],
    ['Europe/Berlin', '2027-03-28T03:30', '2027-03-28T01:30'],
    ['America/New_York', '2027-07-01T12:00', '2027-07-01T16:00']
  ];
  for (const extra of [0, 30])
    for (const [zone, wall, utc] of cases) {
      app.run(`_epgTz = '${zone}'; _epgDst = 'auto';
          _epgExtraMs = ${extra} * 60000; _epgShiftOn = true`);
      const w = Date.parse(wall + 'Z');
      const got = app.run(`epgShiftTime(${w})`);
      assert.strictEqual(
          new Date(got - extra * 60000).toISOString().slice(0, 16), utc,
          `${zone} ${wall}`);
      assert.strictEqual(app.run(`epgUnshiftTime(${got})`), w, wall);
    }
});

test('redactCredentials removes each form of a secret', () => {
  const app = loadApp();
  const r = (s) => app.run(`redactCredentials(${JSON.stringify(s)})`);
  const id = '0b7e2c1a-93f4-4b1e-8a55-6f0c9d2e7711';
  assert.strictEqual(
      r(`m:https://host:8/${id}/playlist.m3u`),
      'm:https://host:8/***/playlist.m3u');
  assert.strictEqual(
      r('m:http://h/list.m3u?api_key=abc&u=bob&x=1'),
      'm:http://h/list.m3u?api_key=***&u=***&x=***');
  assert.strictEqual(r('m:http://h/list.m3u'), 'm:http://h/list.m3u');
  assert.strictEqual(r('m:demo'), 'm:demo');
  assert.strictEqual(r('x:http://h|bob'), 'x:http://h|***');
  assert.strictEqual(
      r('News HD http://h/news/1.ts'), 'News HD http://h/news/1.ts');
  for (const s
           of ['m:https://h/s/SECRETtok3n/list.m3u8',
               'u:http://h/play/SECRET/ts', `u:http://h/get/SECRET${id}`,
               'm:http://SECRET:pw@h/a.m3u',
               'Live start: http://h/live/SECRET/SECRET/12.ts',
               `Cannot open http://h/s/SECRET${id}/1.ts`,
               'see http://h/a?apikey=SECRET&auth=SECRET'])
    assert.doesNotMatch(r(s), /SECRET/, s);
  app.run(`noteStreamFail('x', 'y', 'bad http://h/a.ts?key=SECRET')`);
  assert.strictEqual(
      app.run('_lastStreamFail.reply'), 'bad http://h/a.ts?key=***');
});

test('the start page shows its message as text', () => {
  const app = loadApp();
  for (const args of ['true', 'false, true', 'false']) {
    app.run(`updateStartStatus('Kids <new> & co', ${args})`);
    assert.match(
        app.els.startStatusMessage.textContent, /^\S+ Kids <new> & co$/);
    assert.strictEqual(app.els.startStatusMessage.innerHTML, '');
  }
});

runTests();

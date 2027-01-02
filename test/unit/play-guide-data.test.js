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

/**
 * The app with stub timers. `load` starts the playlist. `net` also gets the
 * time of the app.
 */
async function loaded(net, load, now = Date.parse('2026-12-31T12:00:00Z')) {
  const app = loadApp(
      {now, fetch: (url, init) => net(url, init, app.run('Date.now()'))});
  app.run(`void ${load}`);
  for (let i = 0; i < 60; i++) await app.tick(200);
  return app;
}
const minutes = async (app, n) => {
  for (let i = 0; i < n; i++) await app.tick(60000);
};

test(
    'after a failed category request, the open app loads the groups soon',
    async () => {
      const net = {cats: () => reply('x', 502), log: []};
      const app = await loaded(
          provider(net), `loadXtreamPlaylist('http://p', 'u', 'pw', '')`);
      const groups = () => app.run(`channels.map(c => c.group).join()`);
      assert.strictEqual(groups(), ',');
      // A refresh with the same failure
      await minutes(app, 2);
      assert.strictEqual(groups(), ',');
      delete net.cats;
      await minutes(app, 35);
      assert.strictEqual(groups(), 'Shows,News');
      const n = net.log.length;
      await minutes(app, 60);
      assert.strictEqual(
          net.log.slice(n).filter(u => /get_live_streams/.test(u)).length, 0);
    });

test('a provider with no categories gets no request each 30 min', async () => {
  const net = {cats: () => reply([]), log: []};
  const app = await loaded(
      provider(net), `loadXtreamPlaylist('http://p', 'u', 'pw', '')`);
  await minutes(app, 120);
  assert.strictEqual(net.log.filter(u => /get_live_streams/.test(u)).length, 1);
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
               'A long description with 1 bad\u0002 character in the text.',
               'N/A', 'S1:', '(R)', 'A+E', 'CNN\n', 'HBO\r\n', 'ESPN2\n'])
    assert.strictEqual(decode(b64(t)), t);
  assert.strictEqual(decode(b64('Café Olé', 'latin1')), 'Café Olé');
  assert.strictEqual(decode(b64('¿Qué pasó?', 'latin1')), '¿Qué pasó?');
  for (const t
           of ['1923', '2024', 'News', 'Kids', 'Football', 'Seinfeld',
               'Survivor', 'Simpsons', 'Hannibal', 'ESPN', 'FOX8', 'HGTV',
               'SULLIVAN', 'WEEK', ''])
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

const xmlFile = (t, names) => '<tv>' +
    names
        .map(
            (n, i) => `<channel id="x${i}"><display-name>${
                n}</display-name></channel>`)
        .join('') +
    names
        .map(
            (n, i) => `<programme start="${xmlTime(t - HOUR)}" stop="${
                xmlTime(t + 5 * HOUR)}" channel="x${i}"><title>Show of ${
                n}</title></programme>`)
        .join('') +
    '</tv>';
const m3uFile = (names, group = 'G', query = '') => '#EXTM3U\n' +
    names
        .map(
            (n, i) => `#EXTINF:-1 group-title="${group}",${n}\nhttp://p/${
                i}.ts${query}\n`)
        .join('');
const LOAD_M3U = `loadM3UFromUrl('http://p/list.m3u', 'http://p/epg.xml')`;

test(
    'M3U guide by name: it stays when a refresh changes the stream URLs',
    async () => {
      let token = 1, names = ['BBC One HD'], epg = 0;
      const app = await loaded(async (url, init, t) => {
        if (!/epg/.test(url))
          return reply(m3uFile(names, 'UK', `?token=${token}`));
        epg++;
        return reply(xmlFile(t, ['BBC One', 'BBC Two']));
      }, LOAD_M3U);
      assert.strictEqual(now(app, 0), 'Show of BBC One');
      token = 2;
      names = ['BBC One HD', 'BBC Two'];
      const n = epg;
      app.run('void refreshPlaylistInBackground(true)');
      for (let i = 0; i < 10; i++) await app.tick(100);
      assert.match(app.run('channels[0].url'), /token=2/);
      assert.strictEqual(epg, n);
      assert.strictEqual(now(app, 0), 'Show of BBC One');
      // Also a channel that is new in the list
      assert.strictEqual(now(app, 1), 'Show of BBC Two');
      app.run('goToHomeScreen()');
      assert.strictEqual(app.run('_epgNameMap'), null);
    });

test('M3U guide by name: a different channel gets no guide', async () => {
  const names = [
    'US: ESPN+ HD', 'FOX (KTTV)', 'RU| Матч ТВ 1', 'US: ESPN FHD',
    'FOX (KDKA) HD', 'RU| Первый 1 HD', 'BBC One (1080p) [Not 24/7]'
  ];
  const app = await loaded(
      async (url, init, t) => reply(
          /epg/.test(url) ?
              xmlFile(
                  t, ['US: ESPN', 'FOX (KDKA)', 'RU| Первый 1', 'BBC One']) :
              m3uFile(names)),
      LOAD_M3U);
  assert.deepStrictEqual(names.map((_, i) => now(app, i)), [
    null, null, null, 'Show of US: ESPN', 'Show of FOX (KDKA)',
    'Show of RU| Первый 1', 'Show of BBC One'
  ]);
  // The channels do not become versions of each other through the id
  assert.strictEqual(app.run('alternateSources(3).length'), 0);
  // An id that an earlier version of the app put in the cache
  app.run(`channels[0].tvgId = 'x0'; channels[0].tvgIdFromName = true;
    applyEpgNameFallback(_epgNameMap)`);
  assert.strictEqual(now(app, 0), null);
  assert.strictEqual(app.run('alternateSources(3).length'), 0);
});

/**
 * The titles that the channels of an M3U list get from an XMLTV file. An XMLTV
 * channel is a name, or [name, id].
 */
async function guideByName(names, xmltv) {
  const app = await loaded(async (url, init, t) => {
    if (!/epg/.test(url)) return reply(m3uFile(names));
    let xml = xmlFile(t, xmltv.map((x) => [].concat(x)[0]));
    xmltv.forEach((x, i) => {
      if (Array.isArray(x)) xml = xml.split(`"x${i}"`).join(`"${x[1]}"`);
    });
    return reply(xml);
  }, LOAD_M3U);
  const titles = names.map((_, i) => now(app, i));
  return {app, titles: titles.map((t) => t && t.replace('Show of ', ''))};
}

test('M3U guide by name: all marks of the picture quality', async () => {
  const names = [
    '(1080i)', '(1080p50)', '(Full HD)', '(8K)', '(HDR)', '(4K HDR)', '(HQ)',
    '(LQ)', '[FHD 60fps]', '(HD 50fps)', '(FHD/HEVC)', '(Backup 2)', '(FHD+)',
    '\ua730\u029c\u1d05', '\ua731\u1d05', '(720p) [Not 24/7]'
  ].map((q) => 'CNN ' + q);
  const {titles} = await guideByName(names, ['CNN']);
  assert.deepStrictEqual(titles, names.map(() => 'CNN'));
  // These brackets have other words
  const other = ['CNN (HD Asia)', 'CNN (4)', 'CNN (HDTV)', 'CNN (Vipers)'];
  assert.deepStrictEqual(
      (await guideByName(other, ['CNN'])).titles, other.map(() => null));
});

test(
    'M3U guide by name: a country or East in brackets, when it is clear',
    async () => {
      for (const [names, xmltv, want] of [
               [
                 ['BBC One (UK)', 'CNN (US) HD', '[US] ESPN HD', 'AMC (East)'],
                 ['BBC One', 'CNN', 'ESPN', 'AMC'],
                 ['BBC One', 'CNN', 'ESPN', 'AMC']
               ],
               // The full name is first
               [['CNN (US)'], ['CNN', 'CNN (US)'], ['CNN (US)']],
               // 2 channels with the name
               [['CNN (US)'], [['CNN', 'a'], ['CNN HD', 'b']], [null]],
               // A different country in the file: its name or its id
               [['CNN (US)'], ['CNN (UK)'], [null]],
               [
                 ['CNN (US)', 'ITV (UK)'],
                 [['CNN', 'CNN.uk'], ['ITV', 'ITV.gb']], [null, 'ITV']
               ],
               // The playlist has 2 of them
               [['CNN (US)', 'CNN (UK)'], ['CNN'], [null, null]],
               [['CNN (US)', 'CNN'], ['CNN'], [null, 'CNN']],
               [
                 ['CNN (US)', 'CNN (UK)', 'CNN HD'], [['CNN', 'CNN.us2']],
                 ['CNN', null, 'CNN']
               ],
               [['CNN (US)', 'CNN HD (USA)'], ['CNN'], ['CNN', 'CNN']],
               [['CNN (US) (UK)'], ['CNN'], [null]],
               // Different feeds and different channels
               [['AMC (East)', 'AMC (West)'], ['AMC'], ['AMC', null]],
               [['AMC (East)'], ['AMC (West)'], [null]],
               [['HBO (E)', 'HBO (W)'], ['HBO'], [null, null]],
               [['ESPN+ (US)', 'ESPN'], ['ESPN'], [null, 'ESPN']], [
                 ['FOX (WPGH)', 'FOX (KTTV)'], ['FOX', 'FOX (WPGH)'],
                 ['FOX (WPGH)', null]
               ]]) {
        const {app, titles} = await guideByName(names, xmltv);
        assert.deepStrictEqual(titles, want, `${names} / ${xmltv}`);
        // Different channels do not become versions through the id
        want.forEach((w, i) => {
          if (!w)
            assert.strictEqual(
                app.run(`alternateSources(${i}).length`), 0, names[i]);
        });
      }
    });

test(
    'M3U with no EPG URL: the program of an event name starts and stops',
    async () => {
      const app = await loaded(
          async () => reply(m3uFile(
              ['A vs B start:2026-12-31 18:00:00 stop:2026-12-31 20:00:00'])),
          `loadM3UFromUrl('http://p/list.m3u', '')`,
          Date.parse('2026-12-31T17:55:00Z'));
      const panel = app.document.getElementById('epgNowNext');
      assert.match(panel.innerHTML, />NEXT</);
      await minutes(app, 60);
      assert.match(panel.innerHTML, />NOW</);
      await minutes(app, 120);
      assert.strictEqual(panel.style.display, 'none');
    });

test(
    'M3U XMLTV: a new try after a failure shows no message until it is good',
    async () => {
      let ok = false;
      const app = await loaded(
          async (url, init, t) => !/epg/.test(url) ?
              reply(m3uFile(['BBC One'])) :
              ok ? reply(xmlFile(t, ['BBC One'])) :
                   reply('x', 404),
          `(() => {
            globalThis.toasts = [];
            const show = showEPGToast;
            showEPGToast = (m, type, label) => {
              if (!label) toasts.push(type);
              show(m, type, label);
            };
            ${LOAD_M3U};
          })()`);
      assert.strictEqual(app.run('toasts.join()'), 'loading,error');
      await minutes(app, 120);
      assert.ok(app.run('_epgM3uTries') > 4);
      assert.strictEqual(app.run('toasts.join()'), 'loading,error');
      ok = true;
      await minutes(app, 31);
      assert.strictEqual(app.run('toasts.join()'), 'loading,error,success');
      assert.strictEqual(now(app, 0), 'Show of BBC One');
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

test('a playlist that you delete during its load stays deleted', async () => {
  for (const xtream of [false, true]) {
    for (const act of ['removePlaylist(0)', 'clearAllPlaylists()']) {
      const answers = [];
      const body = (u) => /get_live_categories/.test(u) ?
          '[{"category_id":1,"category_name":"G"}]' :
          /get_live_streams/.test(u) ?
          '[{"name":"C1","stream_id":1,"category_id":1}]' :
          /player_api/.test(u) ? '{"user_info":{"auth":1}}' :
                                 '#EXTM3U\n#EXTINF:-1,C1\nhttp://h/SECRET/1.ts';
      const app = loadApp({
        fetch: (u) => new Promise(
            (res) => answers.push(() => res(reply(body(String(u)))))),
        globals: {Response}
      });
      const p = xtream ?
          {type: 'xtream', url: 'http://h', username: 'u', password: 'SECRET'} :
          {name: 'A', url: 'http://h/a.m3u?password=SECRET'};
      app.run(`savedPlaylists = [${JSON.stringify(p)}, {name: 'B', url: 'b'}];
        cacheDeleteKeys = () => {}; var put = [];
        IDBKeyRange.lowerBound = (a) => a;
        cachePut = async (s, k) => put.push(k);
        savePlaylistsToStorage();
        ${
          xtream ? `loadXtreamPlaylist('http://h', 'u', 'SECRET', '')` :
                   `loadM3UFromUrl(savedPlaylists[0].url)`}`);
      await app.tick(100);
      assert.strictEqual(app.run('isLoading'), true);
      app.run(act);
      for (let i = 0; i < 20; i++) {
        while (answers.length) answers.shift()();
        await app.flush();
        await app.tick(200);
      }
      const what = `${xtream} ${act}`;
      assert.doesNotMatch(
          JSON.stringify(app.storage), /SECRET|http:\/\/h/, what);
      assert.strictEqual(app.run('put.length + channels.length'), 0, what);
      assert.strictEqual(app.run('isLoading'), false, what);
    }
  }
});

test('a delete stops the requests of an Xtream playlist', async () => {
  const app = loadApp({fetch: (u, init) => noAnswer(init)});
  app.run(`IDBKeyRange.lowerBound = (a) => a;
    savedPlaylists = [{type: 'xtream', url: 'http://h', username: 'u',
      password: 'p'}, {name: 'B', url: 'b'}];
    loadXtreamPlaylist('http://h', 'u', 'p', '')`);
  await app.tick(100);
  app.run('removePlaylist(0)');
  for (let i = 0; i < 5; i++) await app.flush();
  assert.strictEqual(app.run('isLoading'), false);
  assert.doesNotMatch(app.els.startStatusMessage.textContent, /Error/);
});

runTests();

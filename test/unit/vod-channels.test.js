/**
 * @fileoverview Channels: the versions by name, the event names, the favorites
 * with a new URL, the refresh of an open list, and the deleted playlists.
 */
const assert = require('assert');
const {boot, test, runTests} = require('./vod-harness');

/** True when the app takes 2 names as versions of 1 channel. */
function sameChannel(run, a, b) {
  run(`channels = ${JSON.stringify([a, b])}.map((name, i) => (
      {name, tvgId: '', group: 'G', url: 'http://h/' + i}));
    buildChannelIndexMap();`);
  return run('alternateSources(0).length') === 1;
}

test('different channels are not versions of each other', () => {
  const {run} = boot();
  for (const [a, b] of [
         ['US: ESPN HD', 'US: ESPN+ FHD'], ['AMC HD', 'AMC+ HD'],
         ['US: FOX (WPGH) HD', 'US: FOX (KTTV) FHD'],
         ['HBO (East)', 'HBO (West)'], ['HBO (E)', 'HBO (W)'],
         ['AR| الجزيرة HD', 'AR| العربية FHD'],
         ['RU| Первый канал FHD', 'RU| Матч ТВ HD'],
         ['ITV HD', 'ITV HD+1'], ['Canal HD', 'Canal⁺ HD'],
         ['CNN (US)', 'CNN (UK)'], ['BBC One (UK)', 'BBC One HD']])
    assert.strictEqual(sameChannel(run, a, b), false, `${a} / ${b}`);
});

test('the versions of 1 channel stay versions', () => {
  const {run} = boot();
  for (const [a, b] of [
         ['US: ESPN HD', 'US| ESPN FHD'], ['BBC One HD', 'bbc-one 1080p'],
         ['CNN', 'CNN [backup]'], ['CNN HD', 'CNN (FHD)'],
         ['US: ESPN HD', 'US: ESPN ᵁᴴᴰ ³⁸⁴⁰ᴾ'], ['US: ESPN', 'US: ESPN ʀᴀᴡ'],
         ['US: ESPN (D)', 'US: ESPN (H)'], ['TNT', 'TNT (60FPS)'],
         ['RTL HD', 'RTL HD+'], ['Canal+ HD', 'Canal⁺ FHD'],
         ['RU| Матч ТВ', 'RU| Матч ТВ HD'], ['⚽️ Sport 1', 'Sport 1 HD'],
         ['BBC One', 'BBC One (720p) [Not 24/7]'],
         ['TRT World (1080i)', 'TRT World HD'], ['CNN (HDR)', 'CNN FHD'],
         ['CNN [FHD 60fps]', 'CNN (Backup 2)'],
         ['CNN \ua730\u029c\u1d05', 'CNN HD']])
    assert.strictEqual(sameChannel(run, a, b), true, `${a} / ${b}`);
});

test('a name with only quality tags or symbols has no versions', () => {
  const {run} = boot();
  assert.strictEqual(sameChannel(run, '### HD', '--- FHD'), false);
});

test('an event channel with no tvg-id gets its program from its name', () => {
  const {run} = boot();
  const t = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
  const name = `A vs B start:${t(Date.now() - 6e5)} stop:${
      t(Date.now() + 6e5)}`;
  run(`channels = [{name: ${JSON.stringify(name)}, tvgId: '', group: 'PPV',
                    url: 'http://h/1'}];
    buildChannelIndexMap();`);
  assert.strictEqual(
      run(`(getCurrentProgramme('', channels[0]) || {}).title`), 'A vs B');
  assert.strictEqual(run('_eventProgsById.size'), 0);
});

/** An M3U playlist with favorites, then a new list with other URLs. */
function m3u(run, before, after, favs) {
  run(`_activePlaylistKey = 'm:http://h/list'; currentPlaylistType = 'm3u';
    channels = ${JSON.stringify(before)};
    buildChannelIndexMap();
    favoriteIds = new Set(${JSON.stringify(favs)});
    getPlaylistState(_activePlaylistKey).favs = [...favoriteIds];
    replaceChannelList(${JSON.stringify(after)});`);
}
const ch = (name, url, tvgId = '', group = 'News') =>
    ({name, url, tvgId, group, tvgLogo: ''});

test('a favorite follows its channel to a new URL, in the same sequence',
     () => {
       const {run, store} = boot();
       m3u(run,
           [ch('WTAE', 'http://h/1?t=a', 'w'), ch('KDKA', 'http://h/2?t=a'),
            ch('Old', 'http://h/3?t=a', 'o')],
           [ch('KDKA', 'http://h/2?t=b'), ch('WTAE', 'http://h/1?t=b', 'w'),
            ch('New name', 'http://h/3?t=b', 'o')],
           ['u:http://h/3?t=a', 'u:http://h/1?t=a', 'u:http://gone/']);
       assert.strictEqual(
           run('favoriteChannels().map(c => c.name).join()'), 'New name,WTAE');
       assert.deepStrictEqual(
           JSON.parse(store.iptv_playlist_state)['m:http://h/list'].favs,
           ['u:http://h/3?t=b', 'u:http://h/1?t=b', 'u:http://gone/']);
     });

test('a favorite does not go to a channel that is not certain', () => {
  const {run} = boot();
  // 2 new channels with the name
  m3u(run, [ch('WTAE', 'http://h/1')],
      [ch('WTAE', 'http://h/8'), ch('WTAE', 'http://h/9')], ['u:http://h/1']);
  assert.strictEqual(run('[...favoriteIds].join()'), 'u:http://h/1');
  // 2 old channels with the name, and only 1 stays with a new URL
  m3u(run, [ch('WTAE', 'http://h/1'), ch('WTAE', 'http://h/2')],
      [ch('WTAE', 'http://h/9')], ['u:http://h/1']);
  assert.strictEqual(run('[...favoriteIds].join()'), 'u:http://h/1');
  // Only the HD version stays: it is not the FHD favorite
  m3u(run, [ch('W FHD', 'http://h/1', 'w'), ch('W HD', 'http://h/2', 'w')],
      [ch('W HD', 'http://h/9', 'w')], ['u:http://h/1']);
  assert.strictEqual(run('[...favoriteIds].join()'), 'u:http://h/1');
  // The other channel with the name was in the old list
  m3u(run, [ch('WTAE', 'http://h/1'), ch('WTAE', 'http://h/2')],
      [ch('WTAE', 'http://h/2')], ['u:http://h/1']);
  assert.strictEqual(run('[...favoriteIds].join()'), 'u:http://h/1');
});

test('Recent, the last channel, and the quality follow to a new URL', () => {
  const {run, store} = boot();
  const list = (t) =>
      [ch('A', `http://h/1?t=${t}`), ch('ESPN HD', `http://h/2?t=${t}`, 'e'),
       ch('ESPN FHD', `http://h/3?t=${t}`, 'e'), ch('B', `http://h/4?t=${t}`)];
  run(`_activePlaylistKey = 'm:http://h/list'; currentPlaylistType = 'm3u';
    channels = ${JSON.stringify(list('a'))};
    buildChannelIndexMap();
    for (const i of [3, 0, 2]) {
      lastChannelIndex = currentChannelIndex;
      currentChannelIndex = i;
      noteRecentChannel(channels[i]);
      noteSelectedChannel();
    }
    currentChannelIndex = lastChannelIndex = -1;
    _streamTech['m:other|u:http://h/3?t=a'] = {w: 1, h: 1, fps: 1, at: 1};
    _streamTech['m:http://h/list|u:http://h/3?t=a'] =
        {w: 1920, h: 1080, fps: 60, at: 2};
    _streamTech['m:http://h/list|u:http://gone/'] = {w: 1, h: 1, fps: 1, at: 3};
    replaceChannelList(${JSON.stringify(list('b'))});`);
  assert.strictEqual(
      run('recentChannels().map(c => c.name).join()'), 'ESPN FHD,A,B');
  const ps = JSON.parse(store.iptv_playlist_state)['m:http://h/list'];
  assert.strictEqual(ps.lastChannel.url, 'http://h/3?t=b');
  assert.strictEqual(ps.prevChannel.url, 'http://h/1?t=b');
  assert.strictEqual(run('bestVersionOf(1)'), 2);
  assert.deepStrictEqual(Object.keys(JSON.parse(store.iptv_stream_tech)), [
    'm:other|u:http://h/3?t=a', 'm:http://h/list|u:http://h/3?t=b',
    'm:http://h/list|u:http://gone/'
  ]);
});

test('Recent and the last channel stay after an Xtream password change', () => {
  const {run} = boot();
  const load = (pass) => run(`channels = ['HD', 'FHD', 'B'].map((name, i) => (
      {name, tvgId: i < 2 ? 'e' : '', group: 'G', streamId: i + 1,
       url: 'http://h/live/u/${pass}/' + (i + 1) + '.m3u8'}));
    channelIndexMap = new Map();
    buildChannelIndexMap();`);
  run(`_activePlaylistKey = 'x:http://h|u'; currentPlaylistType = 'xtream'`);
  load('old');
  run(`noteRecentChannel(channels[2]); noteRecentChannel(channels[1]);
    lastChannelIndex = 2; currentChannelIndex = 1; noteSelectedChannel();
    currentChannelIndex = lastChannelIndex = -1;`);
  load('new');
  assert.strictEqual(run('recentChannels().map(c => c.name).join()'), 'FHD,B');
  run(`var played = -1; selectChannel = (i) => {
    played = currentChannelIndex = i;
  }; selectInitialChannel()`);
  assert.strictEqual(run('played'), 1);
  assert.strictEqual(run('lastChannelIndex'), 2);
  // 1 entry for 1 channel
  run('noteRecentChannel(channels[1])');
  assert.strictEqual(
      run('getPlaylistState(_activePlaylistKey).recent.length'), 2);
});

test('a saved search finds the program of an event with no tvg-id', () => {
  const {run} = boot();
  const t = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
  const name = `Pitt vs WVU start:${t(Date.now() - 6e5)} stop:${
      t(Date.now() + 6e5)}`;
  run(`channels = [{name: 'Pitt TV', tvgId: '', group: 'G', url: 'http://h/0'},
      {name: ${JSON.stringify(name)}, tvgId: '', group: 'PPV',
       url: 'http://h/1'}];
    buildChannelIndexMap();
    var m = ssMatch(ssCompile(['Pitt']), 1);`);
  assert.strictEqual(run('m.nowCount'), 1);
  assert.strictEqual(run('m.result[0] === channels[1]'), true);
});

test('an open list refreshes after 6 h, and waits 30 min after a failure',
     () => {
       const {run, intervals} = boot();
       run(`var asked = 0;
         refreshPlaylistInBackground = async (f) => { asked += f ? 100 : 1; };
         _activePlaylistKey = 'm:http://h/list'; isLoading = false;
         _playlistCacheAt = Date.now() - 5 * 3600000;`);
       const minute = () => {
         for (const t of intervals)
           if (/playlistRefreshTick/.test(String(t.f))) t.f();
       };
       minute();
       assert.strictEqual(run('asked'), 0);
       run('_playlistCacheAt = Date.now() - 7 * 3600000; catsOpen = true');
       minute();
       assert.strictEqual(run('asked'), 0);
       run('catsOpen = false; livePlayer.active = true');
       minute();
       assert.strictEqual(run('asked'), 0);
       run('livePlayer.active = false');
       minute();
       minute();
       assert.strictEqual(run('asked'), 1);
       run('_playlistAutoAt -= 31 * 60000');
       minute();
       assert.strictEqual(run('asked'), 2);
     });

// All the data that the app stores for 2 playlists, and the general data
const DEL_A = 'http://h/get.php?username=bob&password=pw';
const DEL_B = 'http://h/b.m3u';
function bootWithData(extra = {}) {
  const A = 'm:' + DEL_A, B = 'm:' + DEL_B;
  const both = (f) => JSON.stringify({...f(A), ...f(B)});
  const h = boot({
    iptv_playlists: JSON.stringify([
      {name: 'A', url: DEL_A, epgUrl: ''}, {name: 'B', url: DEL_B, epgUrl: ''}
    ]),
    last_m3u_url: DEL_A,
    iptv_last_playlist: A,
    iptv_favorites: '["old"]',
    iptv_settings: JSON.stringify({clock: '24'}),
    iptv_playlist_state: both((k) => ({
                                [k]: {
                                  favs: ['u:x'],
                                  startGroup: 'all',
                                  recent: [{url: 'http://h/1', tvgId: ''}]
                                }
                              })),
    iptv_stream_tech: both((k) => ({[k + '|u:1']: {w: 1, h: 1, fps: 1}})),
    iptv_vod_favorites: both((k) => ({[k]: {movies: {1: {id: 1}}}})),
    iptv_vod_progress: both((k) => ({[k + '|m:1']: {pos: 5, dur: 9}})),
    iptv_vod_subsync: both((k) => ({[k + '|m:1']: 200})),
    iptv_vod_tech: both((k) => ({[k + '|m:1']: 'HEVC'})),
    ...extra
  });
  h.run(`loadSavedPlaylists(); var deleted = [];
    IDBKeyRange = {bound: (a, b) => a + '..', lowerBound: (a) => 'all'};
    cacheDeleteKeys = (s, keys) => { for (const k of keys)
      deleted.push(s + ' ' + k); };`);
  return h;
}
/** The stored values that have a text. */
const having = (h, text) =>
    Object.keys(h.store).filter((k) => String(h.store[k]).includes(text));

test('a deleted playlist leaves nothing, and the other one stays', () => {
  const h = bootWithData(), before = {...h.store};
  h.run('removePlaylist(0)');
  assert.deepStrictEqual(having(h, 'get.php'), []);
  for (const k of Object.keys(before)) {
    if (!before[k].includes('b.m3u') || k === 'iptv_playlists') continue;
    const want = JSON.parse(before[k]);
    for (const id in want)
      if (id.includes('get.php')) delete want[id];
    assert.deepStrictEqual(JSON.parse(h.store[k]), want, k);
  }
  // The data in the memory too: a later save must not write it again
  assert.strictEqual(
      h.run(`JSON.stringify([playlistState, vodFavs, vodProgress, vodSubSync,
          vodTech, _streamTech]).includes('get.php')`),
      false);
  assert.strictEqual(h.store.iptv_settings, before.iptv_settings);
  assert.strictEqual(
      h.run('deleted.join("\\n")'),
      `playlists m:${DEL_A}\nplaylists xmltv|m:${DEL_A}\nepg m:${DEL_A}|..`);
});

test('the delete button asks first', () => {
  const h = bootWithData();
  h.run(`var asked = [];
    showConfirmDialog = (title, text, yes) => asked.push({text, yes});
    askRemovePlaylist(0)`);
  assert.match(h.run('asked[0].text'), /"A".*favorites/);
  assert.match(h.store.iptv_playlists, /get\.php/);
  h.run('asked[0].yes(); askRemovePlaylist(5)');
  assert.deepStrictEqual(having(h, 'get.php'), []);
  assert.strictEqual(h.run('asked.length + savedPlaylists.length'), 2);
});

test('the last M3U URL of a different playlist stays', () => {
  const h = bootWithData();
  h.run('removePlaylist(1)');
  assert.strictEqual(h.store.last_m3u_url, DEL_A);
  assert.strictEqual(h.store.iptv_last_playlist, 'm:' + DEL_A);
  assert.match(h.store.iptv_playlist_state, /u:x/);
});

test('Clear All leaves only the settings of the app', () => {
  // A playlist that was opened from the Direct URL tab, and not saved
  const C = 'm:http://h/c.m3u?token=abc';
  const h = bootWithData(
      {last_m3u_url: 'http://h/c.m3u?token=abc', iptv_last_playlist: C});
  h.run(`playlistState['${C}'] = {favs: ['u:y']};
    vodProgress['${C}|m:1'] = {pos: 1, dur: 2}; diagLog('channel of h');
    clearAllPlaylists()`);
  for (const text of ['get.php', 'b.m3u', 'c.m3u', 'u:x', 'u:y', 'old'])
    assert.deepStrictEqual(having(h, text), [], text);
  assert.strictEqual(h.store.iptv_settings, JSON.stringify({clock: '24'}));
  assert.strictEqual(h.run('_diagLog.length'), 0);
  assert.strictEqual(h.run('deleted.join("\\n")'), 'playlists all\nepg all');
});

test('a playlist that is saved 2 times keeps its data', () => {
  const h = bootWithData();
  h.run(`savedPlaylists.push({...savedPlaylists[0], name: 'A2'});
    removePlaylist(0)`);
  assert.match(h.store.iptv_playlist_state, /get\.php/);
});

test('a key that is the start of a different key', () => {
  const A = 'x:http://h|bob', B = 'x:http://h|bob|2', C = 'x:http://h|bob2';
  const x = (username) =>
      ({type: 'xtream', url: 'http://h', username, password: 'p'});
  const h = bootWithData({
    iptv_playlists: JSON.stringify([x('bob'), x('bob|2'), x('bob2')]),
    iptv_vod_progress: JSON.stringify(Object.fromEntries(
        [A, B, C].map((k) => [k + '|m:1', {pos: 1, dur: 2}])))
  });
  h.run('removePlaylist(0)');
  assert.deepStrictEqual(
      Object.keys(JSON.parse(h.store.iptv_vod_progress)),
      [B + '|m:1', C + '|m:1']);
  assert.doesNotMatch(h.run('deleted.join()'), /epg/);
});

test('the old favorites and the log go too', () => {
  const h = bootWithData();
  h.run(`diagLog('Favorite added: Secret'); removePlaylist(0)`);
  assert.deepStrictEqual(having(h, 'Secret'), []);
  assert.strictEqual(h.store.iptv_favorites, undefined);
  // A playlist that was not opened since version 3.12 needs them
  const old = bootWithData({iptv_playlist_state: '{}'});
  old.run('removePlaylist(0)');
  assert.strictEqual(old.store.iptv_favorites, '["old"]');
});

test('the best version with many measurements is the same', () => {
  const h = boot();
  let n = 7;
  const R = (k) => (n = n * 16807 % 2147483647) % k;
  for (let round = 0; round < 60; round++) {
    const list = Array.from(
        {length: 4 + R(8)},
        (_, i) => ({
          name: ['ESPN HD', 'ESPN FHD', 'ESPN', 'CNN 4K', 'CNN'][R(5)],
          tvgId: ['espn', 'cnn', ''][R(3)],
          url: 'http://x/' + R(5),  // rows can share a URL
          group: ''
        }));
    h.run(`channels = ${JSON.stringify(list)}; _activePlaylistKey = 'k';
      buildChannelIndexMap(); for (const k in _streamTech) delete _streamTech[k];
      _measuredRows = null;
      channels.forEach((c, i) => { if (i % 2)
        _streamTech['k|' + favIdOf(c, i)] = {w: 1, h: [720, 1080, 2160][i % 3],
          fps: 25, at: 1}; })`);
    for (let i = 0; i < list.length; i++)
      assert.strictEqual(
          h.run(`_altIndex = null; _altSources.clear();
            betterMeasuredVersion(${i})`),
          h.run(`alternateSources(${i}); betterMeasuredVersion(${i})`));
  }
});

test('a deleted Xtream playlist leaves no password in the storage', () => {
  const ref = (n) => ({url: `http://h/live/bob/SECRET/${n}.m3u8`, tvgId: ''});
  const tech = {w: 1, h: 1, fps: 1, at: 1};
  const h = boot({
    iptv_playlists: JSON.stringify([
      {type: 'xtream', url: 'http://h/', username: 'bob', password: 'SECRET'},
      {name: 'B', url: 'http://h/b.m3u'}
    ]),
    iptv_playlist_state: JSON.stringify({
      'x:http://h|bob': {
        favs: ['s:7'], startGroup: 'all', recent: [ref(1)], lastChannel: ref(1),
        prevChannel: ref(2)
      },
      'm:http://h/b.m3u': {recent: [{url: 'http://b/1', tvgId: ''}]}
    }),
    iptv_stream_tech:
        JSON.stringify({'x:http://h|bob|s:1': tech, 'm:http://h/b.m3u|u:b': tech})
  });
  h.run('loadSavedPlaylists(); removePlaylist(0)');
  assert.doesNotMatch(JSON.stringify(h.store), /SECRET|bob/);
  assert.deepStrictEqual(
      JSON.parse(h.store.iptv_playlist_state),
      {'m:http://h/b.m3u': {recent: [{url: 'http://b/1', tvgId: ''}]}});
  assert.deepStrictEqual(
      JSON.parse(h.store.iptv_stream_tech), {'m:http://h/b.m3u|u:b': tech});
});

runTests();

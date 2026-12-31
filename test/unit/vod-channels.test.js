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
         ['ITV HD', 'ITV HD+1'], ['Canal HD', 'Canal⁺ HD']])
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
         ['RU| Матч ТВ', 'RU| Матч ТВ HD'], ['⚽️ Sport 1', 'Sport 1 HD']])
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

test('a deleted playlist leaves no URL with a password and no cache', () => {
  const A = 'http://h/get.php?username=bob&password=pw', B = 'http://h/b.m3u';
  const make = () => {
    const h = boot({
      iptv_playlists: JSON.stringify(
          [{name: 'A', url: A, epgUrl: ''}, {name: 'B', url: B, epgUrl: ''}]),
      last_m3u_url: A,
      iptv_last_playlist: 'm:' + A,
      iptv_playlist_state: JSON.stringify({['m:' + A]: {favs: ['u:x']}})
    });
    h.run(`var deleted = [];
      IDBKeyRange = {bound: (a, b) => a + '..'};
      cacheDeleteKeys = (s, keys) => { for (const k of keys)
        deleted.push(s + ' ' + k); };`);
    return h;
  };
  let h = make();
  h.run('removePlaylist(1)');  // B: the data of A stays
  assert.strictEqual(h.store.last_m3u_url, A);
  assert.strictEqual(h.store.iptv_last_playlist, 'm:' + A);
  assert.strictEqual(
      h.run('deleted.join("\\n")'),
      `playlists m:${B}\nplaylists xmltv|m:${B}\nepg m:${B}|..`);
  for (const act of ['removePlaylist(0)', 'clearAllPlaylists()']) {
    h = make();
    h.run(act);
    assert.strictEqual(h.store.last_m3u_url, undefined, act);
    assert.strictEqual(h.store.iptv_last_playlist, undefined, act);
    assert.ok(h.run('deleted').includes(`playlists m:${A}`), act);
    // The favorites stay
    assert.match(h.store.iptv_playlist_state, /u:x/);
  }
});

runTests();

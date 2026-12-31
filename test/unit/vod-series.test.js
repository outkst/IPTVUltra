/**
 * @fileoverview Series: season 0, the next episode, the Watched marks, and the
 * category answers of the provider.
 */
const assert = require('assert');
const {boot, test, runTests} = require('./vod-harness');

const KEY = 'x:http://p|u';
/** The app with an Xtream playlist and the reply of the next API request. */
function app(stored) {
  const h = boot(stored);
  h.run(`
    _activePlaylistKey = '${KEY}';
    currentPlaylistType = 'xtream';
    vodMode = 'series';
    _xt = {base: 'http://p', u: 'u', pw: 'p', user: 'u', pass: 'p'};
    var reply;
    xtApi = async () => reply;
    var ep = (id, n, s) => ({
      id, episode_num: n, season: s, title: '', info: {duration_secs: 2400}
    });
    var show = {kind: 'series', id: '77', name: 'Show', icon: '', catId: '1'};
    var other = {kind: 'series', id: '5', name: 'Other', icon: '', catId: '1'};
    var otherSeasons = [{num: 1, episodes: Array.from({length: 20}, (_, i) => ({
      id: 'o' + i, num: i + 1, season: 1, title: '', duration: 2400
    }))}];
    var watchOther = (n) => {
      for (let i = 0; i < n; i++) {
        setEpisodeWatched(
            other, otherSeasons[0].episodes[i], otherSeasons, true);
        // The marks of this loop can have the same time
        episodeProgress('5', 'o' + i).at = Date.now() - 1000 + i;
      }
    };
    var playLabel = () => vodDetailButtons()[0].label;
    var playEp = (si, ei) => {
      const s = vodNav.detail.info.seasons;
      startVodPlayback({
        kind: 'episode', item: show, ep: s[si].episodes[ei], season: s[si].num,
        epIdx: ei, seasons: s
      });
      vodPlay.srcSet = true;
      videoPlayer.duration = 2400;
    };`);
  return h;
}
const SPECIALS = `reply = {episodes: {
  "0": [ep(900, 1, 0), ep(901, 2, 0)],
  "1": [ep(1, 1, 1), ep(2, 2, 1)],
  "2": [ep(3, 1, 2)]
}}`;

test('a new series with Specials starts S1 E1 and opens at season 1',
     async () => {
       const {run} = app();
       run(SPECIALS);
       await run('openVodItem(show)');
       assert.strictEqual(run('playLabel()'), '▶ Play S1 E1');
       assert.strictEqual(
           run('vodNav.detail.info.seasons[vodNav.season].num'), 1);
     });

test('season 0: the next episode plays and the series stays in progress',
     async () => {
       const {run} = app();
       run(SPECIALS);
       await run('openVodItem(show)');
       run('playEp(0, 0); videoPlayer.currentTime = 2400; onVodEnded()');
       assert.strictEqual(run('vodNextVisible()'), true);
       assert.strictEqual(run('vodPlay.nextEp.ep.id'), '901');
       assert.strictEqual(run(`continueWatchingItems('series').length`), 1);
       run('vodProgress = {}; stopVodPlayback(false); vodProgress = {}');
       run('playEp(0, 1); videoPlayer.currentTime = 600; saveVodProgress(true)');
       const card = run(
           `buildVodCard(continueWatchingItems('series')[0]).innerHTML`);
       assert.match(card, /S0 E2 · /);
     });

test('an old entry with the season null becomes season 0', () => {
  const e = {
    kind: 'episode', id: '900', epId: '900', seriesId: '77', season: null,
    epNum: 1, watched: true, lastOfSeries: true, pos: 1, dur: 1, at: 1
  };
  const {run} = app(
      {iptv_vod_progress: JSON.stringify({[`${KEY}|e:77:900`]: e})});
  assert.strictEqual(run(`continueWatchingItems('series')[0]._resume.season`), 0);
});

test('an array of seasons keeps the season numbers of the episodes',
     async () => {
       const {run} = app();
       run(`reply = {episodes: [
         [ep(1, 1, 1), ep(2, 2, 1)], [ep(3, 1, 2), ep(4, 2, 2)], [ep(5, 1, 3)]
       ]}`);
       await run('openVodItem(show)');
       assert.strictEqual(
           run('vodNav.detail.info.seasons.map(s => s.num).join()'), '1,2,3');
       run('playEp(1, 0)');
       assert.strictEqual(run('nextEpisode().ep.id'), '4');
     });

test('2 seasons with the same number: the next episode is from the same one',
     async () => {
       const {run} = app();
       run(`reply = {episodes: [
         [ep(1, 1, 1), ep(2, 2, 1)], [ep(3, 1, 1), ep(4, 2, 1)]
       ]}`);
       await run('openVodItem(show)');
       run('playEp(1, 0)');
       assert.strictEqual(run('nextEpisode().ep.id'), '4');
     });

test('the last episode has no next episode and ends the series', async () => {
  const {run} = app();
  run(SPECIALS);
  await run('openVodItem(show)');
  run('playEp(2, 0)');
  assert.strictEqual(run('nextEpisode()'), null);
  run('videoPlayer.currentTime = 2400; onVodEnded()');
  assert.strictEqual(run(`continueWatchingItems('series').length`), 0);
});

test('a mark of a long series keeps the place of the other series', async () => {
  const {run} = app();
  run(`watchOther(15);
    reply = {episodes: {"1": Array.from({length: 308}, (_, i) =>
        ep(1000 + i, i + 1, 1))}};
    showConfirmDialog = (a, b, yes) => yes();`);
  await run('openVodItem(show)');
  run(`vodDetailButtons().find(b => b.id === 'all').act()`);
  assert.strictEqual(
      run(`vodDetailButtons().find(b => b.id === 'all').label`),
      '↺ Mark all unwatched');
  assert.strictEqual(
      run('seriesPlayTarget(other, {seasons: otherSeasons}).ei'), 15);
});

test('at the limit, each series keeps its newest entry', () => {
  const {run} = app();
  run(`watchOther(15);
    for (let i = 0; i < 1500; i++)
      vodProgress['${KEY}|e:77:' + i] = {
        kind: 'episode', seriesId: '77', epId: String(i), watched: true,
        at: Date.now() + 1000 + i
      };
    pruneVodProgress();`);
  assert.strictEqual(run('Object.keys(vodProgress).length'),
                     run('VOD_PROGRESS_MAX'));
  assert.strictEqual(
      run('seriesPlayTarget(other, {seasons: otherSeasons}).ei'), 15);
});

test('more episodes than the limit: the message tells how many marks stay',
     async () => {
       const {run} = app();
       run(`reply = {episodes: {"1": Array.from({length: 1200}, (_, i) =>
             ep(1000 + i, i + 1, 1))}};
         showConfirmDialog = (a, b, yes) => yes();`);
       await run('openVodItem(show)');
       run(`vodDetailButtons().find(b => b.id === 'all').act()`);
       assert.match(
           run(`document.getElementById('epgToastMsg').textContent`),
           /keeps the marks of 1000 of 1200/);
     });

test('Remove from Continue Watching keeps the Watched marks', async () => {
  const {run} = app();
  run(SPECIALS);
  await run('openVodItem(show)');
  run(`watchOther(6); removeVodProgress(continueWatchingItems('series')[0])`);
  assert.strictEqual(run(`continueWatchingItems('series').length`), 0);
  assert.strictEqual(
      run('Object.values(vodProgress).filter(e => e.watched).length'), 6);
  assert.strictEqual(
      run('seriesPlayTarget(other, {seasons: otherSeasons}).ei'), 6);
  // An episode that did not end loses its position, as before
  run('playEp(1, 0); videoPlayer.currentTime = 600; stopVodPlayback(false)');
  assert.strictEqual(run(`continueWatchingItems('series').length`), 1);
  run('removeVodProgress(show)');
  assert.strictEqual(run(`episodeProgress('77', '1')`), null);
  // A new mark shows the series again
  run(`setEpisodeWatched(
      other, otherSeasons[0].episodes[6], otherSeasons, true)`);
  assert.strictEqual(run(`continueWatchingItems('series')[0].id`), '5');
});

test('an empty category answer does not stay and hides the adult titles',
     async () => {
       const {run} = app();
       run(`vodMode = 'movies'; settings.showAdult = false; reply = []`);
       await run(`loadVodCats('movies')`);
       assert.strictEqual(
           run(`vodVisible([{name: 'XXX Movie', genre: 'Adult', catId: '9'}],
                           'movies').length`),
           0);
       run(`reply = {error: 'limit'}`);
       await run(`loadVodCats('movies')`);
       run(`reply = [{category_id: 9, category_name: 'Adults'}]`);
       await run(`loadVodCats('movies')`);
       assert.strictEqual(run('vodCats.length'), 1);
       run('reply = []');
       await run(`loadVodCategory('movies', '9')`);
       run(`reply = [{stream_id: 1, name: 'A', category_id: 9}]`);
       assert.strictEqual(
           (await run(`loadVodCategory('movies', '9')`)).length, 1);
     });

test('a full catalog that is not a list gives an error, not an empty list',
     async () => {
       const {run} = app();
       run(`fetch = async () => ({ok: true, text: async () => '{"e":1}'})`);
       await assert.rejects(run(`loadVodAll('movies')`), /no list/);
       assert.strictEqual(run('vodAll'), null);
     });

test('an empty series answer does not stay', async () => {
  const {run} = app();
  run('reply = {}');
  await run('openVodItem(show)');
  run(SPECIALS);
  await run('openVodItem(show)');
  assert.strictEqual(run('playLabel()'), '▶ Play S1 E1');
});

test('Back from Search all takes the focus from the search box', async () => {
  const {run} = app();
  run(`vodMode = 'movies'; vodCats = []; vodAll = []; vodRecent = []`);
  await run(`openVodList('all')`);
  assert.strictEqual(run('document.activeElement.id'), 'vodSearchInput');
  run(`vodNav.zone = 'content'; openVodList('home')`);
  assert.notStrictEqual(run('document.activeElement.id'), 'vodSearchInput');
  // A search from Home keeps the focus in the box
  run(`focusVodSearch(); vodNav.query = 'x'; applyVodSearch()`);
  assert.strictEqual(run('document.activeElement.id'), 'vodSearchInput');
});

runTests();

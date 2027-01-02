/**
 * @fileoverview Helpers, the streaming XMLTV parser, the IndexedDB cache, and
 * playlist loading.
 */

// ----- Helper Functions -----
function updateStartStatus(
    message, isError = false, isSuccess = false, showProgress = false,
    progressPercent = 0) {
  startStatusMessage.innerHTML = '';
  if (isLoading && !isError && !isSuccess) {
    const spinner = document.createElement('div');
    spinner.className = 'start-status-spinner';
    startStatusMessage.appendChild(spinner);
    startStatusMessage.appendChild(document.createTextNode(` ${message}`));
    startStatusBar.classList.remove(
        'start-status-error', 'start-status-success');
  } else if (isError) {
    startStatusMessage.textContent = `❌ ${message}`;
    startStatusBar.classList.add('start-status-error');
    startStatusBar.classList.remove('start-status-success');
  } else if (isSuccess) {
    startStatusMessage.textContent = `✅ ${message}`;
    startStatusBar.classList.add('start-status-success');
    startStatusBar.classList.remove('start-status-error');
  } else {
    startStatusMessage.textContent = `✨ ${message}`;
    startStatusBar.classList.remove(
        'start-status-error', 'start-status-success');
  }
  if (showProgress) {
    progressBarContainer.style.display = 'block';
    progressBar.style.width = `${progressPercent}%`;
  } else {
    progressBarContainer.style.display = 'none';
    progressBar.style.width = '0%';
  }
}

function showLoading(show, message = 'Loading playlist...') {
  if (show) {
    loadingOverlay.querySelector('.loading-text').innerText = message;
    loadingOverlay.classList.remove('hidden');
  } else {
    loadingOverlay.classList.add('hidden');
  }
}

function setLoadSelectedButtonEnabled(enabled) {
  if (!loadSelectedBtn || loadSelectedBtn.disabled === !enabled) return;
  loadSelectedBtn.disabled = !enabled;
  // The remote moves only through focusableElements, which has only an
  // enabled button. Keep the focus on the same element.
  if (startPage.classList.contains('hidden')) return;
  const el = focusableElements[currentFocusIndex];
  updateFocusableElements();
  const at = focusableElements.indexOf(el);
  if (at >= 0) currentFocusIndex = at;
}

const HTML_ESCAPES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  '\'': '&#39;'
};

/**
 * Escapes text for HTML content and for an attribute value in quotes.
 * @param {*} str The text.
 * @return {string} The escaped text.
 */
function escapeHtml(str) {
  if (!str) return '';
  return String(str).replace(/[&<>"']/g, m => HTML_ESCAPES[m]);
}

// ----- Requests with a time limit -----
// A provider can accept a request and send no answer. webOS can also stop the
// network of a hidden app during a request. fetch() has no time limit, thus
// the app stops a request that gets no data in this time.
// The tests set shorter times (`let`, not `const`).
let NET_ANSWER_MS = 20 * 1000;  // the login and the EPG of 1 channel
// The categories, a channel list, and an XMLTV file: the server can make a
// large file before it sends the first data
let NET_DOWNLOAD_MS = 120 * 1000;
// The details of 1 movie or 1 series: the server can get them from a different
// server, and a long series has many episodes
let NET_DETAILS_MS = 60 * 1000;
/**
 * Sends a request, and stops it when no data comes for `ms`.
 * @param {string} url
 * @param {number} ms The time limit. It starts again when the headers come and
 *     at each call of `kick`.
 * @param {function(!Response, function()): *} read Reads the response. It
 *     calls its second argument (`kick`) for each part of a long download.
 * @param {!AbortSignal=} signal Stops the request.
 * @return {!Promise<*>} The result of `read`.
 */
async function netFetch(url, ms, read, signal) {
  const ctl = new AbortController();
  const stop = () => ctl.abort();
  let timer = 0, late = false;
  const kick = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      late = true;
      stop();
    }, ms);
  };
  if (signal) {
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop);
  }
  kick();
  try {
    const resp = await fetch(url, {signal: ctl.signal});
    kick();
    return await read(resp, kick);
  } catch (e) {
    throw late ? new Error('the server does not answer') : e;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', stop);
  }
}
/**
 * Reads the text of a long download. Response.text() does not tell when data
 * comes.
 * @param {!Response} resp
 * @param {function()} kick See netFetch.
 * @return {!Promise<string>}
 */
async function netText(resp, kick) {
  if (!resp.body) return resp.text();
  const reader = resp.body.getReader(), decoder = new TextDecoder();
  const parts = [];
  while (true) {
    const {done, value} = await reader.read();
    if (done) break;
    kick();
    parts.push(decoder.decode(value, {stream: true}));
  }
  parts.push(decoder.decode());
  return parts.join('');
}

// ----- Streaming Parser (never hangs) -----
// An attribute of an #EXTINF line: a name, then a value in double quotes, in
// single quotes, or with no quotes.
const _RE_EXTINF_ATTR = /([\w-]+)=(?:"([^"]*)"|'([^']*)'|([^\s,"']*))/g;

/**
 * Reads an #EXTINF line. A value in quotes can contain a comma, and a value in
 * double quotes can contain an apostrophe. The name is the text after the
 * first comma outside quotes.
 * @param {string} line The #EXTINF line.
 * @return {{name: ?string, attrs: !Object<string, string>}} The name (null
 *     when the line has no comma) and the attributes, with names in lower case.
 */
function parseExtinf(line) {
  let quote = '';
  let comma = -1;
  for (let k = 8; k < line.length; k++) {
    const c = line[k];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || (c === '\'' && line[k - 1] === '=')) {
      quote = c;
    } else if (c === ',') {
      comma = k;
      break;
    }
  }
  // A quote that does not close: the name is after the last comma
  const lastComma = comma < 0 ? line.lastIndexOf(',') : -1;
  const cut = comma >= 0 ? comma : lastComma >= 8 ? lastComma : -1;
  const head = cut >= 0 ? line.slice(0, cut) : line;
  const attrs = {};
  _RE_EXTINF_ATTR.lastIndex = 0;
  let m;
  while ((m = _RE_EXTINF_ATTR.exec(head))) {
    const key = m[1].toLowerCase();
    if (!(key in attrs))
      attrs[key] = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4];
  }
  return {name: cut >= 0 ? line.slice(cut + 1).trim() : null, attrs};
}

/**
 * @param {string} content The text of the M3U file.
 * @param {function(): boolean=} alive For a background refresh: the parse
 *     writes no start page status, and it stops with null when this gives
 *     false.
 * @return {!Promise<?Array<!Object>>} The channels.
 */
async function parseM3UStreaming(content, alive) {
  const lines = content.split(/\r?\n/);
  const total = lines.length;
  const channelsList = [];
  let current = null;
  let i = 0;
  const BATCH = 5000;
  while (i < total) {
    const end = Math.min(i + BATCH, total);
    for (let j = i; j < end; j++) {
      const line = lines[j].trim();
      if (!line) continue;
      if (line.startsWith('#EXTINF:')) {
        const inf = parseExtinf(line);
        current = {
          name: inf.name === null ? 'Unknown' : copyStr(inf.name),
          tvgId: copyStr(inf.attrs['tvg-id'] || ''),
          tvgLogo: copyStr(inf.attrs['tvg-logo'] || ''),
          group: copyStr((inf.attrs['group-title'] || '').trim()),
          url: ''
        };
      } else if (line.startsWith('#EXTGRP:')) {
        // The group of the next channel, when its #EXTINF has no group-title
        if (current && !current.group)
          current.group = copyStr(line.slice(8).trim());
      } else if (
          !line.startsWith('#') && current &&
          (line.startsWith('http') || line.startsWith('https') ||
           line.startsWith('//'))) {
        current.url = copyStr(line.startsWith('//') ? 'https:' + line : line);
        channelsList.push(current);
        current = null;
      }
    }
    i = end;
    if (alive) {
      if (!alive()) return null;
      await new Promise(r => setTimeout(r, 5));
      continue;
    }
    const percent = Math.min(100, Math.round((i / total) * 100));
    updateStartStatus(
        `Parsing: ${i.toLocaleString()} / ${total.toLocaleString()} lines (${
            channelsList.length.toLocaleString()} found)`,
        false, false, true, percent);
    await new Promise(r => setTimeout(r, 5));
  }
  return channelsList;
}

// ----- Local cache (IndexedDB) -----
// The parsed channel list and the lazily fetched EPG survive relaunches so the
// guide appears at once. A cached list is applied immediately and re-downloaded
// in the background when it is older than PLAYLIST_CACHE_MAX_AGE_MS (or on
// "Refresh playlist now" in Settings); a changed list is swapped in place (same
// channel keeps playing, same group stays). Cached EPG entries show straight
// away and are re-fetched as usual once their TTL has passed. Storage failures
// are silent: everything still works without the cache, only slower.
const CACHE_DB_NAME = 'iptvultra-cache';
const PLAYLIST_CACHE_MAX_AGE_MS = 6 * 3600000;
const EPG_PERSIST_MAX_AGE_MS =
    24 * 3600000;  // older entries are dropped instead of restored
let _cacheDbPromise = null;
let _playlistCacheAt =
    0;  // when the applied channel list was fetched from the provider
let _playlistRefreshing = '';  // the playlist key of the refresh that runs
// The AbortController of the M3U download of the refresh (goToHomeScreen
// aborts it)
let _playlistRefreshCtl = null;
let _m3uSource =
    null;  // { url, epgUrl } of the loaded M3U, for background refresh
function cacheDb() {
  if (_cacheDbPromise) return _cacheDbPromise;
  _cacheDbPromise = new Promise(res => {
    if (typeof indexedDB === 'undefined') return res(null);
    try {
      const req = indexedDB.open(CACHE_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('playlists'))
          db.createObjectStore('playlists');
        if (!db.objectStoreNames.contains('epg')) db.createObjectStore('epg');
      };
      req.onsuccess = () => res(req.result);
      req.onerror = () => res(null);
      req.onblocked = () => res(null);
    } catch (_) {
      res(null);
    }
  });
  return _cacheDbPromise;
}
function cacheGet(store, key) {
  return cacheDb().then(
      db => new Promise(res => {
        if (!db) return res(undefined);
        try {
          const r = db.transaction(store).objectStore(store).get(key);
          r.onsuccess = () => res(r.result);
          r.onerror = () => res(undefined);
        } catch (_) {
          res(undefined);
        }
      }));
}
function cachePut(store, key, value) {
  return cacheDb().then(db => new Promise(res => {
                          if (!db) return res(false);
                          try {
                            const tx = db.transaction(store, 'readwrite');
                            tx.objectStore(store).put(value, key);
                            tx.oncomplete = () => res(true);
                            tx.onerror = () => res(false);
                            tx.onabort = () => res(false);
                          } catch (_) {
                            res(false);
                          }
                        }));
}
// All entries whose key starts with prefix, as [{ k, v }]
function cacheGetPrefix(store, prefix) {
  return cacheDb().then(
      db => new Promise(res => {
        if (!db) return res([]);
        try {
          const out = [];
          const range = IDBKeyRange.bound(prefix, prefix + '￿');
          const cur =
              db.transaction(store).objectStore(store).openCursor(range);
          cur.onsuccess = () => {
            const c = cur.result;
            if (c) {
              out.push({k: c.key, v: c.value});
              c.continue();
            } else
              res(out);
          };
          cur.onerror = () => res(out);
        } catch (_) {
          res([]);
        }
      }));
}
// EPG results are written in small batches (fetches complete in bursts) under
// "<playlistKey>|<tvgId>"
let _epgPersistBatch = new Map();
let _epgPersistTimer = null;
function epgPersist(tvgId, at, progs) {
  if (!_activePlaylistKey || _activePlaylistKey === 'm:demo') return;
  _epgPersistBatch.set(
      _activePlaylistKey + '|' + tvgId,
      {at, progs});  // full key now: the playlist may change before the flush
  if (!_epgPersistTimer) _epgPersistTimer = setTimeout(flushEpgPersist, 1500);
}
function flushEpgPersist() {
  _epgPersistTimer = null;
  const batch = _epgPersistBatch;
  _epgPersistBatch = new Map();
  if (!batch.size) return;
  cacheDb().then(db => {
    if (!db) return;
    try {
      const st = db.transaction('epg', 'readwrite').objectStore('epg');
      for (const [k, v] of batch) {
        if (v.progs && v.progs.length)
          st.put(v, k);
        else
          st.delete(k);
      }
    } catch (_) { /* cache unavailable */
    }
  });
}
// Put cached EPG into the live maps for the playlist just applied and refresh
// whatever is on screen
async function epgRestoreFromCache(key) {
  if (!_epgSweepDone) setTimeout(epgSweepCache, 60000);
  const rows = await cacheGetPrefix('epg', key + '|');
  if (_activePlaylistKey !== key || !rows.length) return 0;
  const now = Date.now();
  const drop = [];  // keys to delete from the store
  const keep = [];
  for (const {k, v} of rows) {
    const tvgId = String(k).slice(key.length + 1);
    if (!tvgId || !v || !Array.isArray(v.progs) || !v.progs.length ||
        !(now - v.at <= EPG_PERSIST_MAX_AGE_MS)) {
      drop.push(k);
      continue;
    }
    keep.push({k, tvgId, v});
  }
  // The newest entries first. The store keeps only the entries that fit in
  // epgData.
  keep.sort((a, b) => b.v.at - a.v.at);
  for (const r of keep.splice(EPG_CACHE_MAX)) drop.push(r.k);
  if (drop.length) cacheDeleteKeys('epg', drop);
  // The restored entries go to the start of the LRU sequence. Thus, the LRU
  // removes them before the entries that a live fetch gave.
  const room = Math.max(0, EPG_CACHE_MAX - epgData.size);
  const restored = [];
  for (const {tvgId, v} of keep) {
    if (restored.length >= room) break;
    const meta = _epgFetchMeta.get(tvgId);
    if (meta && meta.status === 'pending')
      continue;  // a live fetch is already ahead of us
    if (meta && meta.status === 'done' && epgData.has(tvgId) && meta.at >= v.at)
      continue;  // the data in memory is newer
    restored.push({tvgId, v});
  }
  if (!restored.length) return 0;
  const live = [...epgData];
  epgData.clear();
  for (let i = restored.length - 1; i >= 0; i--) {
    const {tvgId, v} = restored[i];
    epgData.set(tvgId, epgShiftProgs(v.progs, 1));  // cache holds provider time
    epgIdMap.set(tvgId.toLowerCase(), tvgId);
    _epgFetchMeta.set(tvgId, {
      at: v.at,
      status: 'done'
    });  // past its TTL it is simply re-fetched when visible
    _epgDirtyIds.add(tvgId);
  }
  for (const [k0, v0] of live)
    if (!epgData.has(k0)) epgData.set(k0, v0);
  flushEpgRowUpdates();
  return restored.length;
}
// Deletes the entries of the EPG store that are older than
// EPG_PERSIST_MAX_AGE_MS, for all playlists. The app does this 1 time in a
// session, after the restore.
let _epgSweepDone = false;
// The sweep reads all of the EPG store. Thus, it runs 1 time in 24 h.
const EPG_SWEEP_KEY = 'iptv_epg_sweep_at';
function epgSweepCache() {
  if (_epgSweepDone) return;
  _epgSweepDone = true;
  let last = 0;
  try {
    last = +localStorage.getItem(EPG_SWEEP_KEY) || 0;
  } catch (_) { /* storage unavailable */
  }
  if (Date.now() - last < 86400000) return;
  storageSet(EPG_SWEEP_KEY, String(Date.now()));
  cacheDb().then(db => {
    if (!db) return;
    try {
      const now = Date.now();
      const cur =
          db.transaction('epg', 'readwrite').objectStore('epg').openCursor();
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c) return;
        const v = c.value;
        if (!v || !(now - v.at <= EPG_PERSIST_MAX_AGE_MS)) c.delete();
        c.continue();
      };
    } catch (_) { /* cache unavailable */
    }
  });
}
function cacheDeleteKeys(store, keys) {
  return cacheDb().then(db => {
    if (!db) return;
    try {
      const st = db.transaction(store, 'readwrite').objectStore(store);
      for (const k of keys) st.delete(k);
    } catch (_) { /* cache unavailable */
    }
  });
}
// Cheap fingerprint of a channel list, to tell whether a refresh changed
// anything
function channelListSignature(list) {
  let h = 0;
  for (const c of list) {
    // A tvgId from applyEpgNameFallback is not from the provider.
    const s = c.url + '|' + c.name + '|' + normGroupName(c.group) + '|' +
        (c.tvgIdFromName ? '' : c.tvgId || '') + '|' + (c.num || '') + '|' +
        (c.archive || '') + '|' + (c.tvgLogo || '');
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  }
  return list.length + ':' + h;
}
// Swap in a refreshed list without disturbing the user: same channel keeps
// playing, same group stays
function replaceChannelList(parsed) {
  const old = channels;
  const focusList = currentFilteredChannels;
  const focusCh = focusList[epgMode ? epgFocusedRowIdx : stdFocusIdx] || null;
  channels = parsed;
  // Keep the tvgIds that applyEpgNameFallback found by name (M3U).
  if (currentPlaylistType === 'm3u') {
    const byUrl = new Map();
    for (const c of old)
      if (c.tvgIdFromName && c.url) byUrl.set(c.url, c.tvgId);
    if (byUrl.size)
      for (const c of parsed)
        if (!c.tvgId && byUrl.has(c.url)) {
          c.tvgId = byUrl.get(c.url);
          c.tvgIdFromName = true;
        }
  }
  buildChannelIndexMap();
  // The channels with a new URL and the new channels get their guide data by
  // name, not only at the next XMLTV download
  applyEpgNameFallback(_epgNameMap);
  if (currentPlaylistType === 'xtream') {
    _xtStreamIdByTvgId = new Map();
    for (const ch of parsed)
      if (!_xtStreamIdByTvgId.has(ch.tvgId))
        _xtStreamIdByTvgId.set(ch.tvgId, ch.streamId);
  }
  // The indexes of the old list go to the same channel in the new list: by
  // the URL, else by the favorite id.
  const mapCh = (ch) => {
    if (!ch) return -1;
    if (ch.url && _chanByUrl.has(ch.url)) return _chanByUrl.get(ch.url);
    return chanIndexByFavId(favIdOf(ch, -1));
  };
  const mapIdx = (i) => (i >= 0 ? mapCh(old[i]) : -1);
  const hadPlaying = currentChannelIndex >= 0;
  const oldPlaying = hadPlaying ? old[currentChannelIndex] : null;
  let selected = mapIdx(_bestFrom);
  currentChannelIndex = mapIdx(currentChannelIndex);
  lastChannelIndex = mapIdx(lastChannelIndex);
  _altOrigin = mapIdx(_altOrigin);
  _bestFrom = currentChannelIndex >= 0 ? mapIdx(_bestFrom) : -1;
  _bestIdx = _bestFrom >= 0 ? mapIdx(_bestIdx) : -1;
  const failed = [..._bestFailed].map(mapIdx).filter(i => i >= 0);
  _bestFailed.clear();
  for (const i of failed) _bestFailed.add(i);
  _altTried = new Set([..._altTried].map(mapIdx).filter(i => i >= 0));
  let catchupGone = false;
  if (catchup) {
    catchup.chIdx = mapIdx(catchup.chIdx);
    catchup.liveIdx = mapIdx(catchup.liveIdx);
    catchup.bestFrom = mapIdx(catchup.bestFrom);
    catchup.bestIdx = mapIdx(catchup.bestIdx);
    catchupGone = catchup.chIdx < 0;
  }
  // Open UI keeps indexes of the previous list: close it
  if (versionsOpen) closeVersions();
  surfCancel();
  if (_rowOk) {
    clearTimeout(_rowOk.timer);
    _rowOk = null;
  }
  if (catchupGone) {
    // The archive channel is not in the new list: stop the archive. If its
    // live version is in the list, go back to it (not in Movies or Series:
    // setVodMode reloads the channel).
    const live = catchup.liveIdx;
    const inLive = vodMode === 'live' && !vodPlay.active;
    if (live >= 0 && inLive) {
      currentChannelIndex = live;
      catchup.chIdx = live;
      catchupBackToLive();
    } else {
      // The selection that catchupBackToLive would set
      const c = catchup;
      catchup = null;
      currentChannelIndex = live;
      _bestFrom =
          live >= 0 && c.bestFrom >= 0 && c.bestFrom !== live ? c.bestFrom : -1;
      _bestIdx = _bestFrom >= 0 && c.bestIdx === live ? live : -1;
      _altOrigin = _bestFrom >= 0 ? _bestFrom : live;
      // In Movies or Series, setVodMode stopped the live source already, and a
      // movie can use the <video>
      if (live < 0 && inLive) {
        liveEngineDestroy();
        videoPlayer.removeAttribute('src');
        videoPlayer.load();
      }
    }
  }
  // A URL with a token that changes at each download: the same channel by
  // its tvg-id or its name, in the same group
  if (!catchupGone && hadPlaying && currentChannelIndex < 0 && selected < 0 &&
      oldPlaying) {
    // The same name first. A tvg-id from the XMLTV name fallback is not in
    // the new list. A normalized name can be empty (a Cyrillic name): then
    // only the same name counts.
    const g = oldPlaying.group, name = oldPlaying.name;
    const id = oldPlaying.tvgIdFromName ? '' : oldPlaying.tvgId;
    const nm = normChannelName(name);
    // The same position among the rows with this group and name (2 rows can
    // have the same name)
    const same = (c) => c.group === g && c.name === name;
    const nth = old.filter(same).indexOf(oldPlaying);
    const rows = [];
    for (let i = 0; i < channels.length; i++)
      if (same(channels[i])) rows.push(i);
    selected =
        rows.length ? rows[Math.min(Math.max(nth, 0), rows.length - 1)] : -1;
    if (selected < 0 && id)
      selected = channels.findIndex(c => c.group === g && c.tvgId === id);
    if (selected < 0 && nm)
      selected = channels.findIndex(
          c => c.group === g && normChannelName(c.name) === nm);
  }
  if (!catchupGone && hadPlaying && currentChannelIndex < 0 && selected < 0 &&
      vodMode === 'live' && !vodPlay.active) {
    // The channel is not in the new list: its stream stops, and a message
    // tells why (else the stream plays with no channel, and no reload occurs)
    liveEngineDestroy();
    videoPlayer.removeAttribute('src');
    videoPlayer.load();
    showStreamError('The channel is not in the playlist now');
  }
  if (!catchupGone && hadPlaying && currentChannelIndex < 0 && selected >= 0) {
    // The version that played is not in the new list: the selected channel
    // plays (its best version again). In Movies or Series, the return to Live
    // plays it.
    _bestFrom = -1;
    if (vodMode === 'live' && !vodPlay.active)
      selectChannel(selected);
    else {
      const b = bestVersionOf(selected);
      currentChannelIndex = b >= 0 ? b : selected;
      _bestFrom = b >= 0 ? selected : -1;
      _bestIdx = b;
      _altOrigin = selected;
    }
  }
  // The selected row is not in the new list, but its version plays: the
  // fallback uses that version
  if (_altOrigin < 0 && currentChannelIndex >= 0)
    _altOrigin = currentChannelIndex;
  extractGroups();
  validateCurrentGroup();
  refreshCurrentView();
  const fi =
      focusCh ? currentFilteredChannels.indexOf(channels[mapCh(focusCh)]) : -1;
  if (fi >= 0 && vodMode === 'live') {
    if (epgMode) {
      epgFocusedRowIdx = fi;
      updateEPGRowFocus();
    } else {
      stdFocusIdx = fi;
      updateStdChannelFocus();
    }
  }
  if (currentChannelIndex >= 0 && epgMode)
    updateEPGInfoPanel(channels[currentChannelIndex]);
}
// Re-download the loaded playlist and apply it in place if it changed.
// force=false respects the 6 h age.
async function refreshPlaylistInBackground(force) {
  if (_playlistRefreshing === _activePlaylistKey || isLoading ||
      !_activePlaylistKey || _activePlaylistKey === 'm:demo')
    return false;
  if (!force && _playlistCacheAt &&
      Date.now() - _playlistCacheAt < PLAYLIST_CACHE_MAX_AGE_MS)
    return false;
  const key = _activePlaylistKey;
  _playlistRefreshing = key;  // a refresh of a different playlist can run
  let ctl = null;
  try {
    let parsed;
    const state = {};
    if (currentPlaylistType === 'xtream' && _xt) {
      parsed =
          await xtreamFetchChannels(_xt.base, _xt.user, _xt.pass, null, state);
      // With no categories, all the groups go away, and the categories that
      // the user hid come back. Thus, keep the list that has groups.
      if (state.noCats && _activePlaylistKey === key &&
          channels.some(c => c.group))
        throw new Error('the provider did not send the categories');
    } else if (_m3uSource) {
      ctl = new AbortController();
      _playlistRefreshCtl = ctl;
      const text =
          await netFetch(_m3uSource.url, NET_DOWNLOAD_MS, (r, kick) => {
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            return netText(r, kick);
          }, ctl.signal);
      parsed = await parseM3UStreaming(
          text, () => !ctl.signal.aborted && _activePlaylistKey === key);
    }
    if (_activePlaylistKey !== key || !parsed || !parsed.length) return false;
    const changed =
        channelListSignature(parsed) !== channelListSignature(channels);
    _playlistCacheAt = state.catsFailed ? 0 : Date.now();
    cachePut('playlists', key, {
      at: state.noCats ? 0 : _playlistCacheAt,
      type: currentPlaylistType,
      channels: parsed,
      tz: _xt ? _xt.tz : undefined,
      epgOffsetMin: _xt ? _xt.epgOffsetMin : undefined
    });
    if (changed) {
      const delta = parsed.length - channels.length;
      replaceChannelList(parsed);
      showEPGToast(
          `Playlist updated: ${channels.length.toLocaleString()} channels (${
              delta >= 0 ? '+' : ''}${delta})`,
          'success', 'Playlist');
      hideEPGToast(4000);
    } else if (force) {
      showEPGToast('Playlist is up to date', 'success', 'Playlist');
      hideEPGToast(2500);
    }
    return changed;
  } catch (e) {
    // goToHomeScreen aborts the download: that is not an error
    if (ctl && ctl.signal.aborted) return false;
    diagLog(`Playlist refresh failed: ${e.message}`);
    if (force) {
      showEPGToast(
          `Playlist refresh failed: ${e.message}`, 'error', 'Playlist');
      hideEPGToast(5000);
    }
    return false;
  } finally {
    if (_playlistRefreshing === key) _playlistRefreshing = '';
    if (_playlistRefreshCtl === ctl) _playlistRefreshCtl = null;
  }
}
function fmtAge(ts) {
  const m = Math.max(0, Math.round((Date.now() - ts) / 60000));
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

/**
 * Gives the HLS URL of an Xtream live channel, with the user name and the
 * password in URL encoding.
 * @param {string} base The server address, with no slash at the end.
 * @param {string} username The user name.
 * @param {string} password The password.
 * @param {*} streamId The stream ID.
 * @return {string} The URL.
 */
function xtreamLiveUrl(base, username, password, streamId) {
  return xtreamLiveUrlPrefix(base, username, password) + streamId + '.m3u8';
}

/**
 * Gives the start of the HLS URL of an Xtream live channel, with the user
 * name and the password in URL encoding. A list of 18,000 channels encodes
 * them 1 time.
 * @param {string} base The server address, with no slash at the end.
 * @param {string} username The user name.
 * @param {string} password The password.
 * @return {string} The URL to the slash before the stream ID.
 */
function xtreamLiveUrlPrefix(base, username, password) {
  return `${base}/live/${encodeURIComponent(username)}/${
      encodeURIComponent(password)}/`;
}

// ----- Loading playlists -----
// Everything after a channel list is available (parsed fresh or read from the
// cache)
function applyM3UChannels(parsed, url, epgUrl, fromCache) {
  channels = parsed;
  buildChannelIndexMap();
  storageSet('last_m3u_url', url);
  updateStartStatus(
      `Loaded ${channels.length.toLocaleString()} channels${
          fromCache ? ' (cached)' : ''}!`,
      false, true, false, 100);
  currentSearchQuery = '';
  searchInput.value = '';
  _activePlaylistKey = 'm:' + url;
  epgOffsetLoad();
  favoritesLoad();
  _m3uSource = {url, epgUrl};
  rememberLastPlaylist(_activePlaylistKey);
  currentGroup = initialGroupFor(_activePlaylistKey);
  currentPlaylistType = 'm3u';
  extractGroups();
  validateCurrentGroup();
  resetStdFocus();
  startPage.classList.add('hidden');
  mainApp.style.display = 'flex';
  perfMark(`channels-applied(${channels.length}${fromCache ? ',cache' : ''})`);
  renderChannelList();
  perfMark('list-rendered');
  statusArea.innerText = `✅ ${channels.length.toLocaleString()} channels`;
  // The timers do nothing when a different playlist opened meanwhile
  const key = _activePlaylistKey;
  // The first channel starts when the list is on the screen
  afterPaint(() => {
    preloadEngineScript();
    if (channels.length && _activePlaylistKey === key) selectInitialChannel();
  });
  // Start EPG load in background after playlist is ready
  setTimeout(() => {
    if (_activePlaylistKey !== key) return;
    // The tick also starts a new try when the download fails. With no EPG URL,
    // it updates the programs from the event names.
    startEpgTick();
    if (epgUrl) epgM3uLoad(epgUrl);
  }, 1500);
}
// The key of the playlist that loads. A delete during the load changes it, and
// then the load must not write or open the playlist.
let _loadKey = '';
async function loadM3UFromUrl(url, epgUrl = '') {
  if (isLoading) return;
  isLoading = true;
  _loadKey = 'm:' + url;
  if (_loadAbortController) _loadAbortController.abort();
  _loadAbortController = new AbortController();
  resetLazyEpg();
  resetVodState(false);
  epgData.clear();
  epgIdMap.clear();
  _epgLoadedAt = 0;
  _epgNameMap = null;
  _epgM3uTries = 0;
  currentEpgUrl = epgUrl;
  setLoadSelectedButtonEnabled(false);
  updateStartStatus(`Fetching playlist...`, false, false, true, 0);
  showLoading(true, 'Fetching playlist...');
  try {
    const key = 'm:' + url;
    const cached = await cacheGet('playlists', key);
    if (_loadKey !== key) return;
    if (cached && Array.isArray(cached.channels) && cached.channels.length) {
      applyM3UChannels(cached.channels, url, epgUrl, true);
      _playlistCacheAt = cached.at || 0;
      setTimeout(() => refreshPlaylistInBackground(false), 2500);
      return;
    }
    preloadEngineScript();  // during the download
    let content = await netFetch(url, NET_DOWNLOAD_MS, (r, kick) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return netText(r, kick);
    }, _loadAbortController.signal);
    updateStartStatus(
        `Downloaded ${
            (content.length / 1024 / 1024).toFixed(1)} MB, parsing...`,
        false, false, true, 20);
    const parsed = await parseM3UStreaming(content);
    content = null;  // free memory
    if (_loadKey !== key) return;
    if (!parsed.length) throw new Error('No channels found');
    applyM3UChannels(parsed, url, epgUrl, false);
    _playlistCacheAt = Date.now();
    cachePut(
        'playlists', key,
        {at: _playlistCacheAt, type: 'm3u', channels: parsed});
  } catch (err) {
    if (err.name !== 'AbortError') {
      updateStartStatus(`Error: ${err.message}`, true, false, false, 0);
      setLoadSelectedButtonEnabled(true);
    }
  } finally {
    isLoading = false;
    _loadAbortController = null;
    showLoading(false);
    setTimeout(() => {
      if (!startPage.classList.contains('hidden'))
        updateStartStatus('Ready', false, false, false, 0);
    }, 3000);
  }
}

function loadDemoM3U() {
  if (isLoading) return;
  isLoading = true;
  resetLazyEpg();
  resetVodState(false);
  epgData.clear();
  epgIdMap.clear();
  currentEpgUrl = '';
  setLoadSelectedButtonEnabled(false);
  updateStartStatus(`Loading demo playlist...`, false, false, true, 30);
  const demoContent = `#EXTM3U
#EXTINF:-1 tvg-id="demo1" tvg-logo="https://cdn-icons-png.flaticon.com/512/1048/1048998.png" group-title="Nature",🌿 Nature 4K
https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8
#EXTINF:-1 tvg-id="demo2" tvg-logo="https://cdn-icons-png.flaticon.com/512/2153/2153788.png" group-title="Movies",🐰 Big Buck Bunny
https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8
#EXTINF:-1 tvg-id="demo3" tvg-logo="https://cdn-icons-png.flaticon.com/512/3096/3096127.png" group-title="Sports",⚽ Live Sports
https://cph-p2p-msl.akamaized.net/hls/live/2000341/test/master.m3u8
#EXTINF:-1 tvg-id="demo4" tvg-logo="" group-title="News",📰 News Channel
https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8`;
  setTimeout(async () => {
    const parsed = await parseM3UStreaming(demoContent);
    channels = parsed;
    buildChannelIndexMap();
    updateStartStatus(
        `Demo loaded: ${channels.length} channels`, false, true, false, 100);
    currentSearchQuery = '';
    searchInput.value = '';
    _activePlaylistKey = 'm:demo';  // not remembered for auto-load
    epgOffsetLoad();
    favoritesLoad();
    currentGroup = initialGroupFor(_activePlaylistKey);
    currentPlaylistType = 'm3u';
    extractGroups();
    validateCurrentGroup();
    resetStdFocus();
    startPage.classList.add('hidden');
    mainApp.style.display = 'flex';
    renderChannelList();
    statusArea.innerText = `🎬 Demo: ${channels.length} channels`;
    if (channels.length) setTimeout(selectInitialChannel, 500);
    isLoading = false;
    setLoadSelectedButtonEnabled(true);
    showLoading(false);
  }, 100);
}

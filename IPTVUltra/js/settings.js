/**
 * @fileoverview Settings overlay and the Diagnostics overlay.
 */

// ----- Settings -----
function getPlaylistState(key) {
  if (!playlistState[key]) playlistState[key] = {};
  return playlistState[key];
}
function playlistKeyOf(p) {
  return p.type === 'xtream' ?
      'x:' + String(p.url).replace(/\/$/, '') + '|' + p.username :
      'm:' + p.url;
}
function rememberLastPlaylist(key) {
  try {
    localStorage.setItem(LAST_PLAYLIST_KEY, key);
  } catch (_) { /* storage unavailable */
  }
}
function refreshViewIfLoaded() {
  if (currentPlaylistType) refreshCurrentView();
}

// Starting group for a playlist: Favorites (default), All Channels, or the last
// group used
function initialGroupFor(key) {
  const ps = getPlaylistState(key);
  if (ps.startGroup === 'all' || ps.startGroup === 'recent')
    return ps.startGroup;
  if (ps.startGroup === 'last' && ps.lastGroup) return ps.lastGroup;
  return 'favorites';
}
// Called after extractGroups(): a remembered group may no longer exist in the
// playlist
function validateCurrentGroup() {
  if (groupsList.indexOf(currentGroup) === -1) {
    currentGroup = 'favorites';
    stdGroupFocusIdx = Math.max(0, groupsList.indexOf(currentGroup));
    renderGroupsList();
  }
}
// ----- Refresh of the channel list while the app stays open -----
// The loaders refresh a list from the cache 1 time. A TV can keep the app open
// for days, thus this timer also examines the age of the list. It waits while
// the player or a menu is open (a new list with other URLs starts the stream
// again), and for 30 min after an attempt that failed.
const PLAYLIST_RETRY_MS = 30 * 60000;
let _playlistAutoKey = '', _playlistAutoAt = 0;  // the last attempt
function playlistRefreshTick() {
  const key = _activePlaylistKey, now = Date.now();
  if (document.hidden || !key || key === 'm:demo' || isLoading ||
      _playlistRefreshing === key)
    return;
  if (_playlistCacheAt && now - _playlistCacheAt < PLAYLIST_CACHE_MAX_AGE_MS)
    return;
  if (playerActive() || settingsOpen || versionsOpen || ssOpen || catsOpen)
    return;
  if (_playlistAutoKey === key && now - _playlistAutoAt < PLAYLIST_RETRY_MS)
    return;
  _playlistAutoKey = key;
  _playlistAutoAt = now;
  refreshPlaylistInBackground(false);
}
setInterval(() => playlistRefreshTick(), 60000);

// First channel after a playlist loads: the last one watched (if enabled and
// still present), else the first row
function selectInitialChannel() {
  if (!channels.length) return;
  const ps = _activePlaylistKey ? getPlaylistState(_activePlaylistKey) : null;
  if (ps && ps.resume !== false && ps.lastChannel) {
    const idx = savedChannelIndex(ps.lastChannel);
    if (idx >= 0) {
      const prev = ps.prevChannel;
      selectChannel(idx);
      // The previous channel of the last session (long press of OK, Red)
      if (prev && lastChannelIndex < 0) {
        const p = savedChannelIndex(prev);
        if (p >= 0 && !isPlayingIdx(p)) lastChannelIndex = p;
      }
      if (epgMode) {
        const fi = currentFilteredChannels.indexOf(channels[idx]);
        if (fi >= 0) {
          epgFocusedRowIdx = fi;
          updateEPGRowFocus();
        }
      }
      return;
    }
  }
  selectChannel(
      currentFilteredChannels.length ?
          getChannelIndex(currentFilteredChannels[0]) :
          0);
}

// Which playlist the per-playlist rows apply to: the loaded one, else the one
// selected on the start page
function settingsTargetKey() {
  if (_activePlaylistKey && _activePlaylistKey !== 'm:demo') {
    const p =
        savedPlaylists.find(pl => playlistKeyOf(pl) === _activePlaylistKey);
    return {key: _activePlaylistKey, name: p ? p.name : 'current playlist'};
  }
  if (!startPage.classList.contains('hidden') && selectedPlaylistId !== null &&
      savedPlaylists[selectedPlaylistId]) {
    const p = savedPlaylists[selectedPlaylistId];
    return {key: playlistKeyOf(p), name: p.name};
  }
  return null;
}

function settingsRows() {
  const t = settingsTargetKey();
  const ps = t ? getPlaylistState(t.key) : null;
  const forName = t ? `For ${t.name}` : 'Select or load a playlist first';
  const cur = () =>
      (currentChannelIndex >= 0 ? channels[currentChannelIndex] : null);
  return [
    {
      id: 'textScale',
      type: 'choice',
      label: 'Text size',
      sub: 'Applies to every screen',
      options:
          TEXT_SCALE_OPTIONS.map(v => ({v, label: Math.round(v * 100) + '%'})),
      get: () => settings.textScale,
      set: v => {
        settings.textScale = v;
        saveSettings();
        applyTextScale(v);
        _epgSkeletonWinStart = 0;
        refreshViewIfLoaded();
      }
    },
    {
      id: 'clock',
      type: 'choice',
      label: 'Clock',
      sub: 'Guide, Now/Next and program times',
      options: [{v: '12', label: '12-hour'}, {v: '24', label: '24-hour'}],
      get: () => settings.clock,
      set: v => {
        settings.clock = v;
        saveSettings();
        _epgSkeletonWinStart = 0;
        refreshViewIfLoaded();
        updateNowNext();
        if (epgMode && cur()) updateEPGInfoPanel(cur());
      }
    },
    {
      id: 'epgTz',
      type: 'choice',
      label: 'EPG timezone',
      disabled: !t,
      sub: t ?
          `${forName} · pick the zone whose clock the provider used if guide times are hours off; times are converted to your TV clock` :
          forName,
      options: epgTzOptions(),
      get: () => epgTzSettingsFor(t && t.key).tz,
      set: v => {
        ps.epgTz = v;
        savePlaylistState();
        if (t.key === _activePlaylistKey) epgOffsetChange();
      }
    },
    {
      id: 'epgDst',
      type: 'choice',
      label: 'Daylight saving',
      disabled: !t || !epgTzSettingsFor(t.key).tz,
      sub: t && epgTzSettingsFor(t.key).tz ?
          'Automatic follows that zone\'s rules on each program\'s date; pin standard or daylight time if the provider never switches' :
          'Choose an EPG timezone first',
      options: EPG_DST_OPTIONS,
      get: () => epgTzSettingsFor(t && t.key).dst,
      set: v => {
        ps.epgDst = v;
        savePlaylistState();
        if (t.key === _activePlaylistKey) epgOffsetChange();
      }
    },
    {
      id: 'epgExtra',
      type: 'choice',
      label: 'EPG extra adjustment',
      disabled: !t,
      sub: t ?
          'Added on top of the timezone for providers that are off by an odd amount' :
          forName,
      options: EPG_EXTRA_OPTIONS,
      get: () => epgTzSettingsFor(t && t.key).extra,
      set: v => {
        ps.epgOffset = v;
        savePlaylistState();
        if (t.key === _activePlaylistKey) epgOffsetChange();
      }
    },
    {
      id: 'xtXmltv',
      type: 'toggle',
      label: 'Provider XMLTV',
      disabled: !t || !t.key.startsWith('x:'),
      sub: t && t.key.startsWith('x:') ?
          `${forName} · also download the provider's XMLTV file every 12 h, for the channels that your EPG URL does not cover` :
          'Xtream playlists only',
      get: () => !!(ps && ps.xtXmltv),
      set: v => {
        ps.xtXmltv = v;
        savePlaylistState();
        if (t.key === _activePlaylistKey) xmltvSourcesChanged();
      }
    },
    {
      id: 'autoLoad',
      type: 'toggle',
      label: 'Auto-load last playlist',
      sub: 'Skip the start page on launch',
      get: () => settings.autoLoad,
      set: v => {
        settings.autoLoad = v;
        saveSettings();
      }
    },
    {
      id: 'startGroup',
      type: 'choice',
      label: 'Starting group',
      sub: forName,
      disabled: !t,
      options: [
        {v: 'favorites', label: 'Favorites'}, {v: 'all', label: 'All Channels'},
        {v: 'recent', label: 'Recent'}, {v: 'last', label: 'Last used'}
      ],
      get: () => (ps && ps.startGroup) || 'favorites',
      set: v => {
        ps.startGroup = v;
        savePlaylistState();
      }
    },
    {
      id: 'resume',
      type: 'toggle',
      label: 'Resume last channel',
      sub: forName,
      disabled: !t,
      get: () => !ps || ps.resume !== false,
      set: v => {
        ps.resume = v;
        savePlaylistState();
      }
    },
    {
      id: 'manageSaved',
      type: 'action',
      label: 'Manage saved searches',
      sub: t ? `Keyword searches below All Channels for ${t.name}${
                   _activePlaylistKey === t.key && savedSearches().length ?
                       ` · ${savedSearches().length} saved` :
                       ''}` :
               'Load a playlist first',
      button: 'Open',
      disabled: !t || !_activePlaylistKey || _activePlaylistKey === 'm:demo' ||
          _activePlaylistKey !== t.key,
      run: () => openSavedSearchList()
    },
    {
      id: 'manageCats',
      type: 'action',
      label: 'Manage categories',
      sub: t ?
          `Hide or reorder categories for ${t.name}${
              _hiddenGroups.size ? ` · ${_hiddenGroups.size} hidden` : ''}` :
                                   'Load a playlist first',
      button: 'Open',
      disabled: !t || !_activePlaylistKey || _activePlaylistKey === 'm:demo' ||
          _activePlaylistKey !== t.key,
      run: () => openCatsManager('cats')
    },
    {
      id: 'manageFavs',
      type: 'action',
      label: 'Manage favorites',
      sub: favoriteIds.size ?
          `Reorder or remove · ${favoriteIds.size.toLocaleString()} saved` :
          'No favorites yet',
      button: 'Open',
      disabled: !favoriteIds.size || !_activePlaylistKey || vodMode !== 'live',
      run: () => openCatsManager('favs')
    },
    {
      id: 'refreshPlaylist',
      type: 'action',
      label: 'Refresh playlist now',
      button: 'Refresh',
      sub: _activePlaylistKey && _activePlaylistKey !== 'm:demo' ?
          (_playlistRefreshing === _activePlaylistKey ?
               'Refreshing …' :
               `Channel list fetched ${
                   _playlistCacheAt ?
                       fmtAge(_playlistCacheAt) :
                       'this session'}; refreshes itself after 6 h`) :
               'Load a playlist first',
      disabled: !_activePlaylistKey || _activePlaylistKey === 'm:demo' ||
          _playlistRefreshing === _activePlaylistKey,
      run: () => {
        const msg = 'Refreshing playlist …';
        showEPGToast(msg, 'loading', 'Playlist');
        refreshPlaylistInBackground(true).then(() => {
          // Some results show no toast (for example, a reply with no
          // channels). Then remove the loading toast, if it is on the screen.
          const toast = document.getElementById('epgToast');
          const msgEl = document.getElementById('epgToastMsg');
          if (toast && msgEl && msgEl.textContent === msg &&
              toast.classList.contains('epg-toast--loading'))
            hideEPGToast();
          renderSettings();
        });
        renderSettings();
      }
    },
    {
      id: 'liveBuffer',
      type: 'choice',
      label: 'Live rewind buffer',
      sub:
          'HLS channels: pause and rewind live TV up to this far back. Limited by TV memory (about 70 MB): HD channels reach 1–3 min, SD channels more',
      options: LIVE_BUFFER_OPTIONS,
      get: () => settings.liveBuffer,
      set: v => {
        settings.liveBuffer = v;
        saveSettings();
        preloadEngineScript();
        if (vodMode === 'live' && !vodPlay.active && currentChannelIndex >= 0 &&
            (liveEngineActive() || v > 0))
          reloadStream(false, 'Settings');
      }
    },
    {
      id: 'liveEngine',
      type: 'choice',
      label: 'Live engine',
      sub:
          'Plays HLS channels with the rewind buffer. Shaka Player also plays E-AC-3 audio in MPEG-TS segments, which hls.js cannot play',
      options: LIVE_ENGINE_OPTIONS,
      get: () => settings.liveEngine,
      set: v => {
        settings.liveEngine = v;
        saveSettings();
        preloadEngineScript();
        _hlsBroken.clear();  // the other engine can play a channel that this
                             // one could not
        tsForgetFailures();
        if (vodMode === 'live' && !vodPlay.active && currentChannelIndex >= 0 &&
            settings.liveBuffer > 0)
          reloadStream(false, 'Settings');
      }
    },
    {
      id: 'xtreamStream',
      type: 'choice',
      label: 'MPEG-TS streams',
      sub:
          'Continuous changes Xtream channels faster, and gives .ts channels and .ts catch-up rewind and captions. When a stream does not play this way, the app uses HLS or the TV player. Only with Shaka Player and the rewind buffer',
      options: XTREAM_STREAM_OPTIONS,
      get: () => settings.xtreamStream,
      set: v => {
        settings.xtreamStream = v;
        saveSettings();
        tsForgetFailures();
        if (vodMode === 'live' && !vodPlay.active && currentChannelIndex >= 0 &&
            (liveEngine.shaka ||
             tsOnlyPlays(channels[currentChannelIndex].url)) &&
            !catchup)
          reloadStream(false, 'Settings');
      }
    },
    {
      id: 'bestVersion',
      type: 'toggle',
      label: 'Best version automatically',
      sub:
          'When you select a channel, play its version with the best picture that the TV measured',
      get: () => settings.bestVersion !== false,
      set: v => {
        settings.bestVersion = v;
        saveSettings();
      }
    },
    {
      id: 'ppvEvents',
      type: 'choice',
      label: 'Event channels (PPV)',
      sub:
          'Groups of event channels whose names give the start time: list them by start time, optionally without events that ended over an hour ago',
      options: PPV_EVENT_OPTIONS,
      get: () => settings.ppvEvents,
      set: v => {
        settings.ppvEvents = v;
        saveSettings();
        refreshViewIfLoaded();
      }
    },
    {
      id: 'subAuto',
      type: 'toggle',
      label: 'Subtitles on automatically',
      sub:
          'Turn on the subtitle language below whenever a file or channel has it',
      get: () => !!settings.subAuto,
      set: v => {
        settings.subAuto = v;
        saveSettings();
        // A .ts source with DVB subtitles plays on the native pipeline only
        // when the setting is on
        tsForgetFailures();
        if (v && !vodPlay.active && _tsStream && _tsStream.subtitles)
          reloadStream(false, 'Settings');
        else
          reapplySubtitlePrefs();
      }
    },
    {
      id: 'subLang',
      type: 'choice',
      label: 'Subtitle language',
      sub: 'Used when subtitles turn on automatically',
      options: SUB_LANG_OPTIONS,
      get: () => settings.subLang,
      set: v => {
        settings.subLang = v;
        saveSettings();
        reapplySubtitlePrefs();
      }
    },
    {
      id: 'audioLang',
      type: 'choice',
      label: 'Audio language',
      sub: 'Movies and Series: picked when the file offers it',
      options: AUDIO_LANG_OPTIONS,
      get: () => settings.audioLang,
      set: v => {
        settings.audioLang = v;
        saveSettings();
        if (vodPlay.active) {
          vodPlay.audioManual = false;
          applyVodTrackPrefs();
        }
      }
    },
    {
      id: 'subSize',
      type: 'choice',
      label: 'Subtitle size',
      sub: 'Movies, Series, and live captions',
      options: SUB_SIZE_OPTIONS,
      get: () => settings.subSize,
      set: v => {
        settings.subSize = v;
        saveSettings();
        umsApplySubtitleStyle();
      }
    },
    {
      id: 'subColor',
      type: 'choice',
      label: 'Subtitle color',
      sub: 'Movies, Series, and live captions',
      options: SUB_COLOR_OPTIONS,
      get: () => settings.subColor,
      set: v => {
        settings.subColor = v;
        saveSettings();
        umsApplySubtitleStyle();
      }
    },
    {
      id: 'subOpacity',
      type: 'choice',
      label: 'Subtitle opacity',
      sub: 'Text transparency; lower is dimmer',
      options: SUB_OPACITY_OPTIONS,
      get: () => settings.subOpacity,
      set: v => {
        settings.subOpacity = v;
        saveSettings();
        umsApplySubtitleStyle();
      }
    },
    {
      id: 'subBg',
      type: 'choice',
      label: 'Subtitle background',
      sub: 'Movies, Series, and live captions',
      options: SUB_BG_OPTIONS,
      get: () => settings.subBg,
      set: v => {
        settings.subBg = v;
        saveSettings();
        umsApplySubtitleStyle();
      }
    },
    {
      id: 'subEdge',
      type: 'choice',
      label: 'Subtitle edge',
      sub: 'Movies, Series, and live captions',
      options: SUB_EDGE_OPTIONS,
      get: () => settings.subEdge,
      set: v => {
        settings.subEdge = v;
        saveSettings();
        umsApplySubtitleStyle();
      }
    },
    {
      id: 'capCase',
      type: 'choice',
      label: 'Caption letters',
      sub: 'Live captions in capital letters',
      options: CAPTION_CASE_OPTIONS,
      get: () => settings.capCase,
      set: v => {
        settings.capCase = v;
        saveSettings();
      }
    },
    {
      id: 'autoNext',
      type: 'toggle',
      label: 'Auto-play next episode',
      sub:
          'Series: when an episode ends, the next one starts after a short countdown',
      get: () => settings.autoNext !== false,
      set: v => {
        settings.autoNext = v;
        saveSettings();
      }
    },
    ...(_hbAvailable ? [{
      id: 'avSync',
      type: 'choice',
      label: 'AV sync (rooted TV)',
      sub:
          `LG AV Sync Adjustment (0-60), applied while this app is in front and restored when you leave it${
              _avSyncOrig ?
                  ` · TV was ${_avSyncOrig[_avSyncKey]} (${_avSyncKey})` :
                  ''}`,
      options: AV_SYNC_OPTIONS,
      get: () => (settings.avSync >= 0 ? settings.avSync : -1),
      set: v => {
        settings.avSync = v;
        saveSettings();
        if (v >= 0)
          avSyncApply(v).then(() => {
            if (settingsOpen) renderSettings();
          });
        else
          avSyncRestore();
      }
    }] :
                       []),
    {
      id: 'showAdult',
      type: 'toggle',
      label: 'Show adult categories',
      sub: 'Movies and Series',
      get: () => !!settings.showAdult,
      set: v => {
        settings.showAdult = v;
        saveSettings();
        if (vodMode !== 'live') {
          renderGroupsList();
          // An open adult category, or a title of it, goes to Home.
          const adult = v ? new Set() : adultCatIds(vodMode);
          const d = vodNav.detail;
          const inAdult = (vodNav.list === 'cat' && adult.has(vodNav.catId)) ||
              (vodNav.screen === 'details' && d && d.item &&
               adult.has(d.item.catId));
          if (inAdult && vodNav.screen !== 'player')
            openVodList('home');
          else if (vodNav.screen === 'home')
            renderVodHome();
          else if (vodNav.screen === 'grid' && vodNav.list === 'all')
            openVodList('all', null, vodNav.query);
          else if (vodNav.screen === 'grid' && vodNav.list === 'favs') {
            // The Favorites grid uses the filter of the setting too.
            vodNav.baseItems = vodFavItems();
            vodNav.items = vodDerivedItems();
            vodNav.focus =
                Math.max(0, Math.min(vodNav.focus, vodNav.items.length - 1));
            renderVodGrid();
            updateVodGridFocus();
          }
          vodNav.catIdx = vodActiveCatIdx();
        }
      }
    },
    {
      id: 'clearFavs',
      type: 'action',
      label: 'Clear favorites',
      sub: `${favoriteIds.size.toLocaleString()} saved`,
      button: 'Clear',
      disabled: !favoriteIds.size,
      run: () => showConfirmDialog(
          '⭐ Clear Favorites',
          `Remove all ${favoriteIds.size.toLocaleString()} favorites?`,
          clearFavorites)
    },
    {
      id: 'diag',
      type: 'action',
      label: 'Diagnostics',
      sub: `Startup timings, memory, stream engine and the last ${
          _diagLog.length ? _diagLog.length + ' ' : ''}errors`,
      button: 'Open',
      run: openDiag
    },
  ];
}
// ── Settings tabs ──
/**
 * The tabs of the Settings overlay. Each tab gives the IDs of its rows, in
 * the sequence of the overlay. A row that is not in a tab does not show.
 * @const {!Array<{id: string, label: string, rows: !Array<string>}>}
 */
const SETTINGS_TABS = [
  {
    id: 'general',
    label: 'General',
    rows: ['textScale', 'clock', 'autoLoad', 'showAdult']
  },
  {
    id: 'playlist',
    label: 'Playlist',
    rows: [
      'startGroup', 'resume', 'epgTz', 'epgDst', 'epgExtra', 'xtXmltv',
      'refreshPlaylist', 'manageSaved', 'manageCats', 'manageFavs', 'clearFavs'
    ]
  },
  {
    id: 'playback',
    label: 'Playback',
    rows: ['liveBuffer', 'bestVersion', 'ppvEvents', 'autoNext']
  },
  {
    id: 'subs',
    label: 'Subtitles & audio',
    rows: [
      'subAuto', 'subLang', 'audioLang', 'subSize', 'subColor', 'subOpacity',
      'subBg', 'subEdge', 'capCase'
    ]
  },
  {
    id: 'advanced',
    label: 'Advanced',
    rows: ['liveEngine', 'xtreamStream', 'avSync', 'diag']
  },
];
/** The tab that shows. The overlay opens on the last tab of this session. */
let settingsTab = 'general';
/**
 * Gives the rows of the tab that shows, in the sequence of the tab.
 * @return {!Array<!Object>}
 */
function settingsVisibleRows() {
  const tab = SETTINGS_TABS.find(t => t.id === settingsTab) || SETTINGS_TABS[0];
  const all = settingsRows();
  const byId = new Map(all.map(r => [r.id, r]));
  const rows = tab.rows.map(id => byId.get(id)).filter(Boolean);
  // A row that no tab lists goes at the end of the last tab, thus it shows
  if (tab === SETTINGS_TABS[SETTINGS_TABS.length - 1])
    for (const r of all)
      if (!SETTINGS_TABS.some(t => t.rows.includes(r.id))) rows.push(r);
  return rows;
}
/**
 * Shows a different tab. The focus goes to the tab bar or to the first row.
 * @param {string} id The ID of the tab.
 * @param {boolean} onBar True to keep the focus on the tab bar.
 */
function settingsSelectTab(id, onBar) {
  if (!SETTINGS_TABS.some(t => t.id === id)) return;
  settingsTab = id;
  _settingsRowsCache = null;
  _settingsKeepId = null;
  settingsFocusIdx = onBar ? 0 : 1;
  const list = document.getElementById('settingsList');
  if (list) list.scrollTop = 0;
  renderSettings();
}
/**
 * Shows the tab that a row is in, and puts the focus on that row.
 * @param {string} id The ID of the row.
 * @return {boolean} False when the row cannot get the focus (disabled, or not
 *     in the overlay). Then the tab and the focus do not change.
 */
function settingsFocusRow(id) {
  const prevTab = settingsTab;
  const tab = SETTINGS_TABS.find(t => t.rows.includes(id)) ||
      SETTINGS_TABS[SETTINGS_TABS.length - 1];
  settingsTab = tab.id;
  const at = settingsFocusables(settingsVisibleRows()).indexOf(id);
  if (at < 0) {
    settingsTab = prevTab;
    return false;
  }
  _settingsRowsCache = null;
  _settingsKeepId = null;
  settingsFocusIdx = at;
  renderSettings();
  return true;
}
/**
 * Moves to the next or the previous tab.
 * @param {number} dir -1 (previous) or 1 (next).
 * @param {boolean} onBar True to keep the focus on the tab bar.
 */
function settingsStepTab(dir, onBar) {
  const i = SETTINGS_TABS.findIndex(t => t.id === settingsTab);
  const n = i + dir;
  if (n >= 0 && n < SETTINGS_TABS.length)
    settingsSelectTab(SETTINGS_TABS[n].id, onBar);
}
/**
 * Makes the buttons of the tab bar 1 time and sets their classes.
 * @param {boolean} barFocused True when the tab bar has the focus.
 */
function renderSettingsTabs(barFocused) {
  const bar = document.getElementById('settingsTabs');
  if (!bar) return;
  if (!bar.children.length) {
    bar.innerHTML =
        SETTINGS_TABS
            .map(
                t => `<button class="settings-tab" role="tab" data-tab="${
                    t.id}">${escapeHtml(t.label)}</button>`)
            .join('');
    bar.addEventListener('click', e => {
      const b = e.target.closest('.settings-tab');
      if (b) settingsSelectTab(b.dataset.tab, true);
    });
  }
  for (const b of bar.children) {
    const on = b.dataset.tab === settingsTab;
    b.classList.toggle('active', on);
    b.classList.toggle('focused', on && barFocused);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  }
}
// A focused row that becomes disabled keeps the focus, but it does nothing.
// Thus, the cursor does not go to a different setting.
let _settingsKeepId = null;
/**
 * Gives the IDs that can get the focus: the tab bar, the rows, and Close.
 * @param {!Array<!Object>} rows The rows of the tab that shows.
 * @return {!Array<string>}
 */
function settingsFocusables(rows) {
  return ['tabs']
      .concat(rows.filter(r => !r.disabled || r.id === _settingsKeepId)
                  .map(r => r.id))
      .concat(['close']);
}

function renderSettings() {
  const list = document.getElementById('settingsList');
  if (!list) return;
  // Keep the focus on the same row ID, not on the same index
  const prevId = _settingsRowsCache ?
      settingsFocusables(_settingsRowsCache)[settingsFocusIdx] :
      null;
  const rows = settingsVisibleRows();
  _settingsRowsCache = rows;
  const prevRow = rows.find(r => r.id === prevId);
  _settingsKeepId = prevRow && prevRow.disabled ? prevId : null;
  const foc = settingsFocusables(rows);
  const at = prevId ? foc.indexOf(prevId) : -1;
  settingsFocusIdx =
      at >= 0 ? at : Math.max(0, Math.min(settingsFocusIdx, foc.length - 1));
  const focusedId = foc[settingsFocusIdx];
  settingsListClicks(list);
  // Each row element stays. A row gets new HTML only when its text changes,
  // and the row elements move only when the sequence of the rows changes.
  const old = new Map();
  for (const el of list.children)
    if (el.dataset.id) old.set(el.dataset.id, el);
  let prev = null;
  for (const r of rows) {
    let row = old.get(r.id);
    if (row)
      old.delete(r.id);
    else {
      row = document.createElement('div');
      row.dataset.id = r.id;
    }
    const cls = 'settings-row' + (r.disabled ? ' disabled' : '') +
        (r.id === focusedId ? ' focused' : '');
    if (row.className !== cls) row.className = cls;
    const html = settingsRowHtml(r);
    if (row._html !== html) {
      row.innerHTML = html;
      row._html = html;
    }
    const at = prev ? prev.nextSibling : list.firstChild;
    if (at !== row) list.insertBefore(row, at);
    prev = row;
  }
  for (const el of old.values()) el.remove();
  for (const el of [...list.children])
    if (!el.dataset.id) el.remove();
  settingsShowFocus(list, focusedId);
}
/**
 * Gives the HTML of the label and the value of a Settings row.
 * @param {!Object} r The row of settingsRows().
 * @return {string}
 */
function settingsRowHtml(r) {
  let valueHtml;
  if (r.type === 'choice') {
    const o = r.options.find(x => x.v === r.get()) || r.options[0];
    valueHtml = `<button class="settings-arrow" data-dir="-1" aria-label="Previous">◀</button><span class="settings-val">${
        escapeHtml(
            o.label)}</span><button class="settings-arrow" data-dir="1" aria-label="Next">▶</button>`;
  } else if (r.type === 'toggle') {
    const on = !!r.get();
    valueHtml = `<span class="settings-switch${
        on ?
            ' on' :
            ''}"><span class="settings-knob"></span></span><span class="settings-val">${
        on ? 'On' : 'Off'}</span>`;
  } else {
    valueHtml = `<button class="settings-action">${
        escapeHtml(r.button || 'Go')}</button>`;
  }
  return `<div class="settings-label"><div class="settings-name">${
      escapeHtml(r.label)}</div>${
      r.sub ? `<div class="settings-sub">${escapeHtml(r.sub)}</div>` :
              ''}</div><div class="settings-value">${valueHtml}</div>`;
}
/**
 * Adds 1 click listener to the Settings list. The listener finds the row at
 * the time of the click, thus a row element can stay when its row changes.
 * @param {!Element} list The `#settingsList` element.
 */
function settingsListClicks(list) {
  if (list._clicks) return;
  list._clicks = true;
  list.addEventListener('click', e => {
    const el = e.target.closest('.settings-row');
    if (!el || !list.contains(el)) return;
    const rows = _settingsRowsCache || settingsVisibleRows();
    const r = rows.find(x => x.id === el.dataset.id);
    if (!r || r.disabled) return;
    const at = settingsFocusables(rows).indexOf(r.id);
    if (at >= 0) settingsFocusIdx = at;
    const arrow = e.target.closest('.settings-arrow');
    if (arrow)
      settingsChange(r, +arrow.dataset.dir);
    else
      settingsActivate(r);
  });
}
/**
 * Puts the `focused` class on 1 row (or on the Close button) and scrolls the
 * row into view.
 * @param {!Element} list The `#settingsList` element.
 * @param {string} focusedId The ID of the focused row, or 'close'.
 */
function settingsShowFocus(list, focusedId) {
  for (const el of list.querySelectorAll('.settings-row.focused'))
    if (el.dataset.id !== focusedId) el.classList.remove('focused');
  let f = null;
  for (const el of list.children)
    if (el.dataset.id === focusedId) f = el;
  if (f) f.classList.add('focused');
  const closeBtn = document.getElementById('settingsCloseBtn');
  if (closeBtn) closeBtn.classList.toggle('focused', focusedId === 'close');
  renderSettingsTabs(focusedId === 'tabs');
  if (f) f.scrollIntoView({block: 'nearest'});
}
/**
 * Moves the focus of the Settings overlay up or down. The rows do not change,
 * thus the overlay is not made again.
 * @param {number} dir -1 (up) or 1 (down).
 */
function settingsMoveFocus(dir) {
  const list = document.getElementById('settingsList');
  // A disabled row that kept the focus leaves the list at the next render
  if (!list || !_settingsRowsCache || _settingsKeepId) {
    const n =
        settingsFocusables(_settingsRowsCache || settingsVisibleRows()).length;
    settingsFocusIdx = Math.max(0, Math.min(n - 1, settingsFocusIdx + dir));
    renderSettings();
    return;
  }
  const foc = settingsFocusables(_settingsRowsCache);
  settingsFocusIdx =
      Math.max(0, Math.min(foc.length - 1, settingsFocusIdx + dir));
  settingsShowFocus(list, foc[settingsFocusIdx]);
}
const SETTINGS_NO_REPEAT =
    new Set(['liveBuffer', 'liveEngine', 'xtreamStream', 'avSync', 'xtXmltv']);
function settingsChange(r, dir) {
  if (r.type === 'choice') {
    const i = r.options.findIndex(x => x.v === r.get());
    r.set(r.options[(i + dir + r.options.length) % r.options.length].v);
  } else if (r.type === 'toggle') {
    const v = dir > 0 ? true : dir < 0 ? false : !r.get();
    // A row can do much work on set (Provider XMLTV loads all data again)
    if (v !== r.get()) r.set(v);
  }
  renderSettings();
}
function settingsActivate(r) {
  if (r.type === 'action') {
    r.run();
    return;
  }
  settingsChange(r, r.type === 'toggle' ? 0 : 1);
}
function handleSettingsKey(e) {
  const k = e.key, kc = e.keyCode;
  const rows = _settingsRowsCache || settingsVisibleRows();
  const foc = settingsFocusables(rows);
  const id = foc[settingsFocusIdx];
  const row = rows.find(r => r.id === id);
  // CH+ and CH- select a tab from each row. On the tab bar, Left and Right
  // also select a tab.
  const chDir = kc === 427 || kc === 33 ? 1 : kc === 428 || kc === 34 ? -1 : 0;
  if (chDir) {
    e.preventDefault();
    if (!e.repeat) settingsStepTab(chDir, id === 'tabs');
    return;
  }
  if (id === 'tabs' &&
      (k === 'ArrowLeft' || kc === 37 || k === 'ArrowRight' || kc === 39)) {
    e.preventDefault();
    // A held key changes 1 tab only, the same as CH+ and CH-
    if (!e.repeat)
      settingsStepTab(k === 'ArrowLeft' || kc === 37 ? -1 : 1, true);
    return;
  }
  if (k === 'ArrowUp' || kc === 38) {
    e.preventDefault();
    settingsMoveFocus(-1);
  } else if (k === 'ArrowDown' || kc === 40) {
    e.preventDefault();
    settingsMoveFocus(1);
  } else if (
      k === 'ArrowLeft' || kc === 37 || k === 'ArrowRight' || kc === 39) {
    e.preventDefault();
    // A held key does not go through the rows that load the stream again or
    // send a root command: each value opens a provider stream
    if (e.repeat && row && SETTINGS_NO_REPEAT.has(row.id)) return;
    if (row && !row.disabled && row.type !== 'action')
      settingsChange(row, k === 'ArrowLeft' || kc === 37 ? -1 : 1);
  } else if (k === 'Enter' || kc === 13) {
    e.preventDefault();
    if (id === 'close')
      closeSettings();
    else if (id === 'tabs')
      settingsMoveFocus(1);
    else if (row && !row.disabled)
      settingsActivate(row);
  }
}
function openSettings() {
  if (confirmDialog && !confirmDialog.classList.contains('hidden')) return;
  const ov = document.getElementById('settingsOverlay');
  if (!ov) return;
  settingsOpen = true;
  // The focus starts at the first row of the last tab (0 is the tab bar)
  settingsFocusIdx = 1;
  _settingsRowsCache = null;
  _settingsKeepId = null;
  renderSettings();
  ov.classList.remove('hidden');
  if (document.activeElement && document.activeElement.blur)
    document.activeElement.blur();
  vodLeaveSearchZone();
}
function closeSettings() {
  const ov = document.getElementById('settingsOverlay');
  if (ov) ov.classList.add('hidden');
  settingsOpen = false;
  if (!startPage.classList.contains('hidden')) {
    updateFocusableElements();
    focusElement(currentFocusIndex);
  }
}
// ── Diagnostics overlay ──────────────────────────────────────
let diagOpen = false;
let _appVersion = '';
function diagLines() {
  const L = [];
  const mem = performance.memory ?
      `${Math.round(performance.memory.usedJSHeapSize / 1048576)} MB used of ${
          Math.round(
              performance.memory.jsHeapSizeLimit / 1048576)} MB JS heap` :
      'n/a';
  L.push(`IPTV Ultra ${_appVersion || ''}`.trim());
  L.push(`Up ${fmtClock(Math.round(performance.now() / 1000))} · ${
      new Date().toLocaleString()}`);
  L.push(`Memory: ${mem}`);
  L.push(`Agent: ${navigator.userAgent.slice(0, 120)}`);
  L.push('');
  L.push(`Playlist: ${
      _activePlaylistKey ? redactCredentials(_activePlaylistKey) :
                           'none'} (${currentPlaylistType || '-'}) · ${
      channels.length.toLocaleString()} channels · ${
      groupsList.length} groups · ${favoriteIds.size} favorites`);
  L.push(`EPG: ${epgData.size.toLocaleString()} channels cached · queue ${
      typeof _epgQueue !== 'undefined' ?
          _epgQueue.length :
          0} · window ${EPG_WIN_HOURS} h · past ${epgPastHours()} h`);
  if (currentPlaylistType === 'xtream' && xmltvSources().length)
    L.push(`XMLTV: ${_xmltv.loading ? 'loading · ' : ''}${
        _xmltv.info || 'not loaded'}`);
  const ch = currentChannelIndex >= 0 ? channels[currentChannelIndex] : null;
  const verr = videoPlayer.error ? ` · error ${videoPlayer.error.code}` : '';
  L.push(`Stream: ${ch ? ch.name : 'none'} · ${liveEngineName()} · ${
      liveEngine.tech ||
      '-'} · t=${(videoPlayer.currentTime || 0).toFixed(1)} s · readyState ${
      videoPlayer.readyState}${verr} · reloads ${_reloadAttempts}/${
      MAX_AUTO_RELOADS}${
      _altTried.size > 1 ? ` · ${_altTried.size} sources tried` : ''}`);
  L.push(`Engine incompatible this session: ${
      _hlsBroken.size ? [..._hlsBroken].length + ' channel(s)' :
                        'none'} · live buffer ${
      settings.liveBuffer ? settings.liveBuffer + ' min' : 'Off'} · engine ${
      (LIVE_ENGINE_OPTIONS.find(o => o.v === settings.liveEngine) ||
       {}).label ||
      settings.liveEngine}`);
  const stats = shakaStatsLine();
  if (stats) L.push(stats);
  if (_tsStream) L.push(_tsStream.statsLine());
  if (catchup) L.push(`Catch-up: ${catchup.prog && catchup.prog.title}`);
  const ago = t => {
    const s = Math.max(0, Math.round((Date.now() - t) / 1000));
    return s < 60 ? `${s} s ago` :
        s < 3600 ? `${Math.round(s / 60)} min ago` :
                   `${(s / 3600).toFixed(1)} h ago`;
  };
  const f = _lastStreamFail;
  if (f) {
    L.push(`Last stream failure: ${new Date(f.t).toLocaleTimeString()} (${
        ago(f.t)}) · ${f.engine} · ${f.what}`);
    if (f.name) L.push(`  Channel: ${f.name}`);
    if (f.reply) L.push(`  Server reply: ${f.reply}`);
  } else
    L.push('Last stream failure: none this session');
  if (currentPlaylistType === 'xtream') {
    const ci = _consInfo;
    L.push(
        ci ?
            `Account check: ${ci.active} of ${ci.max} connection${
                ci.max === 1 ? '' : 's'} in use · status ${ci.status || '?'}${
                ci.exp ? ` · expires ${new Date(ci.exp).toLocaleDateString()}` :
                         ''} · checked ${ago(ci.at)}${
                accountProblemText(ci) ?
                    ' · ⚠️ ' + accountProblemText(ci) :
                    ''}` :
            'Account check: not run yet (runs on the first failure of a stream)');
  }
  L.push('');
  const pt = performance.timing;
  if (pt && pt.navigationStart)
    L.push(`Page: DOM ready ${
        pt.domContentLoadedEventEnd - pt.navigationStart} ms · load ${
        pt.loadEventEnd > 0 ? pt.loadEventEnd - pt.navigationStart : '?'} ms`);
  L.push(
      'Startup marks (ms since script start): ' +
      _perfMarks.map(m => `${m.label} ${m.t}`).join(' · '));
  L.push('');
  L.push(`Errors (last ${_diagLog.length}):`);
  if (!_diagLog.length) L.push('  none');
  let prevHeader = false;
  for (let i = _diagLog.length - 1; i >= 0; i--) {
    const e = _diagLog[i];
    if (e.prev && !prevHeader) {
      prevHeader = true;
      L.push('  ── earlier runs ──');
    }
    L.push(`  ${
        e.prev ? new Date(e.t).toLocaleString() :
                 new Date(e.t).toLocaleTimeString()}  ${e.msg}`);
  }
  return L;
}
function renderDiag() {
  const pre = document.getElementById('diagText');
  if (!pre) return;
  pre.textContent = diagLines().join('\n');
}
function openDiag() {
  const ov = document.getElementById('diagOverlay');
  if (!ov) return;
  if (settingsOpen) closeSettings();
  diagOpen = true;
  ov.classList.remove('hidden');
  renderDiag();
  if (!_appVersion)
    fetch('appinfo.json')
        .then(r => r.json())
        .then(j => {
          _appVersion = j.version || '';
          if (diagOpen) renderDiag();
        })
        .catch(() => {});
  const pre = document.getElementById('diagText');
  if (pre) pre.scrollTop = 0;
}
function closeDiag() {
  if (!diagOpen) return;
  diagOpen = false;
  const ov = document.getElementById('diagOverlay');
  if (ov) ov.classList.add('hidden');
}
function handleDiagKey(e) {
  const k = e.key, kc = e.keyCode;
  const pre = document.getElementById('diagText');
  if (k === 'ArrowUp' || kc === 38) {
    e.preventDefault();
    if (pre) pre.scrollTop -= 160;
  } else if (k === 'ArrowDown' || kc === 40) {
    e.preventDefault();
    if (pre) pre.scrollTop += 160;
  } else if (k === 'Enter' || kc === 13) {
    e.preventDefault();
    renderDiag();
  } else if (kc === 403 || k === 'ColorF0Red') {
    e.preventDefault();
    _diagLog.length = 0;
    diagSave();
    renderDiag();
  }
}

function clearFavorites() {
  favoriteIds.clear();
  saveFavorites();
  document.querySelectorAll('.epg-fav-btn, .epg-info-fav-btn').forEach(el => {
    el.textContent = '☆';
    el.classList.remove('fav-active');
  });
  refreshViewIfLoaded();
  if (settingsOpen) renderSettings();
}

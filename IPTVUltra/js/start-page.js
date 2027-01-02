/**
 * @fileoverview Saved playlists and remote navigation on the start page.
 */

// ----- Saved Playlists Management -----
function loadSavedPlaylists() {
  const saved = localStorage.getItem('iptv_playlists');
  if (saved) try {
      savedPlaylists = JSON.parse(saved);
    } catch (e) {
    }
  renderSavedPlaylists();
}
function savePlaylistsToStorage() {
  const ok = storageSet('iptv_playlists', JSON.stringify(savedPlaylists));
  renderSavedPlaylists();
  if (!ok) {
    diagLog('Saved playlists: the storage is full, the save failed');
    updateStartStatus(
        'The TV storage is full. The playlists are not saved.', true);
  }
  return ok;
}
function addPlaylist(url, name, epgUrl) {
  if (!url) return;
  const existing = savedPlaylists.find(p => p.url === url);
  if (existing) {
    const before = {...existing};
    existing.name = name || existing.name;
    existing.epgUrl = epgUrl !== undefined ? epgUrl : (existing.epgUrl || '');
    if (!savePlaylistsToStorage()) {
      // The entry in memory stays the same as the saved entry. The error
      // message stays, and the fields keep the text for a new attempt.
      Object.assign(existing, before);
      renderSavedPlaylists();
      return;
    }
    updateStartStatus(
        `Playlist "${existing.name}" updated!`, false, true, false, 0);
  } else {
    savedPlaylists.push(
        {name: name || url.substring(0, 40), url, epgUrl: epgUrl || ''});
    if (!savePlaylistsToStorage()) {
      savedPlaylists.pop();  // the fields keep the text for a new attempt
      renderSavedPlaylists();
      return;
    }
    updateStartStatus(`Playlist saved!`, false, true, false, 0);
  }
  setTimeout(() => updateStartStatus('Ready', false, false, false, 0), 2000);
  newM3uUrl.value = '';
  newM3uName.value = '';
  newEpgUrl.value = '';
  updateFocusableElements();
  focusElement(0);
}
/**
 * Removes all the data of playlists that you deleted: the favorites, the
 * settings, the saved searches, the channels that you watched, the measured
 * quality, the movies and the series (favorites, progress, and subtitle sync),
 * the channel list, and the guide data. The URLs in this data can have a
 * password. The data of the other playlists stays.
 * @param {!Array<!Object>} removed The deleted playlists.
 * @param {boolean=} all True for Clear All: also the data of a playlist that
 *     you opened but did not save.
 */
function forgetPlaylists(removed, all = false) {
  const inUse = new Set(savedPlaylists.map(playlistKeyOf));
  let keys = removed.map(playlistKeyOf);
  if (all)
    keys = [...new Set(
        keys.concat(Object.keys(playlistState), Object.keys(vodFavs)))];
  keys = keys.filter(k => !inUse.has(k));
  try {
    const lastUrl = localStorage.getItem('last_m3u_url');
    if (lastUrl && (!savedPlaylists.length || keys.includes('m:' + lastUrl)))
      localStorage.removeItem('last_m3u_url');
    if (all || keys.includes(localStorage.getItem(LAST_PLAYLIST_KEY)))
      localStorage.removeItem(LAST_PLAYLIST_KEY);
    // The favorites from before version 3.12 are for all playlists. A playlist
    // that the user did not open since then needs them.
    if (savedPlaylists.every(
            p => Array.isArray((playlistState[playlistKeyOf(p)] || {}).favs)))
      localStorage.removeItem('iptv_favorites');
  } catch (_) { /* storage unavailable */
  }
  if (!keys.length && !all) return;
  // The playlist can be open, or its load can continue
  if (_activePlaylistKey && (all || keys.includes(_activePlaylistKey)))
    goToHomeScreen();
  if (all || keys.includes(_loadKey)) {
    _loadKey = '';
    if (_loadAbortController) _loadAbortController.abort();
  }
  // A key can be the start of a different key: the longest key owns the entry
  const owned = (t) => {
    const len = (list) => Math.max(
        0, ...list.filter(k => t.startsWith(k + '|')).map(k => k.length));
    return len(keys) > len([...inUse]);
  };
  for (const k of keys) {
    delete playlistState[k];
    delete vodFavs[k];
  }
  savePlaylistState();
  saveJson('iptv_vod_favorites', vodFavs);
  // The keys of these objects start with the key of the playlist
  for (const [name, data] of [
           [STREAM_TECH_KEY, _streamTech], ['iptv_vod_progress', vodProgress],
           ['iptv_vod_subsync', vodSubSync], ['iptv_vod_tech', vodTech]]) {
    for (const t in data)
      if (all || owned(t)) delete data[t];
    saveJson(name, data);
  }
  _measuredRows = null;
  // The log can have names of channels and servers
  _lastStreamFail = null;
  _diagLog.length = 0;
  diagSave();
  if (typeof IDBKeyRange === 'undefined') return;
  if (all) {
    for (const store of ['playlists', 'epg'])
      cacheDeleteKeys(store, [IDBKeyRange.lowerBound('')]);
    return;
  }
  cacheDeleteKeys('playlists', keys.concat(keys.map(k => 'xmltv|' + k)));
  // The guide data of a longer key in use stays. epgSweepCache removes the old
  // programs of the other channels later.
  const longer = (k) => [...inUse].some(u => u.startsWith(k + '|'));
  cacheDeleteKeys(
      'epg',
      keys.filter(k => !longer(k))
          .map(k => IDBKeyRange.bound(k + '|', k + '|\uffff')));
}
/**
 * Asks before the app deletes a playlist, because all its data goes too.
 * @param {number} idx The position in savedPlaylists.
 */
function askRemovePlaylist(idx) {
  const p = savedPlaylists[idx];
  if (!p) return;
  showConfirmDialog(
      '⚠️ Delete Playlist',
      `Delete "${p.name || 'this playlist'}"? This also erases its ` +
          'favorites, its settings, and your progress in its movies and series.',
      () => {
        const i = savedPlaylists.indexOf(p);
        if (i >= 0) removePlaylist(i);
      });
}
function removePlaylist(idx) {
  const removed = savedPlaylists.splice(idx, 1);
  if (selectedPlaylistId === idx) {
    selectedPlaylistId = null;
    setLoadSelectedButtonEnabled(false);
  } else if (selectedPlaylistId !== null && selectedPlaylistId > idx) {
    selectedPlaylistId--;  // the selected item moved up by 1
  }
  // The call also renders the list
  if (savePlaylistsToStorage()) forgetPlaylists(removed);
  updateFocusableElements();
  focusElement(0);
}
function clearAllPlaylists() {
  const removed = savedPlaylists;
  savedPlaylists = [];
  selectedPlaylistId = null;
  if (savePlaylistsToStorage()) forgetPlaylists(removed, true);
  setLoadSelectedButtonEnabled(false);
  updateFocusableElements();
  focusElement(0);
  updateStartStatus('All playlists cleared', false, true, false, 0);
  setTimeout(() => updateStartStatus('Ready', false, false, false, 0), 2000);
}
function renderSavedPlaylists() {
  const container = document.getElementById('savedSourcesList');
  if (!container) return;
  if (!savedPlaylists.length) {
    container.innerHTML =
        '<div class="empty-saved">No saved playlists yet. Add one below!</div>';
    updateFocusableElements();
    return;
  }
  container.innerHTML = '';
  savedPlaylists.forEach((p, idx) => {
    const div = document.createElement('div');
    div.className = 'saved-item';
    div.tabIndex = 0;  // the arrow keys can give it the focus
    if (idx === selectedPlaylistId) div.style.background = '#2a3a70';
    div.onclick = () => {
      document.querySelectorAll('.saved-item')
          .forEach(i => i.style.background = '#1e2028');
      div.style.background = '#2a3a70';
      selectedPlaylistId = idx;
      setLoadSelectedButtonEnabled(true);
      if (p.type === 'xtream') {
        switchTab('xtream');
        xtreamServer.value = p.url;
        xtreamUsername.value = p.username || '';
        xtreamPassword.value = p.password || '';
        xtreamEpgUrl.value = p.epgUrl || '';
        xtreamName.value = p.name || '';
      } else {
        switchTab('m3u');
        newM3uUrl.value = p.url;
        newM3uName.value = p.name;
        newEpgUrl.value = p.epgUrl || '';
      }
    };
    let displayUrl, subLine = '';
    if (p.type === 'xtream') {
      try {
        displayUrl = `🔑 ${p.username}@${new URL(p.url).host}`;
      } catch {
        displayUrl = `🔑 ${p.username}@${p.url}`;
      }
    } else {
      displayUrl = p.url.substring(0, 54) + (p.url.length > 54 ? '…' : '');
    }
    if (p.epgUrl)
      subLine =
          `<div class="saved-epg">📅 ${escapeHtml(p.epgUrl.substring(0, 50))}${
              p.epgUrl.length > 50 ? '…' : ''}</div>`;
    div.innerHTML = `<div class="saved-info"><div class="saved-name">${
        escapeHtml(p.name)}</div><div class="saved-url">${
        escapeHtml(displayUrl)}</div>${subLine}</div>
            <div class="saved-actions"><button class="edit-saved" onclick="event.stopPropagation(); editPlaylist(${
        idx});">✏️</button>
            <button class="delete-saved" onclick="event.stopPropagation(); askRemovePlaylist(${
        idx});">✕</button></div>`;
    container.appendChild(div);
  });
  updateFocusableElements();
}

// ----- Remote Navigation for Start Page -----
let focusableElements = [];
let currentFocusIndex = 0;
function updateFocusableElements() {
  if (!startPage.classList.contains('hidden')) {
    focusableElements = [];
    if (clearAllBtn) focusableElements.push(clearAllBtn);
    document.querySelectorAll('.saved-item')
        .forEach(el => focusableElements.push(el));
    if (tabXtream) focusableElements.push(tabXtream);
    if (tabM3u) focusableElements.push(tabM3u);
    if (activeTab === 'm3u') {
      if (newM3uUrl) focusableElements.push(newM3uUrl);
      if (newEpgUrl) focusableElements.push(newEpgUrl);
      if (newM3uName) focusableElements.push(newM3uName);
      if (saveNewBtn) focusableElements.push(saveNewBtn);
      if (startDemoBtn) focusableElements.push(startDemoBtn);
    } else {
      if (xtreamServer) focusableElements.push(xtreamServer);
      if (xtreamUsername) focusableElements.push(xtreamUsername);
      if (xtreamPassword) focusableElements.push(xtreamPassword);
      if (xtreamEpgUrl) focusableElements.push(xtreamEpgUrl);
      if (xtreamName) focusableElements.push(xtreamName);
      if (saveXtreamBtn) focusableElements.push(saveXtreamBtn);
    }
    if (loadSelectedBtn && !loadSelectedBtn.disabled)
      focusableElements.push(loadSelectedBtn);
    const sb = document.getElementById('settingsBtn');
    if (sb) focusableElements.push(sb);
  }
}
function focusElement(idx) {
  if (!focusableElements.length) return;
  if (idx < 0) idx = 0;
  if (idx >= focusableElements.length) idx = focusableElements.length - 1;
  currentFocusIndex = idx;
  const el = focusableElements[currentFocusIndex];
  if (el) {
    el.focus();
    el.scrollIntoView({block: 'nearest'});
  }
}

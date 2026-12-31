/**
 * @fileoverview Initialization. Keep this file last: it runs the start-up code.
 */

// ----- Initialization -----

// Favorites are loaded per playlist when one is applied (favoritesLoad);
// 'iptv_favorites' is only read to convert old ones
loadSavedPlaylists();
const lastUrl = localStorage.getItem('last_m3u_url');
if (lastUrl) newM3uUrl.value = lastUrl;
// Force a channel list refresh to show favorites
if (currentGroup === 'favorites') refreshCurrentView();

// Auto-load the last playlist (setting). On failure the loader leaves the
// start page showing the error, so nothing else is needed here.
if (settings.autoLoad) {
  let lastKey = null;
  try {
    lastKey = localStorage.getItem(LAST_PLAYLIST_KEY);
  } catch (_) { /* storage unavailable */
  }
  const idx = lastKey ?
      savedPlaylists.findIndex(pl => playlistKeyOf(pl) === lastKey) :
      -1;
  if (idx >= 0) {
    const p = savedPlaylists[idx];
    selectedPlaylistId = idx;
    renderSavedPlaylists();  // show the selected item
    updateStartStatus(`Auto-loading "${p.name}" …`, false, false, true, 0);
    // The read of the cached list starts immediately
    if (p.type === 'xtream')
      loadXtreamPlaylist(p.url, p.username, p.password, p.epgUrl || '');
    else
      loadM3UFromUrl(p.url, p.epgUrl || '');
  }
}
// The app loads the script of a live engine only when the settings select it.
// With an automatic load, the script (888 KB) waits until the cached list is on
// the screen, or until the app knows that it must download the list.
if (!isLoading) preloadEngineScript();
perfMark('init-done');
setTimeout(() => {
  updateFocusableElements();
  focusElement(0);
}, 500);
// Rooted TV? Then the AV sync row appears in Settings and a saved offset is
// applied
setTimeout(() => {
  hbProbe().then(ok => {
    if (ok && settings.avSync >= 0 && !document.hidden)
      avSyncApply(settings.avSync);
    if (settingsOpen) renderSettings();
  });
}, 1500);

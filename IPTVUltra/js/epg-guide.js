/**
 * @fileoverview Xtream API helpers, EPG toasts, the guide layout, catch-up,
 * lazy Xtream EPG, and the minute tick.
 */

// ----- Xtream API -----
/**
 * Saves an Xtream playlist, or updates the saved playlist with the same server
 * and user name.
 * @param {string} serverUrl
 * @param {string} username
 * @param {string} password
 * @param {string} name Empty for the default name.
 * @param {string=} epgUrl Optional XMLTV address. Empty removes it, and
 *     `undefined` keeps the saved address.
 */
function addXtreamPlaylist(serverUrl, username, password, name, epgUrl) {
  const existing = savedPlaylists.find(
      p => p.type === 'xtream' && p.url === serverUrl &&
          p.username === username);
  if (existing) {
    const before = {...existing};
    existing.name = name || existing.name;
    existing.password = password;
    if (epgUrl !== undefined) existing.epgUrl = epgUrl;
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
    let displayName = name;
    if (!displayName) {
      try {
        displayName = `${username}@${new URL(serverUrl).host}`;
      } catch {
        displayName = username;
      }
    }
    savedPlaylists.push({
      type: 'xtream',
      name: displayName,
      url: serverUrl,
      username,
      password,
      epgUrl: epgUrl || ''
    });
    if (!savePlaylistsToStorage()) {
      savedPlaylists.pop();  // the fields keep the text for a new attempt
      renderSavedPlaylists();
      return;
    }
    updateStartStatus('Xtream playlist saved!', false, true, false, 0);
  }
  setTimeout(() => updateStartStatus('Ready', false, false, false, 0), 2000);
  xtreamServer.value = '';
  xtreamUsername.value = '';
  xtreamPassword.value = '';
  xtreamEpgUrl.value = '';
  xtreamName.value = '';
  updateFocusableElements();
  focusElement(0);
}

// ── EPG Toast Notifications ───────────────────────────────────
let _epgToastTimer = null;
function showEPGToast(msg, type = 'loading', title) {
  const toast = document.getElementById('epgToast');
  const titleEl = document.getElementById('epgToastTitle');
  const msgEl = document.getElementById('epgToastMsg');
  const spinner = document.getElementById('epgToastSpinner');
  if (!toast) return;
  if (_epgToastTimer) {
    clearTimeout(_epgToastTimer);
    _epgToastTimer = null;
  }
  const titles = {
    loading: 'EPG Loading',
    error: 'EPG Error',
    success: 'EPG Ready'
  };
  toast.className = `epg-toast epg-toast--${type} epg-toast--visible`;
  if (titleEl) titleEl.textContent = title || titles[type] || 'EPG';
  if (msgEl) msgEl.textContent = msg;
  if (spinner) spinner.style.display = type === 'loading' ? '' : 'none';
}
function hideEPGToast(delayMs = 0) {
  const dismiss = () => {
    const toast = document.getElementById('epgToast');
    if (toast) toast.classList.remove('epg-toast--visible');
  };
  if (delayMs > 0) {
    _epgToastTimer = setTimeout(dismiss, delayMs);
  } else {
    dismiss();
  }
}

// ── EPG Guide Layout ──────────────────────────────────────────
const EPG_PX_PER_MIN = 8;  // pixels per minute — ~3.6h visible on 1920px screen
const EPG_AHEAD_HOURS = 6;      // guide window ahead of now
const EPG_PAST_HOURS_MIN = 1;   // behind now when no channel offers catch-up
const EPG_PAST_HOURS_MAX = 72;  // behind now with catch-up (provider archives
                                // are 1–7 days; the guide shows up to 3)
let EPG_WIN_HOURS = EPG_PAST_HOURS_MIN +
    EPG_AHEAD_HOURS;  // total window; recomputed per playlist by epgPastHours()
// Hours of history the guide shows: 1 h, or the longest catch-up archive in the
// playlist (capped)
// The value stays until the channel list changes. Each EPG reply reads it, and
// a loop on 18k channels for each reply is too slow on the TV.
let _epgPastHoursFor = null, _epgPastHoursLen = -1, _epgPastHoursVal = 0;
function epgPastHours() {
  if (_epgPastHoursFor === channels && _epgPastHoursLen === channels.length)
    return _epgPastHoursVal;
  let days = 0;
  for (const ch of channels)
    if (ch.archive > days) days = ch.archive;
  _epgPastHoursFor = channels;
  _epgPastHoursLen = channels.length;
  _epgPastHoursVal =
      days ? Math.min(EPG_PAST_HOURS_MAX, days * 24) : EPG_PAST_HOURS_MIN;
  return _epgPastHoursVal;
}

// ── Catch-up (provider timeshift archive) ─────────────────────
// Xtream channels flagged tv_archive carry `archive` (days). Past programmes on
// those rows within the archive are playable: the guide extends into the past
// (epgPastHours), Left/Right move a programme cursor (epgFocusT) along the
// focused row, and OK on a past programme plays the provider's timeshift
// stream: /timeshift/<user>/<pass>/<minutes>/<YYYY-MM-DD:HH-MM>/<streamId>.ts,
// start time expressed in the server's timezone (server_info.timezone from the
// auth call). Past programmes come from get_simple_data_table (full table incl.
// history, with has_archive); the short EPG only lists what is coming up. While
// a timeshift stream plays, `catchup` holds the programme and the live slot
// plays it; any channel change returns to live.
let catchup = null;  // { chIdx, prog, url, dur } while a timeshift stream plays
let epgFocusT = 0;   // programme cursor time in the guide (ms); 0 = "now"
const _epgFullFetched = new Set();  // tvgIds whose full table (history) has
                                    // been requested this session
const _epgFullPending = new Set();
function channelHasCatchup(ch) {
  return !!(_xt && ch && ch.archive > 0 && ch.streamId !== undefined);
}
function progIsCatchup(ch, p, now) {
  if (!channelHasCatchup(ch) || p.stop > (now || Date.now())) return false;
  if (p.hasArchive === false) return false;
  return p.start >= (now || Date.now()) - ch.archive * 86400000;
}
// The panel expects the timeshift start in the same clock it prints its EPG
// `start` strings in. That is not reliably server_info.timezone (one panel
// reports Europe/Amsterdam yet prints UTC strings), so the offset is learnt
// from the EPG itself: `start` string vs `start_timestamp`
// (xtreamNoteEpgOffset).
// `offMin` is the offset of the listing of the program, if the EPG gave one.
// A program on the other side of a daylight saving change has a different
// offset than the current time.
function fmtTimeshiftStart(ms, tz, offMin) {
  const off = typeof offMin === 'number' ? offMin :
      typeof _xt === 'object' && _xt && typeof _xt.epgOffsetMin === 'number' ?
                                           _xt.epgOffsetMin :
                                           null;
  const d = new Date(ms + (off !== null ? off * 60000 : 0));
  const p = n => String(n).padStart(2, '0');
  if (off !== null) {
    return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${
        p(d.getUTCDate())}:${p(d.getUTCHours())}-${p(d.getUTCMinutes())}`;
  }
  try {
    const parts = new Intl
                      .DateTimeFormat('en-GB', {
                        timeZone: tz || 'UTC',
                        year: 'numeric',
                        month: '2-digit',
                        day: '2-digit',
                        hour: '2-digit',
                        minute: '2-digit',
                        hour12: false
                      })
                      .formatToParts(new Date(ms));
    const g = t => (parts.find(x => x.type === t) || {}).value || '00';
    return `${g('year')}-${g('month')}-${g('day')}:${
        g('hour') === '24' ? '00' : g('hour')}-${g('minute')}`;
  } catch (_) {
    const u = new Date(ms);
    return `${u.getUTCFullYear()}-${p(u.getUTCMonth() + 1)}-${
        p(u.getUTCDate())}:${p(u.getUTCHours())}-${p(u.getUTCMinutes())}`;
  }
}
/**
 * Gives the listing that starts last before the current time, else the first
 * listing. The clock of the panel can change (daylight saving time). Thus,
 * the offset sample must be near the current time.
 * @param {?Array<!Object>} listings The epg_listings of a reply.
 * @return {?Object}
 */
function epgListingNearNow(listings) {
  if (!Array.isArray(listings) || !listings.length) return null;
  const now = Date.now() / 1000;
  let best = null, bestTs = -Infinity, first = null;
  for (const ep of listings) {
    const ts = parseInt(ep.start_timestamp);
    if (isNaN(ts)) continue;
    if (!first) first = ep;
    if (ts <= now && ts > bestTs) {
      best = ep;
      bestTs = ts;
    }
  }
  return best || first;
}
// Learn the panel's clock from one EPG listing: minutes between its `start`
// string (read as UTC) and start_timestamp. Each reply gives a new sample. A
// different sample replaces the value (daylight saving time).
/**
 * The clock offset of the panel for 1 listing: the minutes between its
 * `start` string (read as UTC) and start_timestamp.
 * @param {?Object} ep A listing.
 * @return {?number} The offset in minutes, or null.
 */
function epgListingOffset(ep) {
  if (!ep || !ep.start) return null;
  const m =
      String(ep.start).match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
  const ts = parseInt(ep.start_timestamp) * 1000;
  if (!m || isNaN(ts)) return null;
  const asUtc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  const off = Math.round((asUtc - ts) / 60000);
  return Math.abs(off) > 14 * 60 ? null : off;
}
// The number of replies in sequence with the same new offset before the
// offset changes. A panel that merges EPG sources can give 2 offsets that
// alternate; one reply must not change the offset (and write the cache).
const EPG_OFFSET_CONFIRM = 3;
function xtreamNoteEpgOffset(ep) {
  if (!_xt) return;
  const off = epgListingOffset(ep);
  if (off === null) return;
  if (_xt.epgOffsetMin === off) {
    _xt.epgOffsetCand = null;
    return;
  }
  if (_xt.epgOffsetMin != null) {  // the first sample sets the value at once
    const c = _xt.epgOffsetCand;
    _xt.epgOffsetCand = c && c.off === off ? {off, n: c.n + 1} : {off, n: 1};
    if (_xt.epgOffsetCand.n < EPG_OFFSET_CONFIRM) return;
  }
  _xt.epgOffsetCand = null;
  _xt.epgOffsetMin = off;
  // Remember it with the cached playlist so a cached launch can build catch-up
  // URLs before any EPG fetch
  const key = _activePlaylistKey, xt = _xt;
  if (key)
    cacheGet('playlists', key).then(rec => {
      if (rec && _xt === xt && _activePlaylistKey === key &&
          rec.epgOffsetMin !== off) {
        rec.epgOffsetMin = off;
        cachePut('playlists', key, rec);
      }
    });
}
/**
 * Gives the archive URL of a program.
 * @param {!Object} ch The channel.
 * @param {!Object} prog The program.
 * @param {number=} start The start of the archive (ms), for a part of the
 *     program.
 * @param {string=} ext The format: 'm3u8' or 'ts'.
 * @return {string}
 */
function catchupUrl(ch, prog, start = prog.start, ext = catchupExt()) {
  // The archive starts at the full minute before `start`
  const mins =
      Math.max(1, Math.ceil(prog.stop / 60000) - Math.floor(start / 60000));
  // The archive is indexed by provider time. A catch-up keeps the correction
  // of its start: the setting can change while it plays.
  const shift = prog.shift === undefined ?
      prog.start - epgUnshiftTime(prog.start) :
      prog.shift;
  return `${_xt.base}/timeshift/${encodeURIComponent(_xt.user)}/${
      encodeURIComponent(_xt.pass)}/${mins}/${
      fmtTimeshiftStart(
          start - shift, _xt.tz, prog.tsOff)}/${ch.streamId}.${ext}`;
}
/**
 * Gives the .ts archive from the minute of a position in a program.
 * @param {!Object} ch The channel.
 * @param {!Object} prog The program.
 * @param {number} pos The position in the program (s).
 * @return {{url: string, from: number}} The URL, and the position where its
 *     media starts. It is less than 0 when the program does not start at a full
 *     minute.
 */
function catchupPart(ch, prog, pos) {
  const last = Math.max(prog.start, prog.stop - 1000);
  const ms = Math.min(last, prog.start + Math.max(0, pos) * 1000);
  const start = Math.floor(ms / 60000) * 60000;
  return {
    url: catchupUrl(ch, prog, start, 'ts'),
    from: (start - prog.start) / 1000
  };
}
// When Shaka Player is the live engine, a catch-up first uses the archive as
// HLS (.m3u8): Shaka Player then plays E-AC-3 audio and gives the tracks
// menu. If the provider does not send the archive as HLS, the catch-up
// continues with the .ts URL, and the next catch-ups of the session use the
// .ts URL immediately. The .ts archive also plays in Shaka Player, through
// TsArchiveStream (live-stream.js). If that is not possible, the native
// pipeline plays it.
let _catchupHlsFailed = false;
// The channels with a .ts archive that Shaka Player cannot play
const _catchupTsBad = new Set();
/** The key of the channel of the catch-up: 2 providers can have the same ID. */
const catchupTsKey = () =>
    `${_xt ? _xt.base : ''}|${channels[catchup.chIdx].streamId}`;
function catchupExt() {
  return liveMseEngine() === 'shaka' && !_catchupHlsFailed ? 'm3u8' : 'ts';
}
/**
 * Tells if only the native pipeline can play the archive of a channel: Shaka
 * Player could not play its live stream, and the archive has the same media.
 * On the C4, the tries of Shaka Player took 30 s (2027-01-02).
 * @param {!Object} ch The channel.
 * @return {boolean}
 */
function catchupNative(ch) {
  return _hlsBroken.has(ch.url);
}
/**
 * Tells if a URL is the .ts archive of the catch-up, and the app can play it.
 * @param {string} url
 * @return {boolean}
 */
function catchupTsPlays(url) {
  return !!catchup && catchup.url === url && !isHlsUrl(url) && tsStreamsOn() &&
      !!_xt && !catchup.native && !!channels[catchup.chIdx] &&
      !_catchupTsBad.has(catchupTsKey());
}
/**
 * Makes the stream of the .ts archive, from the position of the catch-up.
 * @param {string} url The URL of the catch-up.
 * @param {function(!TsLiveStream, string, boolean)} onFail
 * @param {function(number): boolean} canWait
 * @return {!TsArchiveStream}
 */
function catchupTsStream(url, onFail, canWait) {
  const c = catchup, ch = channels[c.chIdx], xt = _xt;
  catchupStopSeek(c);
  c.seekTo = Math.max(0, (c.seekTo || 0) - c.lead);
  c.lead = 0;
  c.moveTo = c.seekTo;
  const prog = Object.assign({shift: c.shift}, c.prog);
  return new TsArchiveStream(
      url, pos => _xt === xt ? catchupPart(ch, prog, pos) : {url, from: 0},
      c.dur, c.moveTo, onFail, canWait);
}
/**
 * Gives the .ts archive for the native pipeline, from the full minute of the
 * position. The app does not seek in this file: each minute of some archives
 * has its own clock, and after a seek the pipeline played a different part,
 * gave a position that was not correct, and ended after some seconds (seen on
 * the C4, 2027-01-02). With no seek, the archive played correctly.
 * @param {!Object} c The catch-up.
 * @return {string} The URL.
 */
function catchupNativeUrl(c) {
  catchupStopSeek(c);
  // Shaka Player counted the position in the .m3u8 from the full minute
  const lead =
      c.lead || (c.base === null && isHlsUrl(c.url) ? catchupLead(c) : 0);
  const pos = Math.max(0, (c.seekTo || 0) - lead);
  const part = _xt && channels[c.chIdx] ?
      catchupPart(
          channels[c.chIdx], Object.assign({shift: c.shift}, c.prog), pos) :
      {url: c.url, from: 0};
  c.lead = 0;
  c.opened = Date.now();
  c.base = part.from;
  c.seekTo = Math.max(0, part.from);
  catchupSetNext(c);
  return part.url;
}
/**
 * Removes a seek that waits.
 * @param {!Object} c The catch-up.
 */
function catchupStopSeek(c) {
  clearTimeout(c.timer);
  c.waits = false;
  c.moveTo = -1;
}
/**
 * Loads the catch-up at catchup.seekTo.
 * @param {!Object} c The catch-up.
 */
function catchupLoad(c) {
  umsNoteCurrentId();
  if (loadLiveSource(c.url)) {
    umsRelease(liveUms);
    liveUms = null;
  } else {
    liveUmsRefresh();
  }
  videoPlayer.play().catch(() => {});
}
/**
 * Plays the catch-up from its .ts URL after Shaka Player could not play the
 * .m3u8 URL, or on the native pipeline after the .ts URL failed.
 * @param {string} url The URL of the catch-up.
 * @param {boolean=} hlsWorks True when the archive played as HLS before a
 *     network error. Then the next catch-ups use the .m3u8 URL again.
 */
function catchupHlsFailed(url, hlsWorks = false) {
  const c = catchup;
  if (isHlsUrl(url)) {
    if (!hlsWorks) _catchupHlsFailed = true;
    // Shaka Player counted the position from the full minute
    if (hlsWorks) c.lead = catchupLead(c);
    c.url = url.replace(/\.m3u8$/, '.ts');
    diagLog(
        hlsWorks ?
            'Catch-up: a network error stopped Shaka Player → .ts URL' :
            'Catch-up: Shaka Player cannot play the archive as HLS → .ts URL');
    catchupLoad(c);
    return;
  }
  c.native = true;
  umsNoteCurrentId();
  setNativeSrc(catchupNativeUrl(c));
  liveUmsRefresh();
  videoPlayer.play().catch(() => {});
}
/**
 * Gives the media before the program in an archive that starts at a full
 * minute.
 * @param {!Object} c The catch-up.
 * @return {number} The time (s).
 */
function catchupLead(c) {
  return c.prog.start % 60000 / 1000;
}
/**
 * Tells if the media of the catch-up is a .ts archive, which has only a part of
 * the program. Its position does not include catchupLead().
 * @return {boolean}
 */
function catchupIsPart() {
  return !!catchup && (catchup.base !== null || !!catchupStream());
}
/**
 * Keeps the position of the catch-up that plays, before its engine stops. The
 * next load of the catch-up starts there. Before the metadata of the stream,
 * the position is not known: the last value stays.
 * @param {string} url The URL that plays.
 */
function catchupKeepPosition(url) {
  if (!catchup || catchup.url !== url) return;
  const plays = videoPlayer.readyState >= 1 && videoPlayer.currentTime > 0;
  if (catchupPlayed()) catchup.played = true;
  if (catchup.moveTo >= 0 || plays) catchup.seekTo = catchupPos();
  if (plays) catchup.failAt = catchup.seekTo;
}
/**
 * Tells if the native pipeline still loads the catch-up. The position is then
 * seekTo.
 * @return {boolean}
 */
function catchupNoMeta() {
  return !liveEngineActive() && videoPlayer.readyState < 1;
}
/**
 * Tells if the catch-up played from its start position. Shaka Player has the
 * start position before the picture.
 * @return {boolean}
 */
function catchupPlayed() {
  return videoPlayer.readyState >= 1 && catchupPos() > catchup.seekTo + 1;
}
/**
 * Gives the position in the program of a catch-up. The media time of a .ts
 * archive starts at 0 where the download started, not at the program start.
 * @return {number} The position (s).
 */
function catchupPos() {
  // A seek that waits for its media
  if (catchup.moveTo >= 0) return catchup.moveTo;
  if (catchupNoMeta()) return catchup.seekTo;
  const s = catchupStream(), t = videoPlayer.currentTime || 0;
  const base = s ? s.base : catchup.base;
  return base === null ? t : Math.max(0, base + t);
}
/**
 * Gives the last position that the player can go to. The end that Shaka Player
 * permits is a little behind the media that came.
 * @param {!TsArchiveStream} s
 * @return {number} The media time (s).
 */
function catchupLast(s) {
  const r = videoPlayer.seekable, end = Math.max(0, s.end - s.base - 1);
  return r.length && !s.finished ? Math.min(end, r.end(r.length - 1)) : end;
}
/**
 * Goes to a position when its media came.
 * @param {!Object} c The catch-up.
 * @param {!TsArchiveStream} s Its stream.
 * @param {number} pos The position (s).
 */
function catchupWait(c, s, pos) {
  clearTimeout(c.timer);
  c.waits = false;
  if (catchup !== c || catchupStream() !== s) return;
  const end = catchupLast(s);
  if (pos - s.base < end || s.finished) {
    c.moveTo = -1;
    videoPlayer.currentTime = Math.min(pos - s.base, end);
    return;
  }
  c.moveTo = pos;
  // The download waits because the memory is full: the media that waits must
  // play
  if (s.held) videoPlayer.currentTime = end;
  c.timer = setTimeout(() => catchupWait(c, s, pos), 250);
}
// Short presses that go out of the buffer wait for this time. Then they open 1
// connection, not 1 for each press.
const CATCHUP_SEEK_WAIT_MS = 400;
/**
 * Goes to a position in the program of a catch-up.
 * @param {number} pos The position (s).
 */
function catchupSeek(pos) {
  const c = catchup, s = catchupStream(), grew = c.growing;
  catchupStopGrowing(c);
  if (!catchupNoMeta()) catchupEdgePlays();
  if (c.moveTo < 0 && catchupPlayed()) c.played = true;
  // catchupEnded: the media from the earliest position counts as played
  c.from = Math.min(
      c.from, Math.max(0, pos - (catchupIsPart() ? 0 : catchupLead(c))));
  if (!catchupIsPart()) {
    if (catchupNoMeta()) c.seekTo = pos;
    videoPlayer.currentTime = pos;
    return;
  }
  clearTimeout(c.timer);
  pos = Math.max(0, Math.min(c.dur - 1, pos));
  if (!s) {
    if (!c.waits) {
      c.stepFrom = catchupPos();
      c.grew = grew;
    }
    c.moveTo = pos;
    c.waits = true;
    c.timer = setTimeout(() => catchupOpenAt(c, pos), CATCHUP_SEEK_WAIT_MS);
    return;
  }
  const t = pos - s.base, now = videoPlayer.currentTime || 0;
  // Also while the app waits for media that comes soon (catchupWait)
  if (c.moveTo < 0 || (!c.waits && s.started)) {
    const b = videoPlayer.buffered;
    let have = false, from = 0;
    for (let i = 0; i < b.length && !have; i++) {
      have = b.start(i) - 0.5 <= t && t < b.end(i) - 0.5;
      // Shaka Player removes the full buffer for a position before its start
      from = b.start(i) + 0.05;
    }
    // The media that waits in the memory of the app
    const end = catchupLast(s);
    if (have || (t > now && (t <= end || s.finished))) {
      c.moveTo = -1;
      videoPlayer.currentTime =
          t > now ? Math.max(now, Math.min(t, end)) : Math.max(from, t);
      return;
    }
    // A new connection starts at a full minute. It is of no use when the media
    // of that minute comes already.
    if (t > now && catchupPart(channels[c.chIdx], c.prog, pos).from <= s.end) {
      catchupWait(c, s, pos);
      return;
    }
  }
  c.moveTo = pos;
  c.waits = true;
  c.timer = setTimeout(() => catchupOpenAt(c, pos), CATCHUP_SEEK_WAIT_MS);
}
/**
 * Opens the .ts archive at a position, when the short presses ended.
 * @param {!Object} c The catch-up.
 * @param {number} pos The position (s).
 */
function catchupOpenAt(c, pos) {
  if (catchup !== c || vodPlay.active || vodMode !== 'live') return;
  if (document.hidden) {
    c.timer = setTimeout(() => catchupOpenAt(c, pos), 1000);
    return;
  }
  const native = !catchupStream();
  // Pause during the wait for the seek: the archive opens after Play
  if (native && videoPlayer.paused && !videoPlayer.ended &&
      !videoPlayer.error && videoPlayer.readyState >= 1) {
    c.timer = setTimeout(() => catchupOpenAt(c, pos), 250);
    return;
  }
  if (native) {
    // The native pipeline starts at a full minute. A step forward must not go
    // back to the start of the minute that plays.
    const at = p => c.prog.start + p * 1000;
    let min = Math.floor(at(pos) / 60000) * 60000;
    if (pos > c.stepFrom) {
      // The archive does not have the media of the last minute
      min = Math.min(
          min,
          Math.floor((Date.now() - ARCHIVE_NATIVE_BEHIND_MS) / 60000) * 60000);
      if (min <= at(c.stepFrom)) min += 60000;
    }
    // No full minute comes after this position, or the steps end where they
    // started
    if (min > at(c.dur - 1) || pos === c.stepFrom ||
        min > Date.now() - ARCHIVE_NATIVE_BEHIND_MS ||
        (pos >= c.dur - 1 && c.stepFrom > pos)) {
      catchupStopSeek(c);
      if (videoPlayer.ended || c.grew)
        catchupEnded();
      else if (videoPlayer.error && !_errRetryTimer)
        reloadStream(true, 'step');
      return;
    }
    pos = Math.max(0, (min - c.prog.start) / 1000);
  }
  // The user asked for a new position: it gets all the automatic reloads
  _reloadAttempts = 0;
  c.failAt = 0;
  if (native) {
    // A provider with 1 connection can count the old one for some seconds
    _tsHandOverAt = Date.now();
    clearTimeout(_errRetryTimer);
    _errRetryTimer = null;
  }
  c.seekTo = pos;
  // The new position can be too new for the archive
  if (catchupIsRecent(c))
    c.played = false;
  else
    c.tries = c.triesBefore = 0;
  stopStallWatchdog();
  catchupLoad(c);
  startStallWatchdog();
}
// Server timezone is needed for timeshift start times; cached loads skip the
// auth call, so fetch it lazily
function xtreamEnsureServerInfo() {
  if (!_xt || _xt.tz || _xt.tzPending) return;
  const xt = _xt;
  xt.tzPending = true;
  netFetch(
      `${xt.base}/player_api.php?username=${xt.u}&password=${xt.pw}`,
      NET_ANSWER_MS, r => r.json())
      .then(d => {
        if (_xt !== xt) return;
        xt.tz = (d && d.server_info && d.server_info.timezone) || 'UTC';
        // The key of this playlist: a different playlist can open during the
        // read, and its record must not get this list
        const key = _activePlaylistKey;
        if (key)
          cacheGet('playlists', key).then(rec => {
            if (rec && _xt === xt && _activePlaylistKey === key &&
                rec.tz !== xt.tz) {
              rec.tz = xt.tz;
              cachePut('playlists', key, rec);
            }
          });
      })
      .catch(() => {
        if (_xt === xt) xt.tzPending = false;
      });
}
// Full EPG table (history + future) for one channel, merged into epgData
// `streamId` is the stream of the archive channel: versions share a tvg-id,
// and the first of them can have no archive.
async function fetchXtreamEpgFull(tvgId, streamId) {
  const xt = _xt;
  if (xt && streamId === undefined) streamId = _xtStreamIdByTvgId.get(tvgId);
  if (!xt || streamId === undefined || _epgFullFetched.has(tvgId)) return;
  _epgFullFetched.add(tvgId);
  _epgFullPending.add(tvgId);
  try {
    const data = await netFetch(
        `${xt.base}/player_api.php?username=${xt.u}&password=${
            xt.pw}&action=get_simple_data_table&stream_id=${streamId}`,
        NET_ANSWER_MS, resp => {
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          return resp.json();
        }, _epgCtl.signal);
    if (_xt !== xt) return;
    const listings = data && data.epg_listings;
    // An empty or bad answer is not data: a later Left asks again
    if (!Array.isArray(listings) || !listings.length) {
      setTimeout(() => _epgFullFetched.delete(tvgId), EPG_EMPTY_RETRY_MS);
      return;
    }
    const byStart = new Map();
    for (const p of epgData.get(tvgId) || []) byStart.set(p.start, p);
    xtreamNoteEpgOffset(epgListingNearNow(listings));
    for (const ep of listings) {
      const pStart = epgShiftTime(parseInt(ep.start_timestamp) * 1000),
            pStop = epgShiftTime(parseInt(ep.stop_timestamp) * 1000);
      if (isNaN(pStart) || isNaN(pStop) || pStop <= pStart) continue;
      const title = unescapeXml(decodeBase64Field(ep.title || '').trim());
      const rawDesc =
          unescapeXml(decodeBase64Field(ep.description || '').trim());
      const prog = {
        start: pStart,
        stop: pStop,
        title,
        desc: rawDesc.replace(_RE_TS_INJECT, '').trim()
      };
      // The provider gives has_archive 0 to the program that is on and to
      // the programs after it. Thus, the value is correct only for a program
      // that stopped.
      if (ep.has_archive !== undefined && pStop <= Date.now())
        prog.hasArchive = String(ep.has_archive) === '1';
      const tsOff = epgListingOffset(ep);
      if (tsOff !== null) prog.tsOff = tsOff;
      byStart.set(pStart, prog);
    }
    const progs = [...byStart.values()].sort((a, b) => a.start - b.start);
    if (!progs.length) return;
    epgData.delete(tvgId);
    epgData.set(tvgId, progs);
    epgIdMap.set(tvgId.toLowerCase(), tvgId);
    epgTrimLru();
    const m = _epgFetchMeta.get(tvgId);
    if (!m || m.status !== 'pending')
      _epgFetchMeta.set(tvgId, {at: Date.now(), status: 'done'});
    epgPersist(
        tvgId, Date.now(),
        epgShiftProgs(progs, -1));  // cache keeps provider time
    onEpgChannelUpdated(tvgId);
  } catch (_) {
    _epgFullFetched.delete(
        tvgId); /* retried next time the cursor moves there */
  } finally {
    _epgFullPending.delete(tvgId);
    if (epgMode) {
      for (const [idx, el] of epgRenderedRows) {
        const ch = currentFilteredChannels[idx];
        if (ch && ch.tvgId === tvgId)
          el.classList.remove('epg-row-loading-past');
      }
    }
  }
}
// Play a past programme from the provider archive in the live slot (Shaka
// Player or the native pipeline, see `catchupExt`). `startAt` is the position
// in the program (in s) where the stream starts. `follow` is true after a
// rewind: see catchupEnded. `quiet` keeps the player and the banner as they
// are.
function startCatchup(chIdx, prog, startAt, follow = false, quiet = false) {
  const ch = channels[chIdx];
  if (!ch || !channelHasCatchup(ch)) return;
  _clearSteps();  // a step of the live stream must not move the archive
  if (vodPlay.active) stopVodPlayback(false);
  stopStallWatchdog();
  if (_errRetryTimer) {
    clearTimeout(_errRetryTimer);
    _errRetryTimer = null;
  }
  // A catch-up of the playing channel (also the channel that you selected,
  // when its better version plays) is not a channel change. The end of the
  // catch-up goes back to the version that played.
  // During a catch-up, the live version is in catchup.liveIdx.
  const prevLive = catchup && channels[catchup.liveIdx] ? catchup.liveIdx :
                                                          currentChannelIndex;
  const sameCh = isPlayingIdx(chIdx) || chIdx === prevLive;
  const liveIdx = sameCh ? prevLive : chIdx;
  if (currentChannelIndex >= 0 && !sameCh) {
    lastChannelIndex = _altOrigin >= 0 && channels[_altOrigin] ?
        _altOrigin :
        currentChannelIndex;
    _altOrigin = chIdx;
    _altTried = new Set([chIdx]);
    _bestFrom = -1;
  }
  currentChannelIndex = chIdx;
  _reloadAttempts = 0;
  // The archive starts at a full minute. After a rewind, the position must be
  // exact each time that the archive continues.
  const native = catchupNative(ch);
  const lead = follow ? prog.start % 60000 / 1000 : 0;
  catchup = {
    chIdx,
    // The live version to go back to: the version that played (with the
    // channel that you selected), or -1 (the best version of chIdx)
    liveIdx: sameCh ? (catchup ? catchup.liveIdx : liveIdx) : -1,
    bestFrom: sameCh ? (catchup ? catchup.bestFrom : _bestFrom) : -1,
    bestIdx: sameCh ? (catchup ? catchup.bestIdx : _bestIdx) : -1,
    prog,
    follow,
    opened: Date.now(),  // the native pipeline: the time of its last load
    played: false,       // true when a reload found that the video played
    tries: 0,            // the times that the archive gave no new media
    triesBefore: 0,      // the same, before this connection
    growTimer: 0,
    growing: false,  // true while the app waits for new media of the archive
    edge: false,     // true until media came that was maybe too new
    paused: false,   // true when you pause during that wait
    from: startAt > 0 ? startAt : 0,
    url: catchupUrl(ch, prog, prog.start, native ? 'ts' : catchupExt()),
    native,  // true when the native pipeline plays it
    shift: prog.start - epgUnshiftTime(prog.start),
    dur: (prog.stop - prog.start) / 1000,
    seekTo: (startAt > 0 ? startAt : 0) + lead,
    moveTo: -1,  // the position of a seek that waits for its media, or -1
    timer: 0,
    base: null,   // the position where the .ts of the native pipeline starts
    stepFrom: 0,  // the position before a seek that waits
    next: 0,      // the full minute where the native pipeline opens it again
    grew: false,  // true when the app waited for new media before that seek
    failAt: 0,    // the position where the source stopped
    lead,         // the media before the program that seekTo includes (s)
    waits: false  // true while the seek can still change
  };
  hideLiveNotice();
  videoPlayer.pause();
  umsNoteCurrentId();
  if (loadLiveSource(catchup.url)) {
    umsRelease(liveUms);
    liveUms = null;
  } else
    liveUmsRefresh();
  videoPlayer.play().catch(() => {});
  startStallWatchdog();
  // The banner does not keep the codec line of the live channel (with its
  // rewind reach): the catch-up writes its own line when it plays
  const techEl = document.getElementById('vodOsdTech');
  if (techEl) techEl.textContent = '';
  channelInfoTag.innerText = `⏪ ${ch.name} · ${prog.title}`;
  channelInfoTag.style.visibility = '';
  statusArea.innerText = `⏪ ${prog.title}`;
  if (epgMode) {
    markPlayingRows();
    updateEPGInfoPanel(ch);
  }
  if (quiet) return;
  if (!livePlayer.active)
    enterLivePlayer();
  else
    showVodOsd();
}
// After a rewind, the archive continues when its stream ends, and only "Back to
// live" goes to the live stream. The stream of a program that is on has an end:
// the time when the archive started. An archive is some time behind live. When
// the picture gets to its newest media, the last picture stays until the
// archive has more media. If no media comes after some tries, the live stream
// starts.
const CATCHUP_TAIL_MS = 60 * 1000;
const CATCHUP_MIN_SECS = 10;
const CATCHUP_MISSING_SECS = 3;
const CATCHUP_MINUTE_MS = 5 * 1000;
// The time for the archive to grow. The next part has the same length.
const CATCHUP_GROW_MS = 60 * 1000;
// An archive that was opened soon after the program gets its last media later
const CATCHUP_LATE_MS = 6 * 60 * 1000;
const CATCHUP_RECENT_MS = 20 * 60 * 1000;
// An archive can grow in steps of 5 minutes
const CATCHUP_TRIES = 7;
const CATCHUP_LATE_TRIES = 4;  // for the last minute of a program
const CATCHUP_TAIL_TRIES = 2;  // for less than half of a minute
/** Does the work for the end of a catch-up. */
function catchupEnded() {
  const c = catchup;
  // A step on the native pipeline opens its own position soon
  if (c.base !== null && c.waits) return;
  // The archive has full minutes: the position can be after the program
  const pos = catchupPos() - (catchupIsPart() ? 0 : catchupLead(c));
  if (!catchupContinues(c, pos)) catchupBackToLive();
}
// The archive is about 1 minute behind live (measured on the C4, 2027-01-02)
const CATCHUP_BEHIND_MS = 2 * 60 * 1000;
/**
 * Tells if the position is at the end of the program: the URL of the archive
 * has no media after it.
 * @param {!Object} c The catch-up.
 * @return {boolean}
 */
function catchupAtProgEnd(c) {
  return catchupPos() >= c.dur - CATCHUP_MIN_SECS;
}
/**
 * Tells if the native pipeline is near the end of the media that the archive
 * had when it opened. The video then stops with no `ended` event.
 * After a wait with no new media, the time does not count.
 * @return {boolean}
 */
function catchupNearEnd() {
  const c = catchup;
  return !!c && c.base !== null && !c.waits && !vodPlay.active &&
      vodMode === 'live' && !catchupNoMeta() &&
      (c.tries > 0 || catchupAtProgEnd(c) ||
       c.prog.start + catchupPos() * 1000 > c.opened - CATCHUP_BEHIND_MS);
}
// A shorter time between 2 connections would stop the picture too frequently
const CATCHUP_NEXT_MS = 3 * 60 * 1000;
/**
 * Sets the last full minute that the archive has when the native pipeline opens
 * it. There, a new connection continues with no stop and no repeated picture.
 * @param {!Object} c The catch-up.
 */
function catchupSetNext(c) {
  const p = c.prog;
  let ms = c.opened - ARCHIVE_NATIVE_BEHIND_MS;
  // The URL of a program that is on ends at the time of the rewind
  if (p.cut) ms = Math.min(ms, p.stop);
  const min = Math.floor(ms / 60000) * 60000;
  c.next = min - p.start - c.base * 1000 >= CATCHUP_NEXT_MS &&
          (p.cut || min < p.stop - CATCHUP_TAIL_MS) ?
      min :
      0;
}
/** Opens the archive again at that minute. */
function catchupAtNext() {
  const c = catchup;
  if (!c || !c.next || c.base === null || c.waits || vodPlay.active ||
      vodMode !== 'live' || catchupNoMeta())
    return;
  const pos = (c.next - c.prog.start) / 1000;
  if (catchupPos() < pos) return;
  c.next = 0;
  if (catchupPos() > pos + CATCHUP_MISSING_SECS) return;
  // A provider with 1 connection can count the old one for some seconds
  _tsHandOverAt = Date.now();
  if (c.follow && catchupContinues(c, pos)) {
    catchupEdgePlays();  // the archive has this minute: no notice
    return;
  }
  c.seekTo = pos;
  stopStallWatchdog();
  catchupLoad(c);
  startStallWatchdog();
}
videoPlayer.addEventListener('timeupdate', catchupAtNext);
/**
 * Does the work for a video that stopped near the end of its media.
 * @return {boolean} False when the watchdog must load the source again.
 */
function catchupStopped() {
  const c = catchup;
  if (!catchupNearEnd()) return false;
  // A program from the guide that played for some time: the archive has more
  if (!c.follow && !catchupAtProgEnd(c) &&
      Date.now() - c.prog.start - catchupPos() * 1000 > CATCHUP_BEHIND_MS)
    return false;
  diagLog('Catch-up: the video stopped at the end of the recording');
  catchupEnded();
  return true;
}
/**
 * Continues the archive after a rewind, immediately or after a wait.
 * @param {!Object} c The catch-up.
 * @param {number} pos The position in its program where the media ended (s).
 * @return {boolean} False when the live stream must start.
 */
function catchupContinues(c, pos) {
  const p = c.prog, ch = channels[c.chIdx], now = Date.now();
  if (!c.follow || !ch || !_xt) return false;
  let at = p.start + pos * 1000;
  c.tries = pos - c.from >= CATCHUP_MISSING_SECS ? 0 : c.triesBefore + 1;
  let wait = !!p.cut || pos - c.from < CATCHUP_MIN_SECS;
  if (!p.cut && at > p.stop - CATCHUP_TAIL_MS) {
    const missing = p.stop - at;
    wait = c.opened - p.stop < CATCHUP_LATE_MS &&
        missing > CATCHUP_MISSING_SECS * 1000 &&
        c.tries < (missing < CATCHUP_TAIL_MS / 2 ? CATCHUP_TAIL_TRIES :
                                                   CATCHUP_LATE_TRIES);
    if (!wait) {
      at = Math.max(at, p.stop);  // the last seconds are not in the archive
      c.tries = 0;
    }
  }
  if (c.tries >= CATCHUP_TRIES || (c.tries && now - at > CATCHUP_RECENT_MS) ||
      !archiveProgAt(ch, at, now))
    return false;
  const ms = wait ? CATCHUP_GROW_MS - (now - c.opened) : 0;
  const go = () => {
    if (catchup !== c || vodPlay.active || vodMode !== 'live') return;
    if (document.hidden || c.paused || _isHolding()) {
      c.growTimer = setTimeout(go, 1000);
      return;
    }
    // The native pipeline starts at a full minute. An archive with a file for
    // each minute ends near a full minute.
    if (c.base !== null) {
      const min = Math.round(at / 60000) * 60000;
      if (Math.abs(min - at) < CATCHUP_MINUTE_MS && min < Date.now()) at = min;
    }
    let next = archiveProgAt(ch, at, Date.now());
    // The last moments of a program would play some seconds again
    if (next && !next.cut && next.stop - at < CATCHUP_MISSING_SECS * 1000) {
      at = next.stop;
      next = archiveProgAt(ch, at, Date.now());
    }
    if (!next) {
      catchupBackToLive();
      return;
    }
    diagLog('Catch-up: the archive continues');
    startCatchup(c.chIdx, next, (at - next.start) / 1000, true, true);
    catchup.tries = catchup.triesBefore = c.tries;
    catchup.edge = wait;
    if (wait) catchupWaitNotice();
  };
  clearTimeout(c.growTimer);
  if (ms <= 0) {
    go();
    return true;
  }
  diagLog(`Catch-up: waits ${Math.round(ms / 1000)} s for the archive`);
  stopStallWatchdog();
  c.growing = true;
  if (c.base === null) {
    c.growTimer = setTimeout(go, ms);
  } else {
    // The video of the native pipeline did not end (catchupStopped): it can
    // continue before the wait ends
    const from = videoPlayer.currentTime;
    const tick = () => {
      if (catchup !== c) return;
      if (!videoPlayer.ended && videoPlayer.currentTime > from + 0.5)
        catchupEdgePlays();
      else if (Date.now() - now < ms)
        c.growTimer = setTimeout(tick, 1000);
      else
        go();
    };
    c.growTimer = setTimeout(tick, 1000);
  }
  catchupWaitNotice();
  return true;
}
const CATCHUP_WAIT_TEXT = '⏳ Waiting for the recording …';
/** Tells that the app waits for new media of the archive. */
function catchupWaitNotice() {
  statusArea.innerText = CATCHUP_WAIT_TEXT;
  showLiveNotice(
      'Waiting for the recording',
      'The recording is a little behind live TV. It continues when more of it is available.');
}
/**
 * Tells if the notice stays during the load of a source: the archive maybe has
 * no new media yet.
 * @return {boolean}
 */
function catchupAtEdge() {
  return !!catchup && catchup.edge && !vodPlay.active && vodMode === 'live';
}
/** Removes the notice when the new media of the archive plays. */
function catchupEdgePlays() {
  // The source of a wait can still give its picture after a long load
  if (catchup && catchup.growing) catchupStopGrowing(catchup);
  if (!catchupAtEdge()) return;
  catchup.edge = false;
  hideLiveNotice();
  statusArea.innerText = `⏪ ${catchup.prog.title}`;
}
/**
 * Stops the wait for new media of the archive.
 * @param {!Object} c The catch-up.
 */
function catchupStopGrowing(c) {
  if (!c.growing) return;
  c.growing = c.paused = false;
  clearTimeout(c.growTimer);
  hideLiveNotice();
  statusArea.innerText = `⏪ ${c.prog.title}`;
  startStallWatchdog();
}
/**
 * Pauses or continues while the app waits for new media of the archive. At the
 * end of the media, play() would start again at its start.
 * @param {boolean} pause
 */
function catchupPauseGrowing(pause) {
  catchup.paused = pause;
  // The video of the native pipeline did not end: it can still continue
  if (catchup.base !== null && !videoPlayer.ended) {
    if (pause)
      videoPlayer.pause();
    else
      videoPlayer.play().catch(() => {});
  }
  // The pause mark has the same position as the notice
  document.getElementById('vodPaused').classList.toggle('hidden', !pause);
  if (pause)
    hideLiveNotice();
  else
    catchupWaitNotice();
  showPlayerControls();
}
/**
 * Tells if the start position of a catch-up is so new that the archive maybe
 * does not have it.
 * @param {!Object} c The catch-up.
 * @return {boolean}
 */
function catchupIsRecent(c) {
  return Date.now() - c.prog.start - (c.seekTo - c.lead) * 1000 <=
      CATCHUP_LATE_MS;
}
/**
 * Tells if a rewind has no picture, and its position can be too new for the
 * archive. Then the app gives the notice in place of an error.
 * @return {boolean}
 */
function catchupTooNew() {
  const c = catchup;
  if (!c || !c.follow || c.played || catchupPlayed() || vodPlay.active ||
      vodMode !== 'live' || !catchupIsRecent(c))
    return false;
  c.edge = true;
  catchupWaitNotice();
  return true;
}
/**
 * Waits for the archive, or goes to live, when a rewind got no media after all
 * tries: the position can be too new for the archive. A rewind that played
 * keeps its position, because the network can have a failure.
 * @return {boolean} False when the app must show the error.
 */
function catchupGivesUp() {
  const c = catchup;
  if (!c || c.played) return false;
  // A program from the guide goes to live at its end. Its file for a minute
  // that the archive does not have gives an error in place of the end.
  if (!c.follow && (c.base === null || !catchupIsRecent(c))) return false;
  if (!catchupContinues(c, c.seekTo - c.lead)) catchupBackToLive();
  return true;
}
// Loads the version that plays again (the return from Movies or Series). The
// channel that you selected stays.
function reloadLiveChannel() {
  if (catchup) {
    catchupBackToLive();  // the live version of the catch-up
    return;
  }
  if (channels[currentChannelIndex])
    selectKeepingSelection(currentChannelIndex);
}
// Plays this version, and keeps the selection (_bestFrom, _altOrigin) that the
// caller set
function selectKeepingSelection(idx) {
  _keepSelection = true;
  _selectingExact = true;
  try {
    selectChannel(idx);
  } finally {
    _keepSelection = false;
    _selectingExact = false;
  }
}
function catchupBackToLive() {
  if (!catchup) return;
  const c = catchup;
  catchup = null;
  if (channels[c.liveIdx]) {
    // The version that played before the catch-up, with the channel that you
    // selected
    const idx = c.liveIdx;
    const from = c.bestFrom >= 0 && channels[c.bestFrom] && c.bestFrom !== idx ?
        c.bestFrom :
        -1;
    _bestFrom = from;
    _bestIdx = from >= 0 && c.bestIdx === idx ? idx : -1;
    _altOrigin = from >= 0 ? from : idx;
    selectKeepingSelection(idx);
    return;
  }
  // A catch-up of a different channel: its best version
  if (!channels[c.chIdx]) return;
  _returningLive = true;
  try {
    selectChannel(c.chIdx);
  } finally {
    _returningLive = false;
  }
}

// ── Rewind into the archive ─────────────────────────────────────
// On an archive channel, a rewind in the live player can go before the start
// of the hls.js buffer. Then the rewind continues in the provider archive, at
// the same time of day. If the live stream has no buffer (the `<video>`
// element without hls.js), Left starts the archive
// `ARCHIVE_NATIVE_BEHIND_MS` before the live point. In the archive, the rewind
// stops at the start of the program.
const ARCHIVE_NATIVE_BEHIND_MS = 70 * 1000;
/**
 * Gives the clock time of a position in the live stream.
 * @param {number} t The media time (s).
 * @param {!Object=} r The result of liveBufferRange, if the caller has it.
 * @return {number} In `Date.now()` units.
 */
function liveWallTimeAt(t, r = null) {
  if (!liveEngineActive()) return Date.now();
  if (!r) r = liveBufferRange();
  const lag = _tsStream ? _tsStream.lag(t) : 0;
  return Date.now() - (Math.max(0, r.live - t) + lag) * 1000;
}
// The program to play for a time on a channel. This is the EPG program that
// contains the time, cut at `Date.now()` if it continues. If the EPG
// has no program for the time, the result starts at the time (rounded down
// to 60 s) and stops at `Date.now()`. The result is `null` if the EPG
// shows that the archive does not have the program.
//
// The provider gives `has_archive` 0 to the program that is on at this time.
// But the archive has the first part of that program. Thus, the value is
// correct only for a program that stopped.
function archiveProgAt(ch, ms, now) {
  const progs = epgProgsOf(ch.tvgId, ch) || [];
  const p = progs.find(x => !x.fromName && x.start <= ms && ms < x.stop);
  if (p) {
    if (p.hasArchive === false && p.stop <= now) return null;
    const r = {start: p.start, stop: Math.min(p.stop, now), title: p.title};
    if (p.stop > now) r.cut = true;                // the program continues
    if (p.tsOff !== undefined) r.tsOff = p.tsOff;  // the clock of the listing
    return r;
  }
  // No program at this time: to the next program, or until now
  const next = progs.find(x => !x.fromName && x.start > ms && x.start < now);
  return {
    start: Math.floor(ms / 60000) * 60000,
    stop: next ? next.start : now,
    title: 'Archive',
    cut: !next
  };
}
// Start the archive of the channel that plays, at `targetMs`. The result is
// `false` if the channel has no archive for that time. Then the function does
// no action.
// The channel whose archive a rewind uses: the version that plays, else the
// channel that you selected (`_bestFrom`), or -1
function archiveChannelIdx() {
  for (const i of [currentChannelIndex, _bestFrom])
    if (i >= 0 && channels[i] && channelHasCatchup(channels[i])) return i;
  return -1;
}
function rewindIntoArchive(targetMs) {
  const idx = archiveChannelIdx();
  const ch = idx >= 0 ? channels[idx] : null;
  if (!ch || catchup || vodPlay.active || !channelHasCatchup(ch)) return false;
  const now = Date.now();
  if (targetMs >= now || targetMs < now - ch.archive * 86400000) return false;
  // The native pipeline cannot play the newest media of the archive
  if (catchupNative(ch))
    targetMs = Math.min(targetMs, now - ARCHIVE_NATIVE_BEHIND_MS);
  const prog = archiveProgAt(ch, targetMs, now);
  if (!prog) return false;
  startCatchup(idx, prog, (targetMs - prog.start) / 1000, true);
  return true;
}
// Left in the live player. The result is `true` if a step of `stepSec` goes
// before the start of the buffer, and the archive starts.
function liveLeftIntoArchive(stepSec) {
  if (catchup || vodPlay.active || !livePlayer.active) return false;
  // During the load of hls.js, no engine is active, but the channel does not
  // use the native pipeline
  if (liveEngine.engineWait) return false;
  if (!liveEngineActive())
    return rewindIntoArchive(Date.now() - ARCHIVE_NATIVE_BEHIND_MS);
  const t = videoPlayer.currentTime || 0;
  if (t - stepSec >= liveBufferRange().start) return false;
  return rewindIntoArchive(liveWallTimeAt(t) - stepSec * 1000);
}

function enterEPGMode() {
  if (currentPlaylistType !== 'xtream') return;
  epgMode = true;
  const sv = document.getElementById('standardView');
  const ev = document.getElementById('epgView');
  if (!sv || !ev) return;
  sv.style.display = 'none';
  ev.style.display = 'flex';
  // Sync EPG search input with current query
  const epgSI = document.getElementById('epgSearchInput');
  if (epgSI) epgSI.value = currentSearchQuery;
  // Move <video> and stream-info overlay into the EPG video container
  const wrap = document.getElementById('epgVideoWrap');
  if (wrap) {
    if (videoPlayer.parentNode !== wrap) wrap.appendChild(videoPlayer);
  }
  placeLiveNotice();
  // Start focus cursor at the currently playing channel
  if (currentChannelIndex >= 0) {
    const idx = playingListIndex(currentFilteredChannels);
    epgFocusedRowIdx = idx >= 0 ? idx : 0;
  } else {
    epgFocusedRowIdx = 0;
  }
  _epgListKey = epgListKey();  // keep this focus in refreshEPGRows
  const floatingBtn = document.getElementById('epgFloatingGroupsBtn');
  if (floatingBtn)
    floatingBtn.style.display = !groupsColumnVisible ? '' : 'none';
  renderEPGGuide();
  if (currentChannelIndex >= 0 && channels[currentChannelIndex]) {
    updateEPGInfoPanel(channels[currentChannelIndex]);
  }
}

// Restore the standard layout after the EPG guide was shown: swap the view
// containers back and return the <video> + stream-info overlay to videoArea.
function exitEPGMode() {
  epgMode = false;
  const sv = document.getElementById('standardView');
  const ev = document.getElementById('epgView');
  if (sv) sv.style.display = 'flex';
  if (ev) ev.style.display = 'none';
  if (videoPlayer.parentNode !== videoArea)
    videoArea.insertBefore(videoPlayer, videoArea.firstChild);
  placeLiveNotice();
}

function refreshCurrentView() {
  if (vodMode !== 'live') {
    if (vodNav.screen === 'home')
      renderVodHome();
    else if (vodNav.screen === 'grid')
      renderVodGrid();
    else if (vodNav.screen === 'details')
      renderVodDetails();
    return;
  }
  if (currentPlaylistType === 'xtream')
    renderEPGGuide();
  else
    renderChannelList();
}

// Logos that failed to load this session: never re-requested (the provider's
// CDN answers slowly for them)
const _epgLogoFailed = new Set();
function epgLogoFailed(img) {
  img.style.display = 'none';
  img.classList.add('failed');
  if (img.dataset.src) _epgLogoFailed.add(img.dataset.src);
  if (img.parentNode) img.parentNode.classList.remove('has-logo');
}
// Logos are not requested while the guide is being scrolled: rows carry
// data-src and the src is set once scrolling has settled (epgOnScrollSettled).
// Otherwise every key repeat fetched and decoded an image the user never saw,
// which is paint and network work the TV cannot afford.
function epgLoadVisibleLogos() {
  for (const [, el] of epgRenderedRows) {
    const img = el.querySelector('.epg-ch-logo[data-src]:not([src])');
    if (img) img.src = img.dataset.src;
  }
}
// Descriptions are a single clipped line; the widest block shows ~1.5 lines of
// text at most, so the rest of a long description is only layout work for the
// TV.
const EPG_DESC_MAX = 160;
// Programme blocks (or the placeholder) for one channel over the current window
function epgProgsHtml(ch) {
  const now = Date.now();
  const progs = epgProgsOf(ch.tvgId, ch) || [];
  const parts =
      [`<div class="epg-progs-clip"><div class="epg-progs" style="width:${
          _epgTotalGuideW}px;transform:translateX(${- _epgX}px)">`];
  let hadBlock = false;
  for (const p of progs) {
    if (p.stop <= _epgWinStart || p.start >= _epgWinEnd) continue;
    const sx = Math.max(0, (p.start - _epgWinStart) / 60000 * EPG_PX_PER_MIN)
                   .toFixed(1);
    const ex = Math.min(
        _epgTotalGuideW, (p.stop - _epgWinStart) / 60000 * EPG_PX_PER_MIN);
    const w = (ex - parseFloat(sx) - 2).toFixed(1);
    if (parseFloat(w) < 4) continue;
    const isNow = p.start <= now && p.stop > now;
    const isPast = p.stop <= now;
    const wNum = parseFloat(w);
    const descHtml = p.desc && wNum > 120 * TEXT_SCALE ?
        `<span class="epg-prog-desc">${
            escapeHtml(
                p.desc.length > EPG_DESC_MAX ? p.desc.slice(0, EPG_DESC_MAX) :
                                               p.desc)}</span>` :
        '';
    const cls = (isNow ? ' now-playing' : '') +
        (isPast ? (progIsCatchup(ch, p, now) ? ' past catchup' : ' past') :
                  '') +
        (ssProgMatches(p, now) ? ' ss-match' : '');
    parts.push(
        `<div class="epg-prog-block${cls}" data-start="${p.start}" data-stop="${
            p.stop}" style="left:${sx}px;width:${w}px">` +
        `<span class="epg-prog-title">${escapeHtml(p.title)}</span>${
            descHtml}</div>`);
    hadBlock = true;
  }
  if (!hadBlock) {
    // An event outside the window (next week's race) names its date instead of
    // "No data"
    const ev = progs.length === 1 && progs[0].fromName ? progs[0] : null;
    const label = ev ?
        escapeHtml(
            `${ev.title} · ${new Date(ev.start).toLocaleDateString(undefined, {
              weekday: 'short',
              day: 'numeric',
              month: 'short'
            })} ${formatClock(ev.start)}`) :
        escapeHtml(epgPlaceholderText(ch.tvgId, ch));
    const cls = label === 'Loading ...' ? 'epg-prog-placeholder loading' :
                                          'epg-prog-placeholder';
    parts.push(
        `<div class="${cls}" style="left:2px;width:${
            (_epgTotalGuideW - 4).toFixed(1)}px">` +
        `<span class="epg-prog-title">${label}</span></div>`);
  }
  parts.push('</div></div>');
  return parts.join('');
}

function buildEPGRow(i) {
  const ch = currentFilteredChannels[i];
  const origIdx = getChannelIndex(ch);
  const isActive = isPlayingIdx(origIdx);

  const row = document.createElement('div');
  row.className = 'epg-row' + (isActive ? ' active' : '') +
      (i === epgFocusedRowIdx ? ' epg-focused' : '');
  row.style.cssText = `position:absolute;top:${i * EPG_ROW_H}px;left:0;right:0`;

  const logoSrc = ch.tvgLogo && !_epgLogoFailed.has(ch.tvgLogo) ?
      escapeHtml(ch.tvgLogo) :
      '';
  const favId = favIdOf(ch, origIdx);
  const isFav = favoriteIds.has(favId);
  const labelHtml = `<div class="epg-ch-label"><div class="epg-ch-logo-wrap${
      logoSrc ? ' has-logo' : ''}"><span class="epg-ch-no-logo">📺</span>${
      logoSrc ? `<img class="epg-ch-logo" data-src="${
                    logoSrc}" decoding="async" onerror="epgLogoFailed(this)">` :
                ''}</div><span class="epg-ch-name">${
      // The full name: text-overflow cuts it at the width of the column
      escapeHtml(ch.name)}</span><button class="epg-fav-btn${
      isFav ? ' fav-active' : ''}" data-fav-id="${escapeHtml(favId)}">${
      isFav ? '★' : '☆'}</button></div>`;

  row.innerHTML = labelHtml + epgProgsHtml(ch);
  row.querySelector('.epg-fav-btn').addEventListener('click', e => {
    e.stopPropagation();
    toggleEPGFav(favId);
  });
  row.addEventListener('click', () => {
    // The same rule as OK: the playing row opens the player
    if (playsNow(origIdx)) {
      toggleLivePlayer();
      return;
    }
    for (const [, el] of epgRenderedRows) el.classList.remove('active');
    row.classList.add('active');
    selectChannel(origIdx);
    // Show the channel that plays (with "Best version automatically", a
    // different version), the same channel as the minute tick
    const cur = channels[currentChannelIndex];
    updateEPGInfoPanel(cur || ch);
  });
  return row;
}

// Viewport size of the guide scroller, read once per layout change instead of
// on every key (each read forces a synchronous layout, which is what made key
// repeats stutter on the TV).
let _epgViewH = 0, _epgViewW = 0;
let _epgRenderQueued = false;
let _epgLastStartIdx = -1;
function epgMeasureViewport() {
  const so = document.getElementById('epgScrollOuter');
  if (!so) return;
  _epgViewH = so.clientHeight;
  _epgViewW = so.clientWidth;
}
// One render per animation frame, however many scroll events or key repeats
// arrived in between
function queueEPGRender() {
  if (_epgRenderQueued) return;
  _epgRenderQueued = true;
  requestAnimationFrame(() => {
    _epgRenderQueued = false;
    renderEPGVisibleRows();
  });
}

function renderEPGVisibleRows() {
  const body = document.getElementById('epgBody');
  const scrollOuter = document.getElementById('epgScrollOuter');
  if (!body || !scrollOuter || !currentFilteredChannels.length ||
      !_epgTotalGuideW)
    return;
  const BUFFER = 3;
  // Row i occupies content offset [strip + i*rowH, strip + (i+1)*rowH)
  const scrollTop = scrollOuter.scrollTop;
  if (!_epgViewH) epgMeasureViewport();
  const viewH = _epgViewH;
  const startIdx = Math.max(0, Math.floor(scrollTop / EPG_ROW_H) - BUFFER);
  const endIdx = Math.min(
      currentFilteredChannels.length - 1,
      Math.ceil((scrollTop + viewH - EPG_TIME_STRIP_H) / EPG_ROW_H) + BUFFER);
  let changed = false;
  for (const [idx, el] of epgRenderedRows) {
    if (idx < startIdx || idx > endIdx) {
      el.remove();
      epgRenderedRows.delete(idx);
      changed = true;
    }
  }
  if (epgRenderedRows.size < endIdx - startIdx + 1) {
    const frag = document.createDocumentFragment();
    for (let i = startIdx; i <= endIdx; i++) {
      if (epgRenderedRows.has(i)) continue;
      const row = buildEPGRow(i);
      frag.appendChild(row);
      epgRenderedRows.set(i, row);
      changed = true;
    }
    body.appendChild(frag);
  }
  if (changed || startIdx !== _epgLastStartIdx) {
    _epgScrollDir = startIdx >= _epgLastStartIdx ? 1 : -1;
    _epgLastStartIdx = startIdx;
    scheduleEpgFetchForVisible();
  }
  if (changed) updateEPGBlockFocus();
}
let _epgScrollDir = 1;

// Horizontal position of the guide in px (0 = window start). epgApplyPan
// writes it as a transform on the time strip and on the `.epg-progs` of each
// rendered row, and epgProgsHtml writes it on a new row.
let _epgX = 0;
// False until the guide puts the pan on the current time (the first render
// after a new window width or a new playlist). A pan of 0 is a correct
// position.
let _epgPanSet = false;
// The group and the search of the rendered rows. A different value starts the
// list at row 0 (see refreshEPGRows).
let _epgListKey = null;
function epgListKey() {
  return JSON.stringify([currentGroup, currentSearchQuery]);
}
function epgMaxPan() {
  if (!_epgViewW) epgMeasureViewport();
  return Math.max(
      0,
      EPG_WIN_HOURS * 60 * EPG_PX_PER_MIN - Math.max(1, _epgViewW - EPG_CH_W));
}
/**
 * @return {number} The pan that puts the current time at 1/3 of the visible
 *     program area.
 */
function epgNowPan() {
  if (!_epgViewW) epgMeasureViewport();
  const nowOffsetPx =
      (_epgWinStart ? (Date.now() - _epgWinStart) : 0) / 60000 * EPG_PX_PER_MIN;
  const visibleW = Math.max(1, _epgViewW - EPG_CH_W);
  return Math.max(
      0, Math.min(epgMaxPan(), Math.floor(nowOffsetPx - visibleW / 3)));
}

/**
 * Moves the guide timeline and the program cursor to the current time. The
 * focused row does not change. The app calls it when it comes back from a
 * different app.
 */
function epgReturnToNow() {
  if (currentPlaylistType !== 'xtream' || !epgMode || vodMode !== 'live')
    return;
  // The timers stop while the app is hidden. The tick makes the hour window
  // and the time classes of the rows correct first.
  epgMinuteTick();
  epgFocusT = 0;
  if (!_epgPanSet || !_epgWinStart) return;  // the first render pans to now
  _epgX = epgNowPan();
  epgApplyPan();
  updateEPGBlockFocus();
}

function epgApplyPan() {
  const so = document.getElementById('epgScrollOuter');
  if (!so) return;
  // A transform on each element, not an inherited CSS variable on the
  // scroller: a change of the variable calculated the style of the full
  // scroller again (506 elements and 9.1 ms for each Left key, against 45
  // elements and 1.6 ms, with a CPU 4 times slower, 2026-11-26).
  const t = `translateX(${- _epgX}px)`;
  const marks = document.getElementById('epgTimeMarks');
  if (marks) marks.style.transform = t;
  for (const el of so.querySelectorAll('.epg-progs')) el.style.transform = t;
  updateEPGNowMarker();
  updateEPGNavVisibility();
}

function updateEPGNowMarker() {
  const body = document.getElementById('epgBody');
  const timeMarks = document.getElementById('epgTimeMarks');
  if (!body || !timeMarks || !_epgWinStart) return;
  const fullMarker = body.querySelector('.epg-now-fullmarker');
  if (!fullMarker) return;
  const nowOffsetPx = (Date.now() - _epgWinStart) / 60000 * EPG_PX_PER_MIN;
  const x = EPG_CH_W + nowOffsetPx - _epgX;
  fullMarker.style.display = x < EPG_CH_W ? 'none' : '';
  fullMarker.style.left = `${x.toFixed(1)}px`;
  const stripLine =
      timeMarks.querySelector('.epg-now-line');  // the labelled NOW line in the
                                                 // time strip (pans with it)
  if (stripLine) stripLine.style.left = `${nowOffsetPx.toFixed(1)}px`;
}

function rebuildEPGSkeleton(winStart, winEnd) {
  const timeMarks = document.getElementById('epgTimeMarks');
  if (!timeMarks) return;
  const totalGuideW = EPG_WIN_HOURS * 60 * EPG_PX_PER_MIN;
  _epgWinStart = winStart;
  _epgWinEnd = winEnd;
  _epgTotalGuideW = totalGuideW;
  _epgSkeletonWinStart = winStart;

  timeMarks.style.width = totalGuideW + 'px';
  const QUARTER_HOUR_MS = 15 * 60000;
  const firstMark = Math.ceil(winStart / QUARTER_HOUR_MS) * QUARTER_HOUR_MS;
  let tmHtml = '';
  for (let t = firstMark; t <= winEnd; t += QUARTER_HOUR_MS) {
    const x = ((t - winStart) / 60000 * EPG_PX_PER_MIN).toFixed(1);
    const minOfHour = new Date(t).getMinutes();
    if (minOfHour === 0) {
      tmHtml += `<span class="epg-time-marker" style="left:${x}px">${
          formatClock(t)}</span>`;
    } else if (minOfHour === 30) {
      tmHtml += `<span class="epg-time-tick epg-time-tick-half" style="left:${
          x}px"></span>`;
    } else {
      tmHtml += `<span class="epg-time-tick" style="left:${x}px"></span>`;
    }
  }
  // Day labels at each midnight when the window spans more than one day
  // (catch-up history)
  if (winEnd - winStart > 26 * 3600000) {
    // Each local midnight from the date. A day with a daylight saving change
    // has 23 h or 25 h.
    const d0 = new Date(winStart);
    for (let k = 0;; k++) {
      const t =
          new Date(d0.getFullYear(), d0.getMonth(), d0.getDate() + k).getTime();
      if (t > winEnd) break;
      if (t < winStart) continue;
      const x = ((t - winStart) / 60000 * EPG_PX_PER_MIN).toFixed(1);
      const d = new Date(t);
      tmHtml += `<span class="epg-day-label" style="left:${x}px">${
          d.toLocaleDateString(
              undefined,
              {weekday: 'short', day: 'numeric', month: 'short'})}</span>`;
    }
  }
  const nowOffsetPx =
      ((Date.now() - winStart) / 60000 * EPG_PX_PER_MIN).toFixed(1);
  tmHtml += `<div class="epg-now-line" style="left:${
      nowOffsetPx}px"><span class="epg-now-label">NOW</span></div>`;
  timeMarks.innerHTML = tmHtml;
}

/**
 * Builds the guide rows again for currentFilteredChannels.
 * @param {?Object=} focusCh The channel that had the cursor before the list
 *     was made again. In a refresh of the same list, the cursor stays on this
 *     channel when it is still in the list.
 */
function refreshEPGRows(focusCh) {
  const scrollOuter = document.getElementById('epgScrollOuter');
  const body = document.getElementById('epgBody');
  if (!body) return;

  const prevScrollTop = scrollOuter ? scrollOuter.scrollTop : 0;
  // A different group or search starts at the top. A refresh of the same list
  // keeps the row and the scroll position.
  const listKey = epgListKey();
  const newList = listKey !== _epgListKey;
  _epgListKey = listKey;
  if (newList) {
    epgFocusedRowIdx = 0;
  } else if (focusCh) {
    // The order of some groups changes with time or with the play history
    // (Recent, event groups, saved searches). Keep the cursor on the channel,
    // not on the row number. Set it before the rows are built, because
    // buildEPGRow reads it.
    const idx = currentFilteredChannels.indexOf(focusCh);
    if (idx >= 0) epgFocusedRowIdx = idx;
  }

  body.innerHTML = '';
  body.style.height = '';
  epgRenderedRows.clear();
  if (epgVirtualScrollListener && scrollOuter) {
    scrollOuter.removeEventListener('scroll', epgVirtualScrollListener);
    epgVirtualScrollListener = null;
  }

  if (!currentFilteredChannels.length) {
    body.innerHTML =
        `<div class="epg-empty-group">📭 No channels exist for this group …</div>`;
    updateEPGNavVisibility();
    return;
  }

  body.style.height = `${currentFilteredChannels.length * EPG_ROW_H}px`;
  epgMeasureViewport();
  // A new group or search starts at the top. Set it before the rows are
  // built, else the rows of the previous position are built and removed.
  if (scrollOuter && newList) scrollOuter.scrollTop = 0;
  _epgLastStartIdx = -1;
  renderEPGVisibleRows();
  epgVirtualScrollListener = queueEPGRender;
  if (scrollOuter)
    scrollOuter.addEventListener(
        'scroll', epgVirtualScrollListener, {passive: true});

  // Full-height "now" line — positioned after layout via rAF so offsetLeft is
  // accurate
  if (scrollOuter) {
    let fullMarker = body.querySelector('.epg-now-fullmarker');
    if (!fullMarker) {
      fullMarker = document.createElement('div');
      fullMarker.className = 'epg-now-fullmarker';
      body.appendChild(fullMarker);
    }
    requestAnimationFrame(updateEPGNowMarker);
  }

  // Restore the vertical position; keep the time pan, or centre it on "now" the
  // first time
  if (scrollOuter) {
    if (newList)
      scrollOuter.scrollTop = 0;
    else if (prevScrollTop > 0)
      scrollOuter.scrollTop = prevScrollTop;
    if (_epgPanSet) {
      epgApplyPan();
    } else {
      _epgPanSet = true;
      requestAnimationFrame(() => {
        epgMeasureViewport();
        _epgX = epgNowPan();
        epgApplyPan();
      });
    }
  }

  // Clamp focused row and apply highlight
  epgFocusedRowIdx = Math.min(
      epgFocusedRowIdx, Math.max(0, currentFilteredChannels.length - 1));
  updateEPGRowFocus();
}

function renderEPGGuide() {
  const guideWrap = document.getElementById('epgGuideWrap');
  if (!guideWrap) return;
  if (guideWrap.clientWidth <= 0) {
    requestAnimationFrame(renderEPGGuide);
    return;
  }

  // renderChannelList replaces currentFilteredChannels. Keep the channel that
  // has the cursor now.
  const focusCh = currentFilteredChannels[epgFocusedRowIdx] || null;
  renderChannelList();  // always updates currentFilteredChannels (exits early
                        // for Xtream after filtering)

  const now = Date.now();
  const HOUR_MS = 3600000;
  const pastH = epgPastHours();
  const winHours = pastH + EPG_AHEAD_HOURS;
  const winStart = Math.floor((now - pastH * HOUR_MS) / HOUR_MS) * HOUR_MS;
  const winEnd = winStart + winHours * HOUR_MS;

  if (winStart !== _epgSkeletonWinStart || winHours !== EPG_WIN_HOURS) {
    // A setting (text scale, clock) sets _epgSkeletonWinStart to 0
    const prevStart = _epgSkeletonWinStart || _epgWinStart;
    const sameWidth = EPG_WIN_HOURS === winHours;
    EPG_WIN_HOURS = winHours;
    rebuildEPGSkeleton(winStart, winEnd);
    if (!sameWidth || !prevStart) {
      // A different window width or a new playlist: pan to the current time
      _epgX = 0;
      _epgPanSet = false;
    } else if (winStart !== prevStart) {
      // The window moved (hour rollover, or a return after some time in VOD).
      // Move the pan by the same time, thus the same times stay in view.
      _epgX = Math.max(
          0,
          Math.min(
              epgMaxPan(),
              Math.round(
                  _epgX - (winStart - prevStart) / 60000 * EPG_PX_PER_MIN)));
    }
  }
  refreshEPGRows(focusCh);
}

// The name in the info panel shows in full on a maximum of 2 lines (the user,
// 2026-11-26). A longer name gets smaller letters, in steps of 5 %, to a
// minimum of EPG_INFO_NAME_MIN of the letter height of the CSS.
const EPG_INFO_NAME_MIN = 0.5;
let _epgInfoNameObserver = null;
/**
 * Makes the letters of the panel name smaller until the name fits on 2 lines.
 * The CSS clamps the name to 2 lines, thus `scrollHeight` is more than
 * `clientHeight` while a part of the name is hidden. The app calls this
 * function only when the channel or the width of the panel changes.
 */
function fitEpgInfoName() {
  const el = document.getElementById('epgInfoName');
  if (!el) return;
  if (!_epgInfoNameObserver && typeof ResizeObserver !== 'undefined') {
    // The width changes with the groups column and the text scale
    let w = 0;
    _epgInfoNameObserver = new ResizeObserver(entries => {
      const nw = Math.round(entries[0].contentRect.width);
      if (nw === w) return;
      w = nw;
      // The refit changes the height of the observed column. Do the refit in
      // the next frame, out of the callback, to prevent the error
      // "ResizeObserver loop completed with undelivered notifications".
      requestAnimationFrame(fitEpgInfoName);
    });
    _epgInfoNameObserver.observe(el.parentElement);
  }
  el.style.fontSize = '';
  if (!el.clientHeight) return;  // the panel is hidden
  const base = parseFloat(getComputedStyle(el).fontSize);
  for (let f = 0.95;
       f >= EPG_INFO_NAME_MIN - 0.001 && el.scrollHeight > el.clientHeight + 1;
       f -= 0.05)
    el.style.fontSize = (base * f).toFixed(1) + 'px';
}

function updateEPGInfoPanel(ch) {
  const logo = document.getElementById('epgInfoLogo');
  const name = document.getElementById('epgInfoName');
  const time = document.getElementById('epgInfoTime');
  const title = document.getElementById('epgInfoTitle');
  const desc = document.getElementById('epgInfoDesc');
  const favBtn = document.getElementById('epgInfoFavBtn');
  if (!name) return;

  if (ch.tvgLogo) {
    logo.src = ch.tvgLogo;
    logo.style.display = '';
  } else
    logo.style.display = 'none';

  name.textContent = ch.name;
  fitEpgInfoName();
  const groupEl = document.getElementById('epgInfoGroup');
  if (groupEl) groupEl.textContent = ch.group || '';

  if (favBtn) {
    const favId = favIdOf(ch, getChannelIndex(ch));
    favBtn.dataset.favId = favId;
    const isFav = favoriteIds.has(favId);
    favBtn.textContent = isFav ? '★' : '☆';
    favBtn.classList.toggle('fav-active', isFav);
  }

  const nowPlayingLabel = document.getElementById('epgInfoNowPlayingLabel');
  const curr = getCurrentProgramme(ch.tvgId, ch);
  if (curr) {
    const minsLeft = Math.max(0, Math.ceil((curr.stop - Date.now()) / 60000));
    time.textContent = `${formatClock(curr.start)} – ${
        formatClock(curr.stop)}  (${formatDuration(minsLeft)})`;
    title.textContent = curr.title;
    desc.textContent = curr.desc || '';
    if (nowPlayingLabel) nowPlayingLabel.style.display = '';
  } else {
    const placeholder = epgPlaceholderText(ch.tvgId, ch);
    const u = untimedEventOf(ch);
    time.textContent = '';
    title.textContent = placeholder;
    desc.textContent = u ? u.note : '';
    if (nowPlayingLabel) nowPlayingLabel.style.display = 'none';
  }

  const upNextEl = document.getElementById('epgInfoUpNext');
  const nextTimeEl = document.getElementById('epgInfoNextTime');
  const nextTitleEl = document.getElementById('epgInfoNextTitle');
  const nextDescEl = document.getElementById('epgInfoNextDesc');
  const next = getNextProgramme(ch.tvgId, ch);
  if (upNextEl && next) {
    nextTimeEl.textContent =
        `${formatClock(next.start)} – ${formatClock(next.stop)}`;
    nextTitleEl.textContent = next.title;
    nextDescEl.textContent = next.desc || '';
    upNextEl.style.display = '';
  } else if (upNextEl) {
    upNextEl.style.display = 'none';
  }
}

// The character of a numeric entity. A value that is not a code point stays
// as text (String.fromCodePoint throws a RangeError).
function xmlCodePoint(match, cp) {
  return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
}
function unescapeXml(s) {
  if (!s || s.indexOf('&') === -1) return s;
  return s
      .replace(
          /&#x([0-9A-Fa-f]+);/g, (m, h) => xmlCodePoint(m, parseInt(h, 16)))
      .replace(/&#([0-9]+);/g, (m, d) => xmlCodePoint(m, parseInt(d, 10)))
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, '\'')
      .replace(/&nbsp;/g, ' ');
}

// The Base64 text of 3 bytes looks the same as a plain word of 4 letters
// (`Used` gives `Rǝ`). Thus, its result must be a usual short text: letters
// and digits, or only characters that are not ASCII.
const _RE_B64_SHORT = /^(?:[A-Za-z0-9][A-Za-z0-9 .&'!?/-]*|[^\x00-\x7f]+)$/;
// A field of 4 characters that a title can have: `News`, `ESPN`, `1923`, `BBC1`
const _RE_PLAIN_SHORT = /^(?:[A-Za-z]?[a-z]*|[A-Z]+)\d*$/;
/**
 * Tells if text from decodeBase64Field is a title or a description, and not
 * plain text that was decoded (`Seinfeld` gives `Iè§}é]`).
 * @param {string} s The field.
 * @param {string} r The decoded text.
 * @param {boolean} latin1 True when the bytes are not UTF-8. Then each byte
 *     gives a character, and the text must have more signs of a language.
 * @return {boolean}
 */
function base64TextOk(s, r, latin1) {
  const padded = s.endsWith('=');  // plain text does not end with =
  // A short text can have a line break only at its end
  const end = padded || r.length >= 10 ? 0 : r.replace(/[\n\r]*\n$/, '').length;
  let word = 0, high = 0, ctrl = 0;
  for (let i = 0; i < r.length; i++) {
    const c = r.charCodeAt(i);
    if (c < 0x20 && (i < end || (c !== 0x09 && c !== 0x0A && c !== 0x0D))) {
      ctrl++;
    } else if (c >= 0x80) {
      high++;
      // Latin-1: a letter, or a sign that a text can have (¡ ¿ « » ° ª º ·, and
      // the quotation marks and dashes of Windows-1252)
      if (latin1 && !padded &&
          (c < 0xC0 ?
               !/[\x91-\x97\xA0\xA1\xAA\xAB\xB0\xB7\xBA\xBB\xBF]/.test(r[i]) :
               c === 0xD7 || c === 0xF7))
        return false;
    } else if (/[A-Za-z0-9 ]/.test(r[i]))
      word++;
  }
  // A long description can have 1 control character that is an error
  if (ctrl && (latin1 || ctrl * 16 > r.length)) return false;
  if (padded) return r.length > 0;
  // `S1:` and `(R)` give fields that are not a word (`UzE6`, `KFIp`)
  if (s.length === 4)
    return !latin1 &&
        (_RE_B64_SHORT.test(r) ||
         (!_RE_PLAIN_SHORT.test(s) && /^[ -~]+$/.test(r) && word > 0));
  if (latin1) return word >= 2 * high && word * 2 >= r.length;
  return word + high > 0;
}

function decodeBase64Field(s) {
  if (!s || s.length % 4 !== 0 || !_RE_B64.test(s)) return s || '';
  try {
    const bytes = Uint8Array.from(atob(s), c => c.charCodeAt(0));
    // Try UTF-8 first — atob() gives raw bytes as Latin-1 chars, which
    // produces mojibake when the actual content is multi-byte UTF-8.
    try {
      const r = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
      if (base64TextOk(s, r, false)) return r;
    } catch (_) { /* not valid UTF-8 */
    }
    // Fallback: treat as Latin-1
    const r = String.fromCharCode(...bytes);
    if (base64TextOk(s, r, true)) return r;
  } catch (e) {
  }
  return s;
}

// ── Xtream lazy EPG (per channel, on demand) ─────────────────
// Fetching get_short_epg for every channel up front took minutes on large
// providers (17k channels ≈ 17k requests). Instead EPG is fetched only for
// rows that are on screen, for the playing channel, and in the background
// for favorites. Results live in epgData with a TTL and LRU eviction.
// The favorites prefetch (prefetchFavoritesEpg) puts favorites into the
// queue in batches.
const EPG_FAV_BATCH = 100;
const EPG_FAV_RESCANS = 3;
let _epgFavPending = [];  // favorite tvgIds that are not in the queue
let _epgFavRescans = 0;
// Stops the EPG requests of a playlist when a different playlist loads. Thus,
// they do not keep the places of EPG_FETCH_CONCURRENCY.
let _epgCtl = new AbortController();
function resetLazyEpg() {
  _xt = null;
  _epgCtl.abort();
  _epgCtl = new AbortController();
  _xtStreamIdByTvgId = new Map();
  _epgFetchMeta.clear();
  _epgQueue = [];
  _epgQueued.clear();
  _epgPrefetchActive = false;
  _epgFavPending = [];
  _epgFavRescans = 0;
  if (_epgVisibleFetchTimer) {
    clearTimeout(_epgVisibleFetchTimer);
    _epgVisibleFetchTimer = null;
  }
}

function epgNeedsFetch(tvgId) {
  if (!_xt || !tvgId) return false;
  const x = xmltvProgsOf(tvgId);
  if (x && xmltvCurrent(x)) return false;  // the XMLTV file has its programs
  const m = _epgFetchMeta.get(tvgId);
  if (!m) return true;
  if (m.status === 'pending') return false;
  return (Date.now() - m.at) > EPG_CACHE_TTL_MS;
}

// Placeholder text for a guide row / info panel that has no programme blocks
function epgPlaceholderText(tvgId, ch) {
  const u = untimedEventOf(ch);
  if (u) return u.title;
  if (_xt) {
    if (!tvgId || !_xtStreamIdByTvgId.has(tvgId))
      return 'No data available ...';
    const m = _epgFetchMeta.get(tvgId);
    if (!m || m.status === 'pending') return 'Loading ...';
    return 'No data available ...';
  }
  return epgLoading ? 'Loading ...' : 'No data available ...';
}

// Queue channels for EPG fetch. front=true puts them ahead of everything queued
// (visible rows / playing channel); front=false appends (favorites prefetch).
function queueEpgFetch(tvgIds, front) {
  if (!_xt) return;
  const add = [];
  for (const id of tvgIds) {
    if (!id) continue;
    if (_epgQueued.has(id)) {
      if (front) add.push(id);
      continue;
    }
    if (!epgNeedsFetch(id)) continue;
    _epgQueued.add(id);
    _epgFetchMeta.set(id, {at: 0, status: 'pending'});
    add.push(id);
  }
  if (add.length) {
    if (front) {
      const addSet = new Set(add);
      _epgQueue = add.concat(_epgQueue.filter(x => !addSet.has(x)));
    } else {
      _epgQueue = _epgQueue.concat(add);
    }
    // Bound the backlog: drop the lowest-priority tail; it is re-queued if it
    // scrolls into view
    while (_epgQueue.length > EPG_QUEUE_MAX) {
      const dropped = _epgQueue.pop();
      _epgQueued.delete(dropped);
      _epgFetchMeta.delete(dropped);
    }
  }
  pumpEpgQueue();
}

// Request starts are spaced out: the provider answers bursts of get_short_epg
// with empty listings (measured on the C4 2026-10-07: 60 parallel requests → 15
// with data; the same ids one at a time → all with data)
let _epgLastStart = 0, _epgPumpTimer = null;
function pumpEpgQueue() {
  if (_epgFavPending.length && _epgQueue.length < EPG_QUEUE_MAX / 2)
    epgFeedFavorites();
  while (_epgInFlight < EPG_FETCH_CONCURRENCY && _epgQueue.length) {
    const wait = _epgLastStart + EPG_FETCH_SPACING_MS - Date.now();
    if (wait > 0) {
      if (!_epgPumpTimer)
        _epgPumpTimer = setTimeout(() => {
          _epgPumpTimer = null;
          pumpEpgQueue();
        }, wait);
      return;
    }
    _epgLastStart = Date.now();
    const id = _epgQueue.shift();
    _epgQueued.delete(id);
    _epgInFlight++;
    fetchXtreamEpgFor(id).then(null, () => {}).then(() => {
      _epgInFlight--;
      pumpEpgQueue();
    });
  }
  if (_epgPrefetchActive && !_epgQueue.length && !_epgInFlight &&
      !_epgFavPending.length) {
    // A full queue can remove favorites (the rows on the screen go first).
    // Put them in the queue again, a maximum of EPG_FAV_RESCANS times.
    const left = favoriteEpgIdsToFetch();
    if (left.length && _epgFavRescans < EPG_FAV_RESCANS) {
      _epgFavRescans++;
      _epgFavPending = left;
      epgFeedFavorites();
      return;
    }
    _epgPrefetchActive = false;
    // The status line of the playing channel replaces the progress text, also
    // when some favorites have no guide data
    // A catch-up keeps its own status line.
    if (!catchup && currentChannelIndex >= 0 && channels[currentChannelIndex])
      statusArea.innerText = `▶️ ${channels[currentChannelIndex].name}`;
    // Change the toast only while it shows the progress text of the prefetch.
    // A different toast (XMLTV download, stream error) stays.
    if (!epgFavToastShown()) return;
    if (left.length) {
      hideEPGToast(0);
      return;
    }
    showEPGToast('Favorites guide ready', 'success');
    hideEPGToast(2500);
  }
}

async function fetchXtreamEpgFor(tvgId) {
  const xt = _xt;
  const streamId = xt ? _xtStreamIdByTvgId.get(tvgId) : undefined;
  if (!xt || streamId === undefined) {
    _epgFetchMeta.set(tvgId, {at: Date.now(), status: 'done'});
    return;
  }
  const progs = [];
  let ok = false;
  let nearNow = null;  // the listing for the clock offset of the panel
  try {
    const data = await netFetch(
        `${xt.base}/player_api.php?username=${xt.u}&password=${
            xt.pw}&action=get_short_epg&stream_id=${streamId}&limit=${
            EPG_XT_LIMIT}`,
        NET_ANSWER_MS, resp => resp.ok ? resp.json() : undefined,
        _epgCtl.signal);
    if (data !== undefined) {
      ok = true;
      const listings = data && data.epg_listings;
      if (Array.isArray(listings)) {
        const cutoff = Date.now() -
            2 * 3600000;  // keep a little history for the 1h-back guide window
        nearNow = epgListingNearNow(listings);
        for (const ep of listings) {
          const pStart = epgShiftTime(parseInt(ep.start_timestamp) * 1000);
          const pStop = epgShiftTime(parseInt(ep.stop_timestamp) * 1000);
          if (isNaN(pStart) || isNaN(pStop) || pStop < cutoff) continue;
          const title = unescapeXml(decodeBase64Field(ep.title || '').trim());
          const rawDesc =
              unescapeXml(decodeBase64Field(ep.description || '').trim());
          const prog = {
            start: pStart,
            stop: pStop,
            title,
            desc: rawDesc.replace(_RE_TS_INJECT, '').trim()
          };
          const tsOff = epgListingOffset(ep);
          if (tsOff !== null) prog.tsOff = tsOff;
          progs.push(prog);
        }
        progs.sort((a, b) => a.start - b.start);
      }
    }
  } catch (_) { /* network error — becomes eligible for retry below */
  }
  if (_xt !== xt) return;  // playlist changed while this request was in flight
  // Only after the check: the offset applies to the current playlist
  if (nearNow) xtreamNoteEpgOffset(nearNow);
  // A failed fetch is retried after 60 s instead of waiting out the full TTL.
  // An empty answer is retried after EPG_EMPTY_RETRY_MS (providers return empty
  // lists under load) and never replaces data already held.
  const empty = ok && !progs.length;
  _epgFetchMeta.set(tvgId, {
    at: ok ? (empty ? Date.now() - EPG_CACHE_TTL_MS + EPG_EMPTY_RETRY_MS :
                      Date.now()) :
             Date.now() - EPG_CACHE_TTL_MS + 60000,
    status: ok ? 'done' : 'error'
  });
  if (!progs.length && epgData.has(tvgId)) {
    onEpgChannelUpdated(tvgId);
    return;
  }  // keep the data (also after a network error)
  if (progs.length) {
    // The short EPG starts approximately 2 h back. Keep the earlier programs
    // (for example, the archive table of fetchXtreamEpgFull).
    const merged = epgMergeShort(epgData.get(tvgId), progs);
    epgPersist(
        tvgId, Date.now(),
        epgShiftProgs(merged, -1));  // cache keeps provider time
    epgData.delete(
        tvgId);  // re-insert so Map insertion order doubles as LRU order
    epgData.set(tvgId, merged);
    epgIdMap.set(tvgId.toLowerCase(), tvgId);
    epgTrimLru();
  }
  onEpgChannelUpdated(tvgId);
}

/**
 * Merges a new short EPG list into the programs that the guide has for a
 * channel. The function keeps the earlier programs that stop before the first
 * program of the new list, and only those in the guide window. It also keeps
 * the programs after the new list. A program of the new list gets the
 * `hasArchive` value of the earlier program with the same start.
 * @param {?Array<!Object>} old The programs in epgData, or null.
 * @param {!Array<!Object>} progs The new short EPG, sorted by start.
 * @return {!Array<!Object>} The merged list, sorted by start.
 */
function epgMergeShort(old, progs) {
  if (!old || !old.length) return progs;
  const first = progs[0].start;
  // The lower limit is the start of the guide window (the full hour, as in
  // renderEPGGuide). Thus, the merge keeps each program that the window shows.
  const from =
      Math.floor((Date.now() - epgPastHours() * 3600000) / 3600000) * 3600000;
  const out = [];
  for (const p of old) {
    if (p.start >= first) break;
    if (p.stop <= first && p.stop > from) out.push(p);
  }
  for (const p of progs) {
    if (p.hasArchive === undefined) {
      // Only a true value goes to the new program. A false value can be the
      // value of a program that was on at the time of the archive fetch.
      const i = _epgBinarySearch(old, p.start);
      if (i >= 0 && old[i].start === p.start && old[i].hasArchive === true)
        p.hasArchive = true;
    }
    out.push(p);
  }
  // Keep the programs after the last program of the new list
  const last = progs[progs.length - 1].stop;
  for (const p of old)
    if (p.start >= last) out.push(p);
  return out;
}

/**
 * Removes the LRU channels from epgData until it has a maximum of
 * EPG_CACHE_MAX channels. The function also removes the fetch condition and
 * the archive condition of a removed channel. Thus, the guide can fetch them
 * again.
 */
function epgTrimLru() {
  if (epgData.size <= EPG_CACHE_MAX) return;
  for (const k of epgData.keys()) {
    if (epgData.size <= EPG_CACHE_MAX) break;
    epgData.delete(k);
    _epgFetchMeta.delete(k);
    _epgFullFetched.delete(k);
  }
}

// Refresh whatever is on screen for this channel, in place. Completed fetches
// arrive in bursts after a scroll stops, so they are batched: one animation
// frame swaps the programme area of every affected row, and only that area (the
// label and its logo stay; rebuilding whole rows re-decoded every logo).
const _epgDirtyIds = new Set();
let _epgDirtyRaf = 0;
function onEpgChannelUpdated(tvgId) {
  if (currentPlaylistType !== 'xtream') return;
  _epgDirtyIds.add(tvgId);
  if (!_epgDirtyRaf) _epgDirtyRaf = requestAnimationFrame(flushEpgRowUpdates);
}
function flushEpgRowUpdates() {
  _epgDirtyRaf = 0;
  const ids = new Set(_epgDirtyIds);
  _epgDirtyIds.clear();
  if (!ids.size) return;
  const sc = surfChannel();
  if (sc && sc.tvgId && ids.has(sc.tvgId) && livePlayer.active)
    updateLiveOsd();  // previewed channel's programme arrived
  if (epgMode) {
    for (const [idx, el] of epgRenderedRows) {
      const ch = currentFilteredChannels[idx];
      if (!ch || !ids.has(ch.tvgId)) continue;
      const progs = el.querySelector('.epg-progs-clip');
      if (progs) progs.outerHTML = epgProgsHtml(ch);
    }
    updateEPGBlockFocus();  // the focused row's blocks may have been replaced
  }
  const cur = currentChannelIndex >= 0 ? channels[currentChannelIndex] : null;
  if (cur && ids.has(cur.tvgId)) {
    if (epgMode) updateEPGInfoPanel(cur);
    updateNowNext();
  }
}

// Debounced: once scrolling settles, load the logos of the rendered rows and
// fetch EPG for them (front of the queue), then prefetch the next rows in the
// direction of travel so they are already filled in when they scroll into view
// (back of the queue; dropped first when the backlog is full).
const EPG_LOOKAHEAD_ROWS = 12;
function scheduleEpgFetchForVisible() {
  if (_epgVisibleFetchTimer) clearTimeout(_epgVisibleFetchTimer);
  _epgVisibleFetchTimer = setTimeout(epgOnScrollSettled, 150);
}
function epgOnScrollSettled() {
  _epgVisibleFetchTimer = null;
  if (!epgMode) return;
  epgLoadVisibleLogos();
  if (!_xt) return;
  const ids = [];
  let lo = Infinity, hi = -1;
  for (const idx of epgRenderedRows.keys()) {
    if (idx < lo) lo = idx;
    if (idx > hi) hi = idx;
    const ch = currentFilteredChannels[idx];
    if (ch && ch.tvgId) ids.push(ch.tvgId);
  }
  if (ids.length) queueEpgFetch(ids, true);
  if (hi < 0) return;
  const ahead = [];
  const from =
      _epgScrollDir >= 0 ? hi + 1 : Math.max(0, lo - EPG_LOOKAHEAD_ROWS);
  const to = _epgScrollDir >= 0 ?
      Math.min(currentFilteredChannels.length - 1, hi + EPG_LOOKAHEAD_ROWS) :
      lo - 1;
  for (let i = from; i <= to; i++) {
    const ch = currentFilteredChannels[i];
    if (ch && ch.tvgId) ahead.push(ch.tvgId);
  }
  if (ahead.length) queueEpgFetch(ahead, false);
}

// Background prefetch so the Favorites group is populated without scrolling.
// The queue holds a maximum of EPG_QUEUE_MAX channels. Thus, the favorites go
// into the queue in batches of EPG_FAV_BATCH when the queue becomes shorter
// (pumpEpgQueue).
/**
 * Gives the tvgIds of the favorites that must have an EPG fetch.
 * @return {!Array<string>}
 */
function favoriteEpgIdsToFetch() {
  const ids = new Set();
  for (let i = 0; i < channels.length; i++) {
    const ch = channels[i];
    if (ch.tvgId && favoriteIds.has(favIdOf(ch, i)) && epgNeedsFetch(ch.tvgId))
      ids.add(ch.tvgId);
  }
  return [...ids];
}
// Puts the next batch of favorites at the end of the queue
function epgFeedFavorites() {
  const room = Math.min(EPG_FAV_BATCH, EPG_QUEUE_MAX - _epgQueue.length);
  if (room <= 0 || !_epgFavPending.length) return;
  queueEpgFetch(_epgFavPending.splice(0, room), false);
}
function prefetchFavoritesEpg() {
  if (!_xt) return;
  const ids = favoriteEpgIdsToFetch();
  if (!ids.length) return;
  _epgPrefetchActive = true;
  _epgFavRescans = 0;
  _epgFavPending = ids;
  _epgFavToastText =
      `Loading guide for ${ids.length.toLocaleString()} favorites …`;
  showEPGToast(_epgFavToastText, 'loading');
  epgFeedFavorites();
}
// The progress text of the favorites prefetch, '' when there is none
let _epgFavToastText = '';
// Gives true if the toast on the screen is the progress toast of the prefetch
function epgFavToastShown() {
  const toast = document.getElementById('epgToast');
  const msgEl = document.getElementById('epgToastMsg');
  const own = !!_epgFavToastText && !!toast && !!msgEl &&
      toast.classList.contains('epg-toast--visible') &&
      msgEl.textContent === _epgFavToastText;
  _epgFavToastText = '';
  return own;
}

// ----- XMLTV for an Xtream playlist -----
// The XMLTV address of an Xtream playlist is optional (start page). An XMLTV
// file can be large: 1 file of an EPG supplier has 141 MB, 17,000 channels,
// and 70 % placeholder channels (`dummy-…`). Thus, the parser keeps only the
// channels of the playlist and the time from 1 h before to 24 h after the
// current time. The times are UTC, and the EPG time settings do not change
// them. Measured on the C4 (2026-10-27): the parser read 146 M characters in
// approximately 6 s. It used 3.5 s of processor time and 8 MB of heap (20 MB
// with descriptions).
// Each kept string is a copy (copyStr). With references into the download, the
// heap increased by 208 MB.
const XMLTV_BACK_MS = 3600000;
const XMLTV_AHEAD_MS = 24 * 3600000;
const XMLTV_REFRESH_MS = 12 * 3600000;  // the file has data for about 27 h
const XMLTV_RETRY_MS = 30 * 60000;
// The e2e suite sets a shorter time (`let`, not `const`).
let XMLTV_START_DELAY_MS = 4000;  // after the channel list, before the fetch
const XMLTV_MAX_PROGS = 150000;
const XMLTV_SLICE_MS = 8;  // processor time of the parser before it yields
const XMLTV_DESC_MAX = 160;
// A program with no stop attribute that starts before this time is over
const XMLTV_NO_STOP_MS = 12 * 3600000;
let _xmltv = {
  epgUrl: '',
  gen: 0,
  at: 0,
  due: 0,
  fails: 0,  // downloads in sequence that had a source with an error
  loading: false,
  info: ''
};

/**
 * Sets the XMLTV address of the Xtream playlist that loads next, and removes
 * the data of the previous playlist. An empty address stops the XMLTV data,
 * but not the XMLTV file of the provider (xmltvSources).
 * @param {string} url
 */
function xmltvSetSource(url) {
  const had = xmltvData.size > 0;
  xmltvData = new Map();
  _xmltvAlias = new Map();
  _xmltvMerged.clear();
  if (had) {
    xmltvRefreshRows();
    scheduleEpgFetchForVisible();  // the provider EPG of these rows again
  }
  _xmltv = {
    epgUrl: url || '',
    gen: _xmltv.gen + 1,
    at: 0,
    due: 0,
    fails: 0,
    loading: false,
    info: ''
  };
}

/**
 * The XMLTV sources of the loaded playlist, the most important first: the EPG
 * URL of the playlist, then the XMLTV file of the provider if the Settings row
 * "Provider XMLTV" is on. A subsequent source adds only channels that the
 * sources before it do not have.
 * @return {!Array<string>}
 */
function xmltvSources() {
  const out = [];
  if (_xmltv.epgUrl) out.push(_xmltv.epgUrl);
  const ps = _activePlaylistKey ? getPlaylistState(_activePlaylistKey) : null;
  if (ps && ps.xtXmltv && _xt)
    out.push(`${_xt.base}/xmltv.php?username=${_xt.u}&password=${_xt.pw}`);
  return out;
}

/**
 * @param {string} tvgId
 * @return {?Array<!Object>} The XMLTV programs of the channel, or null.
 */
function xmltvProgsOf(tvgId) {
  if (!tvgId || !xmltvData.size) return null;
  const k = tvgId.toLowerCase();
  return xmltvData.get(_xmltvAlias.get(k) || k) || null;
}

/**
 * Starts the XMLTV data of the playlist that was applied: the cache first, then
 * a download if the data is older than XMLTV_REFRESH_MS.
 */
async function xmltvStart() {
  if (!xmltvSources().length) return;
  const gen = _xmltv.gen;
  await xmltvRestore();
  if (gen !== _xmltv.gen) return;
  const now = Date.now();
  // xmltvRestore gives an earlier time when a source had an error
  if (_xmltv.at && !_xmltv.due) _xmltv.due = _xmltv.at + XMLTV_REFRESH_MS;
  if (_xmltv.due < now + XMLTV_START_DELAY_MS) {
    _xmltv.due = now + XMLTV_START_DELAY_MS;
    setTimeout(xmltvTick, XMLTV_START_DELAY_MS + 50);
  }
}

/** Downloads the XMLTV file when it is due. The minute tick calls it. */
function xmltvTick() {
  if (_xmltv.loading || document.hidden || currentPlaylistType !== 'xtream' ||
      Date.now() < _xmltv.due)
    return;
  const urls = xmltvSources();
  if (urls.length) loadXtreamXmltv(urls);
}

/**
 * Starts the XMLTV data again after a change of the sources (Settings).
 */
function xmltvSourcesChanged() {
  if (currentPlaylistType !== 'xtream') return;
  xmltvSetSource(_xmltv.epgUrl);
  xmltvStart();
}

/**
 * Puts the XMLTV data of the cache into the live maps. The cache must be for
 * the same sources, and not older than 24 h.
 * @return {!Promise<number>} The number of channels.
 */
async function xmltvRestore() {
  const key = _activePlaylistKey, gen = _xmltv.gen;
  const rec = await cacheGet('playlists', 'xmltv|' + key);
  if (gen !== _xmltv.gen || _activePlaylistKey !== key || !rec ||
      rec.url !== xmltvSources().join(' ') ||
      Date.now() - rec.at > XMLTV_AHEAD_MS)
    return 0;
  let chans = null;
  const live = () => gen === _xmltv.gen && _activePlaylistKey === key;
  try {
    chans = rec.v === 3 ? await xmltvUnpack(rec.parts, live) :
        rec.v === 2     ? await xmltvUnpack([rec.json], live) :
                          rec.chans;
  } catch (_) { /* a damaged record: download again */
  }
  if (!live() || !Array.isArray(chans)) return 0;
  const from = Date.now() - XMLTV_BACK_MS;
  const data = new Map();
  for (const [k, progs] of chans) {
    const keep = progs.filter(p => p.stop >= from);
    if (keep.length) data.set(k, keep);
  }
  if (!data.size) return 0;
  _xmltv.due = rec.due || 0;
  xmltvApply(data, new Map(rec.alias || []), rec.at, 'cache');
  return data.size;
}

/**
 * Gives the TV time for other work when the task ran for
 *
 * XMLTV_PAUSE_AFTER_MS. A pause after each part made the unpack 4 times
 *
 * slower in headless Chrome with a CPU 4 times slower.
 * @param {{t: number}}
 * pause The start time of the task.
 * @param {function(): boolean} live Gives
 * false when the data is old.
 * @return {!Promise<boolean>} The value of
 * `live`.
 */
async function xmltvPause(pause, live) {
  if (performance.now() - pause.t < XMLTV_PAUSE_AFTER_MS) return true;
  await new Promise(r => setTimeout(r, 0));
  pause.t = performance.now();
  return live();
}
const XMLTV_PAUSE_AFTER_MS = 30;

// The number of channels in 1 JSON string of the XMLTV cache. 1 string for
// all channels gave 1 long task: on the C4, xmltvPack took 277 ms and
// xmltvUnpack 344 ms for 3,353 channels (2026-11-26).
const XMLTV_PACK_CHANNELS = 200;

/**
 * Writes the XMLTV data as JSON strings for the cache, with a pause after
 * each string. IndexedDB copies strings much faster than 90,000 objects: the
 * copy of the objects took 492 ms in headless Chrome with a CPU 4 times
 * slower (2026-11-26).
 * @param {!Map<string, !Array<!Object>>} data
 * @param {function(): boolean} live Gives false when the data is old.
 * @return {!Promise<?Array<string>>} Strings of
 *     `[[key, [start, stop, title, desc, ...]], ...]`, or null when `live`
 *     gave false.
 */
async function xmltvPack(data, live) {
  const pause = {t: performance.now()};
  const parts = [];
  let out = [];
  for (const [k, progs] of data) {
    const flat = [];
    for (const p of progs) flat.push(p.start, p.stop, p.title, p.desc);
    out.push([k, flat]);
    if (out.length >= XMLTV_PACK_CHANNELS) {
      parts.push(JSON.stringify(out));
      out = [];
      if (!(await xmltvPause(pause, live))) return null;
    }
  }
  if (out.length) parts.push(JSON.stringify(out));
  return parts;
}

/**
 * Reads the JSON strings of xmltvPack, with a pause after each string.
 * @param {!Array<string>} parts
 * @param {function(): boolean} live Gives false when the data is old.
 * @return {!Promise<?Array<!Array>>} `[[key, programs], ...]`, or null when
 *     `live` gave false.
 */
async function xmltvUnpack(parts, live) {
  const pause = {t: performance.now()};
  const out = [];
  for (let n = 0; n < parts.length; n++) {
    if (n && !(await xmltvPause(pause, live))) return null;
    for (const [k, flat] of JSON.parse(parts[n])) {
      const progs = [];
      for (let i = 0; i + 3 < flat.length; i += 4)
        progs.push({
          start: flat[i],
          stop: flat[i + 1],
          title: flat[i + 2],
          desc: flat[i + 3]
        });
      out.push([k, progs]);
    }
  }
  return out;
}

/**
 * Makes new XMLTV data the live data, and updates the rows on the screen.
 * @param {!Map<string, !Array<!Object>>} data
 * @param {!Map<string, string>} alias
 * @param {number} at The time of the download.
 * @param {string} from 'cache' or 'download'.
 */
function xmltvApply(data, alias, at, from) {
  xmltvData = data;
  _xmltvAlias = alias;
  _xmltvMerged.clear();
  _xmltv.at = at;
  let n = 0;
  for (const l of data.values()) n += l.length;
  _xmltv.info = `${data.size.toLocaleString()} channels, ${
      n.toLocaleString()} programs, ${from} of ${
      new Date(at).toLocaleString()}`;
  perfMark(`xmltv-ready(${data.size}${from === 'cache' ? ',cache' : ''})`);
  xmltvRefreshRows();
}

/** Updates the guide rows on the screen and the playing channel. */
function xmltvRefreshRows() {
  for (const [idx] of epgRenderedRows) {
    const ch = currentFilteredChannels[idx];
    if (ch && ch.tvgId) _epgDirtyIds.add(ch.tvgId);
  }
  const cur = currentChannelIndex >= 0 ? channels[currentChannelIndex] : null;
  if (cur && cur.tvgId) _epgDirtyIds.add(cur.tvgId);
  flushEpgRowUpdates();
}

/**
 * Downloads and reads the XMLTV sources of the Xtream playlist, 1 after the
 * other. The result goes into the cache. A source with an error does not stop
 * the other sources. Its programs from the previous download stay, and the
 * next try is after XMLTV_RETRY_MS (2 times longer after each try).
 * @param {!Array<string>} urls See xmltvSources.
 * @return {!Promise<number>} The number of channels with data, 0 on an error.
 */
async function loadXtreamXmltv(urls) {
  if (_xmltv.loading || !urls.length || currentPlaylistType !== 'xtream')
    return 0;
  const state = _xmltv, key = _activePlaylistKey;
  const live = () => state === _xmltv && key === _activePlaylistKey;
  state.loading = true;
  const t0 = Date.now();
  const errors = [];
  let data = null, alias = null, truncated = false;
  try {
    for (let i = 0; i < urls.length; i++) {
      showEPGToast(
          `Downloading guide data (XMLTV ${i + 1} of ${urls.length}) …`,
          'loading');
      try {
        const res =
            await netFetch(urls[i], NET_DOWNLOAD_MS, async (r, kick) => {
              if (!r.ok) throw new Error(`HTTP ${r.status}`);
              return xmltvParse(await xmltvTextReader(r.body, kick), live);
            });
        if (!live()) return 0;
        truncated = truncated || res.truncated;
        if (!data) {
          data = res.data;
          alias = res.alias;
        } else {
          xmltvAddSource(data, alias, res);
        }
      } catch (e) {
        if (!live()) return 0;
        errors.push(`source ${i + 1}: ${e.message}`);
      }
    }
    if (!data || !data.size)
      throw new Error(
          errors.join(', ') || 'no channel of the playlist in the file');
    if (errors.length) {
      // The previous programs, for the channels that the new data does not have
      const from = Date.now() - XMLTV_BACK_MS, old = new Map();
      for (const [k, l] of xmltvData) {
        const keep = l.filter(p => p.stop >= from);
        if (keep.length) old.set(k, keep);
      }
      xmltvAddSource(data, alias, {data: old, alias: _xmltvAlias});
      state.fails++;
    } else
      state.fails = 0;
    xmltvApply(data, alias, Date.now(), 'download');
    state.info += ` · ${((Date.now() - t0) / 1000).toFixed(1)} s${
        truncated ? ' · limit of programs' :
                    ''}${errors.length ? ' · ' + errors.join(', ') : ''}`;
    for (const e of errors) diagLog(`XMLTV: ${e}`);
    state.due = Date.now() +
        (state.fails ? Math.min(
                           XMLTV_REFRESH_MS,
                           XMLTV_RETRY_MS * Math.pow(2, state.fails - 1)) :
                       XMLTV_REFRESH_MS);
    showEPGToast(
        `${data.size.toLocaleString()} channels from XMLTV`, 'success',
        'Guide data');
    hideEPGToast(3000);
    const parts = await xmltvPack(data, live);
    if (parts)
      await cachePut('playlists', 'xmltv|' + key, {
        at: state.at,
        due: state.due,
        url: urls.join(' '),
        v: 3,
        parts,
        alias: [...alias]
      });
    return data.size;
  } catch (e) {
    if (live()) {
      state.due = Date.now() + XMLTV_RETRY_MS;
      state.info = `error: ${e.message}`;
      diagLog(`XMLTV: ${e.message}`);
      showEPGToast(`XMLTV: ${e.message}`, 'error', 'Guide data');
      hideEPGToast(5000);
    }
    return 0;
  } finally {
    state.loading = false;
  }
}

/**
 * Adds the result of a less important source. It adds only channels that
 * the result does not have.
 * @param {!Map<string, !Array<!Object>>} data
 * @param {!Map<string, string>} alias
 * @param {{data: !Map<string, !Array<!Object>>, alias: !Map<string, string>}}
 *     res
 */
function xmltvAddSource(data, alias, res) {
  for (const [k, l] of res.data)
    if (!data.has(k)) data.set(k, l);
  for (const [t, k] of res.alias)
    if (!data.has(t) && !alias.has(t) && data.has(k)) alias.set(t, k);
}

/**
 * Gives a reader of the text of a download. A `.gz` file starts with the bytes
 * 1f 8b, and the reader unpacks it. The server sends such a file with no
 * Content-Encoding.
 * @param {!ReadableStream<!Uint8Array>} body
 * @param {function()=} onData Runs for each part of the download.
 * @return {!Promise<!ReadableStreamDefaultReader<string>>}
 */
async function xmltvTextReader(body, onData) {
  const src = body.getReader();
  const head = await src.read();
  let first = head.done ? null : head.value;
  let bytes = new ReadableStream({
    async pull(ctl) {
      if (first) {
        ctl.enqueue(first);
        first = null;
        return;
      }
      const {done, value} = await src.read();
      if (onData) onData();
      if (done)
        ctl.close();
      else
        ctl.enqueue(value);
    },
    cancel(reason) {
      return src.cancel(reason);
    }
  });
  if (first && first[0] === 0x1f && first[1] === 0x8b) {
    if (typeof DecompressionStream === 'undefined')
      throw new Error('this TV cannot unpack a .gz file');
    bytes = bytes.pipeThrough(new DecompressionStream('gzip'));
  }
  if (typeof TextDecoderStream === 'undefined') {
    // Chromium 68 (webOS 5) has no TextDecoderStream
    const r = bytes.getReader(), decoder = new TextDecoder();
    return {
      async read() {
        const {done, value} = await r.read();
        return {
          done,
          value: done ? undefined : decoder.decode(value, {stream: true})
        };
      },
      cancel(reason) {
        return r.cancel(reason);
      }
    };
  }
  return bytes.pipeThrough(new TextDecoderStream()).getReader();
}

/**
 * Reads an XMLTV text and keeps the programs of the channels of the playlist.
 * A channel is found by its EPG id, else by a `display-name` that is the same
 * as the channel name (not case-sensitive).
 * @param {!ReadableStreamDefaultReader<string>} reader
 * @param {function(): boolean} live Gives `false` when the playlist changed.
 * @return {!Promise<{data: !Map<string, !Array<!Object>>,
 *     alias: !Map<string, string>, truncated: boolean}>}
 */
async function xmltvParse(reader, live) {
  // The keys are strings of the playlist or copies. Thus, they keep no part
  // of the download in memory.
  const ids = new Map();    // lower-case tvgId -> the same string
  const names = new Map();  // lower-case channel name -> lower-case tvgIds
  for (const ch of channels) {
    if (!ch.tvgId) continue;
    const t = ch.tvgId.toLowerCase();
    ids.set(t, t);
    const n = (ch.name || '').trim().toLowerCase();
    if (!n) continue;
    const l = names.get(n);
    if (l)
      l.push(t);
    else
      names.set(n, [t]);
  }
  const m = {
    ids,
    names,
    keep: new Map(),   // lower-case XMLTV id -> key of the result
    own: new Set(),    // tvgIds that are also XMLTV ids
    byName: new Map()  // tvgId -> XMLTV id, found by name
  };
  const data = new Map();
  const from = Date.now() - XMLTV_BACK_MS, to = Date.now() + XMLTV_AHEAD_MS;
  let buf = '', cur = 0, nProg = 0, nKept = 0, stop = '';
  let t1 = Date.now();
  while (!stop) {
    const {done, value} = await reader.read();
    if (done) break;
    if (!live()) {
      stop = 'playlist';
      break;
    }
    // t1 is the start of the slice. A read of the stream does not yield to
    // the event loop (it resolves as a microtask), thus a new t1 after each
    // read made a long task of 2 s for a 70 MB file (headless Chrome with a
    // CPU 4 times slower, 2026-11-26).
    if (Date.now() - t1 > XMLTV_SLICE_MS) {
      await new Promise(r => setTimeout(r, 0));
      if (!live()) {
        stop = 'playlist';
        break;
      }
      t1 = Date.now();
    }
    if (cur > 65536) {
      buf = buf.slice(cur);
      cur = 0;
    }
    buf += value;
    let idx;
    while ((idx = buf.indexOf('</channel>', cur)) !== -1) {
      const s = buf.lastIndexOf('<channel', idx);
      if (s >= cur) xmltvChannel(buf.substring(s, idx), m);
      cur = idx + 10;
    }
    while ((idx = buf.indexOf('</programme>', cur)) !== -1) {
      const s = buf.lastIndexOf('<programme', idx);
      if (s >= cur) {
        const a = buf.indexOf('channel="', s) + 9;
        const k = a > 8 && a < idx ?
            m.keep.get(unescapeXml(buf.substring(a, buf.indexOf('"', a)))
                           .toLowerCase()) :
            undefined;
        const p = k ? xmltvProgramme(buf.substring(s, idx), from, to) : null;
        if (p) {
          const l = data.get(k);
          if (l)
            l.push(p);
          else
            data.set(k, [p]);
          if (++nKept >= XMLTV_MAX_PROGS) stop = 'limit';
        }
      }
      cur = idx + 12;
      if (stop) break;
      if ((++nProg & 255) === 0 && Date.now() - t1 > XMLTV_SLICE_MS) {
        await new Promise(r => setTimeout(r, 0));
        if (!live()) {
          stop = 'playlist';
          break;
        }
        t1 = Date.now();
      }
    }
  }
  if (stop) reader.cancel().catch(() => {});
  buf = '';
  for (const [k, l] of data) {
    l.sort((x, y) => x.start - y.start);
    // The stop attribute is optional in XMLTV. A program with no stop stops at
    // the start of the next program (the last one after 1 h), as in loadEPG.
    if (l.every(p => p.stop)) continue;
    for (let i = 0; i < l.length; i++)
      if (!l[i].stop)
        l[i].stop = i + 1 < l.length ? l[i + 1].start : l[i].start + 3600000;
    const kept = l.filter(p => p.stop > p.start && p.stop >= from);
    if (kept.length)
      data.set(k, kept);
    else
      data.delete(k);
  }
  const alias = new Map();
  for (const [t, k] of m.byName)
    if (!m.own.has(t) && data.has(k)) alias.set(t, k);
  return {data, alias, truncated: stop === 'limit'};
}

/**
 * Reads 1 `<channel>` element. The parser keeps the channel if its id is a
 * tvgId of the playlist, or if 1 of its display names is a channel name.
 * @param {string} xml
 * @param {!Object} m The maps of xmltvParse.
 */
function xmltvChannel(xml, m) {
  const idM = _RE_CHAN_ID.exec(xml);
  if (!idM) return;
  const id = unescapeXml(idM[1]).toLowerCase();
  if (id.startsWith('dummy-')) return;  // placeholder channels of the service
  let k = m.ids.get(id);
  if (k) {
    m.keep.set(k, k);
    m.own.add(k);
  }
  _RE_DISP_NAMES.lastIndex = 0;
  let d;
  while ((d = _RE_DISP_NAMES.exec(xml))) {
    const l = m.names.get(unescapeXml(d[1]).trim().toLowerCase());
    if (!l) continue;
    if (!k) {
      k = copyStr(id);
      m.keep.set(k, k);
    }
    for (const t of l)
      if (t !== k && !m.byName.has(t)) m.byName.set(t, k);
  }
}

/**
 * Reads 1 `<program>` element.
 * @param {string} xml
 * @param {number} from Programs that stop before this time are not kept.
 * @param {number} to Programs that start after this time are not kept.
 * @return {?Object} {start, stop, title, desc}, or null. The stop is 0 when
 *     the element has no stop attribute (xmltvParse sets it later).
 */
function xmltvProgramme(xml, from, to) {
  const st = _RE_START_ATTR.exec(xml);
  const start = st ? parseXMLTVDate(st[1]) : null;
  if (start === null || start > to) return null;
  const sp = _RE_STOP_ATTR.exec(xml);
  const stop = sp ? parseXMLTVDate(sp[1]) : 0;
  if (stop === null) return null;
  if (stop ? stop < from || stop <= start : start < from - XMLTV_NO_STOP_MS)
    return null;
  const ti = _RE_TITLE_TAG.exec(xml);
  const de = _RE_DESC_TAG.exec(xml);
  let desc = de ? unescapeXml(de[1].trim()) : '';
  if (desc.length > XMLTV_DESC_MAX) desc = desc.slice(0, XMLTV_DESC_MAX);
  return {
    start,
    stop,
    title: ti ? copyStr(unescapeXml(ti[1].trim())) : '',
    desc: copyStr(desc)
  };
}

// ── XMLTV for an M3U playlist: when to download ───────────────
// The start of the app can be before the Wi-Fi operates. Thus, a first
// download that fails gets a new try after 2 min (2 times), then each 30 min.
const EPG_M3U_RETRY_MS = 2 * 60000;
const EPG_M3U_RETRY_LATER_MS = 30 * 60000;
// A download that is not complete after this time gets no more data (loadEPG
// has a limit of 200 MB)
const EPG_M3U_LOAD_MAX_MS = 15 * 60000;
let _epgM3uTryAt = 0;  // the start of the last download
let _epgM3uTries = 0;  // the downloads of this playlist with no guide data

/**
 * Downloads the XMLTV file of the M3U playlist. An XML id with an entity
 * (`A&amp;E.us`) then also gets its text form (`A&E.us`), because a tvg-id has
 * the text form.
 * @param {string} url
 */
async function epgM3uLoad(url) {
  _epgM3uTryAt = Date.now();
  _epgM3uTries++;
  const key = _activePlaylistKey;
  await loadEPG(url, !_epgLoadedAt && _epgM3uTries > 1);
  if (_activePlaylistKey !== key || currentPlaylistType !== 'm3u') return;
  let n = 0;
  for (const id of epgData.keys()) {
    if (id.indexOf('&') === -1) continue;
    const k = unescapeXml(id).toLowerCase();
    if (epgIdMap.get(k) === id) continue;
    epgIdMap.set(k, id);
    n++;
  }
  if (!n) return;
  renderChannelList();
  updateNowNext();
}

/**
 * Starts the XMLTV download of the M3U playlist when it is due. The minute
 * tick calls it.
 * @param {number} now The current time in ms.
 */
function epgM3uTick(now) {
  if (!currentEpgUrl) return;
  if (epgLoading) {
    if (now - _epgM3uTryAt < EPG_M3U_LOAD_MAX_MS || !_epgAbortController)
      return;
    _epgAbortController.abort();
    _epgAbortController = null;
    epgLoading = false;
    diagLog('XMLTV (M3U): the download did not end, and the app stopped it');
    hideEPGToast();
  }
  const wait = _epgM3uTries < 3 ? EPG_M3U_RETRY_MS : EPG_M3U_RETRY_LATER_MS;
  // Re-download the XMLTV feed periodically so the 6h window never runs dry
  if (_epgLoadedAt ? now - _epgLoadedAt > EPG_M3U_REFRESH_MS :
                     now - _epgM3uTryAt >= wait)
    epgM3uLoad(currentEpgUrl);
}

// ── Minute tick ───────────────────────────────────────────────
function startEpgTick() {
  if (epgRefreshTimer) clearInterval(epgRefreshTimer);
  epgRefreshTimer = setInterval(epgMinuteTick, 60000);
}

/**
 * Updates the time classes of each `.epg-prog-block` in 1 rendered row. When
 * a program stops, its element gets `past` (and `catchup` if the archive has
 * it). When a program goes out of the archive, its element loses `catchup`.
 * The mark of the open saved search (`ss-match`) is only on a matching
 * program that is on now or that starts in the next 60 min.
 * @param {!Element} el The row.
 * @param {?Object} ch The channel of the row.
 * @param {number} now The current time in ms.
 */
function epgTickRowBlocks(el, ch, now) {
  const blocks = el.getElementsByClassName('epg-prog-block');
  let progs = null;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i], cl = b.classList;
    const start = +b.dataset.start, stop = +b.dataset.stop;
    cl.toggle('now-playing', start <= now && stop > now);
    if (!_ssMarkRe || !ssInWindow(start, stop, now)) {
      cl.remove('ss-match');
    } else if (!cl.contains('ss-match')) {
      const t = b.getElementsByClassName('epg-prog-title')[0];
      if (t && ssProgMatches({title: t.textContent, start, stop}, now))
        cl.add('ss-match');
    }
    if (stop > now) continue;
    if (!cl.contains('past')) {
      // Find the program for its hasArchive value.
      if (!progs) progs = (ch && epgProgsOf(ch.tvgId, ch)) || [];
      const j = _epgBinarySearch(progs, start);
      const p = j >= 0 && progs[j].start === start ? progs[j] : {start, stop};
      cl.add('past');
      if (ch && progIsCatchup(ch, p, now)) cl.add('catchup');
    } else if (
        cl.contains('catchup') && !progIsCatchup(ch, {start, stop}, now)) {
      cl.remove('catchup');
    }
  }
}

// Runs once a minute. Updates only what is on screen, in place; the full guide
// is rebuilt only when the hour window rolls over.
// The time of the previous minute tick (a hidden app has no ticks)
let _epgLastTickAt = 0;
function epgMinuteTick() {
  const now = Date.now();
  if (currentPlaylistType === 'xtream') xmltvTick();
  if (currentPlaylistType === 'xtream' && epgMode && vodMode === 'live') {
    const HOUR_MS = 3600000;
    // Same window origin as renderEPGGuide (catch-up playlists start days back,
    // not 1 h): with a 1 h lookback here every tick looked like a rollover and
    // panned the guide an hour into the past per minute
    const winStart =
        Math.floor((now - epgPastHours() * HOUR_MS) / HOUR_MS) * HOUR_MS;
    if (_epgSkeletonWinStart && winStart !== _epgSkeletonWinStart) {
      // A new hour: make the time strip and the rows again (1 time).
      // renderEPGGuide moves the pan. Thus, the same time stays in view.
      renderEPGGuide();
    } else {
      updateEPGNowMarker();
      for (const [idx, el] of epgRenderedRows)
        epgTickRowBlocks(el, currentFilteredChannels[idx], now);
      if (!epgFocusT)
        updateEPGBlockFocus();       // the cursor stays on the current time
      scheduleEpgFetchForVisible();  // re-queues rows whose cached EPG passed
                                     // its TTL
    }
    if (currentChannelIndex >= 0 && channels[currentChannelIndex]) {
      const cur = channels[currentChannelIndex];
      // epgNeedsFetch stops a request that is not necessary (for example
      // while its XMLTV list has programs)
      if (cur.tvgId) queueEpgFetch([cur.tvgId], true);
      updateEPGInfoPanel(cur);
    }
    // A row whose XMLTV list stopped in the last minute shows the provider
    // programs
    for (const [idx] of epgRenderedRows) {
      const ch = currentFilteredChannels[idx];
      const x = ch && ch.tvgId ? xmltvProgsOf(ch.tvgId) : null;
      if (x && x.length && x[x.length - 1].stop <= now &&
          x[x.length - 1].stop > _epgLastTickAt)
        onEpgChannelUpdated(ch.tvgId);
    }
    _epgLastTickAt = now;
  } else if (currentPlaylistType === 'm3u') {
    // Refresh the "now" line of visible channel rows in place
    for (const [idx, el] of renderedItems) {
      const ch = currentFilteredChannels[idx];
      const span = el.querySelector('.channel-epg');
      if (!ch || !span) continue;
      // The same call as renderChannelList: the event of this channel
      const p = getCurrentProgramme(ch.tvgId, ch);
      span.textContent = p ?
          (p.title.length > 36 ? p.title.substring(0, 34) + '…' : p.title) :
          '';
    }
    epgM3uTick(now);
  }
  updateNowNext();
  if (livePlayer.active &&
      document.getElementById('vodOsd').classList.contains('visible'))
    updateLiveOsd();
}

/**
 * Loads an Xtream playlist: the cached channel list, else the provider.
 * @param {string} serverUrl
 * @param {string} username
 * @param {string} password
 * @param {string=} epgUrl Optional XMLTV address of the playlist.
 */
async function loadXtreamPlaylist(serverUrl, username, password, epgUrl) {
  if (isLoading) return;
  isLoading = true;
  const base = serverUrl.replace(/\/$/, '');
  const key = _loadKey = 'x:' + base + '|' + username;
  const ctl = _loadAbortController = new AbortController();
  resetLazyEpg();
  xmltvSetSource(epgUrl);
  resetVodState(false);
  epgData.clear();
  epgIdMap.clear();
  setLoadSelectedButtonEnabled(false);
  updateStartStatus('Connecting to Xtream API …', false, false, true, 0);
  showLoading(true, 'Connecting to Xtream API …');

  const u = encodeURIComponent(username);
  const pw = encodeURIComponent(password);

  try {
    const cached = await cacheGet('playlists', key);
    if (_loadKey !== key) return;
    if (cached && Array.isArray(cached.channels) && cached.channels.length) {
      applyXtreamChannels(
          cached.channels, base, username, password, true, cached.tz || '',
          cached.epgOffsetMin);
      _playlistCacheAt = cached.at || 0;
      setTimeout(() => refreshPlaylistInBackground(false), 2500);
      return;
    }
    preloadEngineScript();  // during the download

    // 1. Authenticate (only on a fresh load; a cached list is trusted until the
    // background refresh)
    const authData = await netFetch(
        `${base}/player_api.php?username=${u}&password=${pw}`,
        NET_ANSWER_MS, r => {
          if (!r.ok) throw new Error(`Auth HTTP ${r.status}`);
          return r.json();
        }, ctl.signal);
    if (authData.user_info && authData.user_info.auth === 0)
      throw new Error('Invalid username or password');
    updateStartStatus(
        'Authenticated! Loading categories …', false, false, true, 15);
    const tz = (authData.server_info && authData.server_info.timezone) || 'UTC';

    const state = {};
    const parsed = await xtreamFetchChannels(
        base, username, password,
        (msg, pct) => updateStartStatus(msg, false, false, true, pct), state,
        ctl.signal);
    if (_loadKey !== key) return;
    applyXtreamChannels(parsed, base, username, password, false, tz);
    // A list with no categories is not complete: the next start loads it
    // again. After a failed category request, playlistRefreshTick also loads it
    // again while the app stays open.
    _playlistCacheAt = state.catsFailed ? 0 : Date.now();
    cachePut('playlists', key, {
      at: state.noCats ? 0 : _playlistCacheAt,
      type: 'xtream',
      channels: parsed,
      tz
    });
  } catch (err) {
    if (_loadKey === key) {  // else you deleted the playlist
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
// Categories + live streams from the provider, mapped to the internal channel
// shape in batches. progress(msg, pct) is optional (the start page shows it;
// the background refresh passes null). state.noCats becomes true when the
// provider sent no categories, but the channels have a category.
// state.catsFailed becomes true when also the category request failed. `signal`
// (optional) stops the requests.
async function xtreamFetchChannels(
    base, username, password, progress, state = {}, signal) {
  const u = encodeURIComponent(username), pw = encodeURIComponent(password);
  const note = (msg, pct) => {
    if (progress) progress(msg, pct);
  };
  let catMap = {}, gotCats = false;
  try {
    const cats = await netFetch(
        `${base}/player_api.php?username=${u}&password=${
            pw}&action=get_live_categories`,
        NET_DOWNLOAD_MS, r => r.ok ? r.json() : null, signal);
    gotCats = Array.isArray(cats);
    if (gotCats)
      cats.forEach(c => {
        catMap[String(c.category_id)] = String(c.category_name || '');
      });
  } catch { /* categories are optional */
  }
  note('Loading channel list …', 30);
  const streamsText = await netFetch(
      `${base}/player_api.php?username=${u}&password=${
          pw}&action=get_live_streams`,
      NET_DOWNLOAD_MS, (r, kick) => {
        if (!r.ok) throw new Error(`Streams HTTP ${r.status}`);
        return netText(r, kick);
      }, signal);
  note('Parsing channels …', 55);
  await new Promise(r => setTimeout(r, 0));  // yield before heavy JSON parse
  const streams = JSON.parse(streamsText);
  if (!Array.isArray(streams) || !streams.length)
    throw new Error('No live channels found');
  state.noCats =
      !Object.keys(catMap).length && streams.some(s => s.category_id);
  state.catsFailed = state.noCats && !gotCats;
  const parsed = [];
  const pre = xtreamLiveUrlPrefix(base, username, password);
  const BATCH = 5000;
  for (let i = 0; i < streams.length; i += BATCH) {
    const slice = streams.slice(i, i + BATCH);
    for (const s of slice) {
      const num = parseInt(s.num);
      const archiveDays = String(s.tv_archive) === '1' ?
          (parseInt(s.tv_archive_duration) || 0) :
          0;
      parsed.push({
        // A server can send a number for a name or an id
        name: String(s.name || 'Unknown'),
        tvgId: String(s.epg_channel_id || s.stream_id),
        tvgLogo: String(s.stream_icon || ''),
        group: catMap[String(s.category_id)] || '',
        url: pre + s.stream_id + '.m3u8',
        streamId: s.stream_id,
        num: isNaN(num) ?
            0 :
            num,  // provider channel number (direct entry with the digit keys)
        archive:
            archiveDays,  // catch-up days offered by the provider, 0 = none
      });
    }
    note(
        `Parsed ${parsed.length.toLocaleString()} channels …`,
        Math.min(90, 55 + Math.round((i / streams.length) * 35)));
    await new Promise(r => setTimeout(r, 5));
  }
  return parsed;
}
// Everything after an Xtream channel list is available (parsed fresh or read
// from the cache)
function applyXtreamChannels(
    parsed, base, username, password, fromCache, tz, epgOffsetMin) {
  // The cache key has no password. Thus, make the URLs from the current one.
  const pre = xtreamLiveUrlPrefix(base, username, password);
  for (const ch of parsed) {
    if (ch.streamId != null && ch.streamId !== '')
      ch.url = pre + ch.streamId + '.m3u8';
    // A list from the cache of an earlier version can have numbers
    if (typeof ch.name !== 'string') ch.name = String(ch.name || 'Unknown');
    if (typeof ch.tvgId !== 'string') ch.tvgId = String(ch.tvgId || '');
    if (typeof ch.group !== 'string') ch.group = String(ch.group || '');
  }
  channels = parsed;
  buildChannelIndexMap();
  _xt = {
    base,
    u: encodeURIComponent(username),
    pw: encodeURIComponent(password),
    user: username,
    pass: password,
    tz: tz || ''
  };
  if (typeof epgOffsetMin === 'number') _xt.epgOffsetMin = epgOffsetMin;
  if (!_xt.tz)
    xtreamEnsureServerInfo();  // timeshift start times need the server timezone
  catchup = null;
  epgFocusT = 0;
  _epgFullFetched.clear();
  _epgFullPending.clear();
  resetVodState(true);  // show the Live / Movies / Series switch
  _xtStreamIdByTvgId = new Map();
  for (const ch of parsed)
    if (!_xtStreamIdByTvgId.has(ch.tvgId))
      _xtStreamIdByTvgId.set(ch.tvgId, ch.streamId);
  storageSet('last_m3u_url', '');  // clear M3U cache; Xtream uses its own auth
  updateStartStatus(
      `Loaded ${channels.length.toLocaleString()} channels${
          fromCache ? ' (cached)' : ''}!`,
      false, true, false, 100);
  currentSearchQuery = '';
  searchInput.value = '';
  _activePlaylistKey = 'x:' + base + '|' + username;
  epgOffsetLoad();
  favoritesLoad();
  _m3uSource = null;
  rememberLastPlaylist(_activePlaylistKey);
  currentGroup = initialGroupFor(_activePlaylistKey);
  currentPlaylistType = 'xtream';
  extractGroups();
  validateCurrentGroup();
  startPage.classList.add('hidden');
  mainApp.style.display = 'flex';
  perfMark(`channels-applied(${channels.length}${fromCache ? ',cache' : ''})`);
  enterEPGMode();  // switch to guide layout immediately; programme blocks fill
                   // in as EPG loads
  perfMark('guide-rendered');
  statusArea.innerText = `✅ ${channels.length.toLocaleString()} channels`;
  const key = _activePlaylistKey;  // a different playlist can open meanwhile
  // The first channel starts when the guide is on the screen
  afterPaint(() => {
    preloadEngineScript();
    // In Movies or Series, setVodMode('live') starts the channel
    if (channels.length && _activePlaylistKey === key && vodMode === 'live')
      selectInitialChannel();
  });
  // EPG is fetched lazily per visible row (see "Xtream lazy EPG"): cached
  // entries first, then favorites in the background
  startEpgTick();
  xmltvStart();
  epgRestoreFromCache(key).then(n => {
    perfMark(`epg-cache-restored(${n})`);
    if (_activePlaylistKey === key) setTimeout(prefetchFavoritesEpg, 800);
  });
}

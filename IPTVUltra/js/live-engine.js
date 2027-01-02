/**
 * @fileoverview Live engine (native video, or hls.js or Shaka Player with a
 * rewind buffer), the provider connection limit, and AV sync on rooted TVs.
 */

// ----- Live engine: native <video>, hls.js, or Shaka Player -----
// HLS channels (.m3u8; Xtream live URLs are built that way) can be played
// through hls.js, which feeds the <video> via Media Source Extensions so the
// app owns the buffer: `settings.liveBuffer` minutes behind the playhead are
// kept for rewind, and the same amount is fetched ahead while paused so
// playback resumes where it stopped. Raw MPEG-TS streams go through Shaka
// Player too (live-stream.js), else they stay on the native pipeline, which
// decodes everything but exposes no rewind buffer. Anything hls.js cannot play
// (HEVC or AC-3 inside TS segments, a bad manifest) raises a fatal hls.js error
// and the channel goes back to the native player for the rest of the session
// (`_hlsBroken`). The webOS media service (liveUms) is not used on the hls.js
// path; the codec line comes from the HLS level instead. The setting "Live
// engine" (settings.liveEngine) selects hls.js or Shaka Player for the MSE
// path. Shaka Player has its own MPEG-TS transmuxer, which also reads E-AC-3
// audio. Both engines share the state in `liveEngine`, the relay workarounds,
// and the hand-over to the native pipeline.
const liveEngine = {
  hls: null,
  shaka: null,
  url: '',
  tech: '',
  recovered: false,
  resumeUrl: '',
  fps: 0,
  fpsSamples: [],
  relayWaits: 0,
  placeholder: false,
  // Shaka Player: the measured bitrate and the buffer that fits in memory
  bitrate: 0,
  reach: 0,
  appendBytes: 0,
  appendSpan: 0,
  segments: 0,
  pendingSamples: 0,
  videoTrackId: 0,
  lastReply: '',
  manifestFails: 0,
  engineWait: ''  // the URL that waits for the load of hls.js
};
const _hlsBroken = new Set();
// Measured on the C4 (2026-10-06): a SourceBuffer refuses appends ("full,
// cannot free space") at ~86 MB, i.e. 120 s of 1080p at 6.2 Mbps. Fetching
// ahead is capped below that so the limit is never hit; the minutes setting is
// therefore an upper bound and the real reach depends on the channel's bitrate.
const HLS_BUFFER_BYTES = 70 * 1000 * 1000;
function hlsReachMinutes(bitrate) {
  if (!(bitrate > 0)) return settings.liveBuffer;
  return Math.max(
      1,
      Math.min(
          settings.liveBuffer,
          Math.floor(HLS_BUFFER_BYTES * 8 / bitrate / 60)));
}
function isHlsUrl(url) {
  return /\.m3u8(\?|#|$)/i.test(url || '') ||
      /[?&](type|output)=m3u8/i.test(url || '');
}
// index.html does not load hls.js (620 KB). The browser compiled it at each
// start of the app, also when Shaka Player was the engine. The app loads it
// only when the setting "Live engine" selects hls.js, or when Shaka Player
// is not available.
const HLS_SCRIPT = 'hls.min.js';
let _hlsScript = null;  // the promise of the load
let _hlsScriptFailed = false;
/**
 * Loads hls.js one time.
 * @return {!Promise<boolean>} True when the `Hls` global is available.
 */
function loadHlsScript() {
  if (typeof Hls !== 'undefined') return Promise.resolve(true);
  if (_hlsScript) return _hlsScript;
  _hlsScript = new Promise(resolve => {
                 const el = document.createElement('script');
                 el.src = HLS_SCRIPT;
                 el.onload = () => resolve(typeof Hls !== 'undefined');
                 el.onerror = () => resolve(false);
                 document.head.appendChild(el);
               }).then(ok => {
    if (!ok) {
      _hlsScriptFailed = true;
      diagLog(`hls.js did not load (${HLS_SCRIPT})`);
    }
    return ok;
  });
  return _hlsScript;
}
/**
 * Tells if the settings can use hls.js. Before the load of hls.js, this
 * function examines only the MediaSource API. If hls.js cannot operate after
 * the load, the channel goes to the native pipeline.
 * @return {boolean} True when hls.js can play an HLS channel.
 */
function hlsAvailable() {
  if (!(settings.liveBuffer > 0)) return false;
  if (typeof Hls === 'undefined')
    return !_hlsScriptFailed && typeof MediaSource !== 'undefined';
  return Hls.isSupported();
}
// index.html also does not load Shaka Player (888 KB). In headless Chrome
// with a CPU 6 times slower (2026-11-26), its compile took 430 to 560 ms
// before the first paint, and only 10 % of its code ran at start-up.
const SHAKA_SCRIPT = 'shaka-player.compiled.js';
let _shakaScript = null;  // the promise of the load
let _shakaScriptFailed = false;
/**
 * Loads Shaka Player one time.
 * @return {!Promise<boolean>} True when the `shaka` global is available.
 */
function loadShakaScript() {
  if (typeof shaka !== 'undefined') return Promise.resolve(true);
  if (_shakaScript) return _shakaScript;
  _shakaScript = new Promise(resolve => {
                   const el = document.createElement('script');
                   el.src = SHAKA_SCRIPT;
                   el.onload = () => resolve(typeof shaka !== 'undefined');
                   el.onerror = () => resolve(false);
                   document.head.appendChild(el);
                 }).then(ok => {
    if (!ok) {
      _shakaScriptFailed = true;
      diagLog(`Shaka Player did not load (${SHAKA_SCRIPT})`);
    }
    return ok;
  });
  return _shakaScript;
}
/**
 * Starts the load of the engine that the settings select, before the first
 * channel. Thus, the first channel does not wait for the script.
 */
function preloadEngineScript() {
  const engine = liveMseEngine();
  if (engine === 'hls') loadHlsScript();
  if (engine === 'shaka') loadShakaScript();
}
function liveEngineActive() {
  return !!(liveEngine.hls || liveEngine.shaka);
}
/**
 * Gives the name of the engine that plays the live channel.
 * @return {string} 'hls.js', 'Shaka Player', or 'native'.
 */
function liveEngineName() {
  return liveEngine.shaka ? 'Shaka Player' :
      liveEngine.hls      ? 'hls.js' :
                            'native';
}
/**
 * Tells if the settings can use Shaka Player. Before the load of the script,
 * this function examines only the MediaSource API.
 * @return {boolean} True when Shaka Player can play an HLS channel.
 */
function shakaAvailable() {
  if (!(settings.liveBuffer > 0)) return false;
  if (typeof shaka === 'undefined')
    return !_shakaScriptFailed && typeof MediaSource !== 'undefined';
  return shaka.Player.isBrowserSupported();
}
/**
 * Gives the MSE engine that the settings select for an HLS channel.
 * @return {string} 'shaka', 'hls', or '' when the native pipeline plays.
 */
function liveMseEngine() {
  if (settings.liveEngine === 'shaka' && shakaAvailable()) return 'shaka';
  return hlsAvailable() ? 'hls' : '';
}
// The native pipeline plays HLS with the GStreamer element hlsdemux2. On
// one 4K channel (EC-3 audio, which hls.js cannot play, 2026-10-25),
// hlsdemux2 downloaded 2 segments again and again for 40 s, and the picture
// stopped. The provider also sends each Xtream live channel as 1 continuous
// MPEG-TS stream (.ts), which started in 1.3 s. Thus, a channel that hls.js
// cannot play gets the .ts URL on the native pipeline.
const XTREAM_LIVE_HLS = /(\/live\/[^/?#]+\/[^/?#]+\/\d+)\.m3u8$/;
/**
 * Gives the URL that the native pipeline plays for a live channel.
 * @param {string} url The URL of the channel.
 * @return {string} The .ts URL for an Xtream channel in `_hlsBroken`, else
 *     the URL of the channel.
 */
function nativeLiveUrl(url) {
  return _hlsBroken.has(url) ? url.replace(XTREAM_LIVE_HLS, '$1.ts') : url;
}
// The provider starts a relay when the first viewer connects. The first
// playlist of a cold relay has 1 segment and #EXT-X-ENDLIST (seen on
// some event (PPV) channels, 2026-10-20). hls.js then plays the stream as a
// finished VOD: approximately 11 s, then the state ENDED. Later playlists of
// the same stream are usual live playlists. A live channel does not end, thus
// this playlist loader removes the tag.
//
// When the relay cannot send the stream, the provider answers the playlist
// request with the text "Cannot read /home/nxt/storage/streams/<id>_.m3u8"
// (seen on channels 13980 to 13983, 2026-10-25). This occurs before the relay
// is ready, and also between 2 good playlists. hls.js cannot parse the text,
// and a new start plays the first segment again. Thus, the loader does not give
// the text to hls.js:
// - For the first playlist of a URL, the loader requests the playlist again
//   each HLS_RELAY_WAIT_MS, for a maximum of HLS_RELAY_WAIT_MAX_MS.
// - For a reload, the loader gives the last good playlist. hls.js sees an
//   unchanged playlist and reloads it later.
const HLS_RELAY_NOT_READY = /^\s*Cannot read \S*\.m3u8/;
// The e2e suite sets a shorter time (`let`, not `const`).
let HLS_RELAY_WAIT_MS = 3000;
const HLS_RELAY_WAIT_MAX_MS = 60 * 1000;
const _hlsLastPlaylist = new Map();  // playlist URL -> last good text
let _livePlaylistLoader = null;
function livePlaylistLoader() {
  if (_livePlaylistLoader) return _livePlaylistLoader;
  _livePlaylistLoader = class extends Hls.DefaultConfig.loader {
    load(context, config, callbacks) {
      const onSuccess = callbacks.onSuccess;
      const from = this._relayWaitFrom || Date.now();
      super.load(context, config, Object.assign({}, callbacks, {
        onSuccess: (response, stats, ctx, networkDetails) => {
          const text = response.data;
          if (typeof text === 'string' && HLS_RELAY_NOT_READY.test(text)) {
            const last = _hlsLastPlaylist.get(context.url);
            if (last) {
              response.data = last;
            } else if (Date.now() - from < HLS_RELAY_WAIT_MAX_MS) {
              if (!this._relayWaitFrom) {
                liveEngine.relayWaits++;
                diagLog('hls.js waits for the relay of the provider');
              }
              this._relayWaitFrom = from;
              this._relayTimer = setTimeout(() => {
                this._relayTimer = null;
                // A loader accepts only 1 load: start with new statistics
                this.stats = new this.stats.constructor();
                this.load(context, config, callbacks);
              }, HLS_RELAY_WAIT_MS);
              return;
            }
          } else if (typeof text === 'string') {
            response.data = text.replace(/^#EXT-X-ENDLIST[ \t]*\r?$/gm, '');
            if (/^\s*#EXTM3U/.test(text)) {
              _hlsLastPlaylist.set(context.url, response.data);
              // Not for an audio or a subtitle playlist
              if (context.type === 'manifest' || context.type === 'level') {
                notePlaceholderPlaylist(text);
              }
            }
          }
          this._relayWaitFrom = 0;
          onSuccess(response, stats, ctx, networkDetails);
        }
      }));
    }
    abort() {
      clearTimeout(this._relayTimer);
      this._relayTimer = null;
      super.abort();
    }
    destroy() {
      clearTimeout(this._relayTimer);
      this._relayTimer = null;
      super.destroy();
    }
  };
  return _livePlaylistLoader;
}
// For an event that is finished or did not start, the provider sends a 15 s
// black placeholder (".../video/black.ts") with #EXT-X-ENDLIST (seen on the
// "ENDED" event (PPV) channels, 2026-10-25). The app then tells why
// the picture is black.
const HLS_PLACEHOLDER_SEGMENT = /(^|\/)black\.ts(\?|#|$)/;
/**
 * Tells the user when a live playlist has only placeholder segments.
 * @param {string} text The playlist text.
 */
function notePlaceholderPlaylist(text) {
  const segs = text.split(/\r?\n/).filter(l => l && l[0] !== '#');
  const placeholder =
      segs.length > 0 && segs.every(l => HLS_PLACEHOLDER_SEGMENT.test(l));
  if (placeholder === liveEngine.placeholder) return;
  liveEngine.placeholder = placeholder;
  if (!placeholder) {
    hideLiveNotice();
    return;
  }
  const t = 'The event of this channel is not on the air';
  statusArea.innerText = `⚠️ ${t}`;
  showLiveNotice(
      'No broadcast',
      'The provider sends a black picture until the event starts.');
  diagLog('The provider sends a placeholder (black.ts) for this channel');
}
// A message in the video frame about the playing channel. It stays until the
// source changes: liveEngineDestroy() removes it.
/**
 * Shows a message in the video frame.
 * @param {string} title The title.
 * @param {string} text The text below the title.
 */
function showLiveNotice(title, text) {
  const el = document.getElementById('liveNotice');
  if (!el) return;
  el.querySelector('.live-notice-title').textContent = title;
  el.querySelector('.live-notice-text').textContent = text;
  placeLiveNotice();
  el.classList.remove('hidden');
}
function hideLiveNotice() {
  const el = document.getElementById('liveNotice');
  if (el) el.classList.add('hidden');
}
// Puts the message on the element that shows the video: the live player, or
// the slot of the <video> (the channel list or the guide).
function placeLiveNotice() {
  const el = document.getElementById('liveNotice');
  if (!el) return;
  const host = livePlayer.active ? document.getElementById('vodPlayer') :
                                   videoPlayer.parentNode;
  if (host && el.parentNode !== host) host.appendChild(el);
  queueLiveCaptions(true);  // the caption layer goes to the same element
}
// ── Shaka Player: playlist filter
// A response filter does the work of livePlaylistLoader() for Shaka Player:
// it removes #EXT-X-ENDLIST and #EXT-X-PLAYLIST-TYPE (a live channel does not
// end), waits for a cold relay, gives the last good playlist on a reload, and
// finds a relay restart. Shaka Player gives no error for a relay restart, thus
// the filter compares the MEDIA-SEQUENCE and the first segment with the
// previous playlist of the same URL.
const _shakaSeq = new Map();  // playlist URL -> {seq, first}
// The URLs of the audio and subtitle playlists in the multivariant playlist.
// Only the video playlist can tell that the provider sends a placeholder.
const _shakaRenditions = new Set();
/**
 * Keeps the URLs of the audio and subtitle playlists of a multivariant
 * playlist.
 * @param {!Array<string>} bases The URLs of the multivariant playlist.
 * @param {string} text The playlist text.
 */
function noteShakaRenditions(bases, text) {
  const re = /^#EXT-X-MEDIA:(.*)$/gm;
  let m;
  while ((m = re.exec(text))) {
    if (!/(^|,)TYPE=(AUDIO|SUBTITLES)(,|$)/.test(m[1])) continue;
    const u = /(^|,)URI="([^"]*)"/.exec(m[1]);
    if (!u) continue;
    for (const base of bases) {
      try {
        _shakaRenditions.add(new URL(u[2], base).href);
      } catch (_) { /* not a valid URL */
      }
    }
  }
}
// A query parameter that is a token: a token can change on each request.
const _RE_TOKEN_PARAM =
    /^(token|tok|auth|sig|signature|hash|md5|key|expires?|exp|st|e|t)$/i;
/**
 * Gives a segment URL with no token parameters. A short parameter that is not
 * a token stays. Use this only when the query is the name of the segment
 * (`/seg.ts?n=7`, see `playlistRestarted`). A value of 16 or more characters
 * is a token.
 * @param {string} url The segment URL.
 * @return {string}
 */
function segmentKey(url) {
  const h = url.indexOf('#');
  if (h >= 0) url = url.slice(0, h);
  const q = url.indexOf('?');
  if (q < 0) return url;
  const keep = url.slice(q + 1).split('&').filter(p => {
    const eq = p.indexOf('=');
    const name = eq < 0 ? p : p.slice(0, eq);
    const value = eq < 0 ? '' : p.slice(eq + 1);
    return p && !_RE_TOKEN_PARAM.test(name) && value.length < 16;
  });
  return url.slice(0, q) + (keep.length ? '?' + keep.join('&') : '');
}
/**
 * Tells if a media playlist starts again (a relay restart).
 * @param {string} uri The playlist URL.
 * @param {string} text The playlist text.
 * @return {boolean} True when the sequence went back, or the same sequence
 *     has a different first segment.
 */
function playlistRestarted(uri, text) {
  const m = /^#EXT-X-MEDIA-SEQUENCE:(\d+)/m.exec(text);
  const segs =
      text.split(/\r?\n/).map(l => l.trim()).filter(l => l && l[0] !== '#');
  // A query can have a token or a time that changes on each refresh. Thus,
  // compare the paths with no query. Only when all segments (2 or more) have
  // the same path, the query is the name of the segment.
  const path = u => u.replace(/[?#].*$/, '');
  const queryName =
      segs.length > 1 && segs.every(u => path(u) === path(segs[0]));
  const first = !segs.length ? '' :
      queryName              ? segmentKey(segs[0]) :
                               path(segs[0]);
  if (!m || !first) return false;
  const seq = +m[1], prev = _shakaSeq.get(uri);
  _shakaSeq.set(uri, {seq, first});
  return !!prev &&
      (seq < prev.seq || (seq === prev.seq && first !== prev.first));
}
/**
 * Makes the playlist response filter of the Shaka Player. The player stays the
 * same for each channel, thus the filter reads the URL from the load that
 * plays (`_shakaLoad`), and it stops when a different load starts.
 * @param {!Object} player The Shaka Player.
 * @return {function(number, !Object): (Promise|undefined)} The filter.
 */
function shakaResponseFilter(player) {
  const RT = shaka.net.NetworkingEngine.RequestType;
  const SU = shaka.util.StringUtils;
  return async (type, response) => {
    const load = _shakaLoad;
    if (type !== RT.MANIFEST || !load || liveEngine.shaka !== player) return;
    if (load.stream) return;  // the app made this playlist
    // A request of this filter: the filter does not examine it 2 times
    if (response.originalRequest && response.originalRequest.iptvRaw) return;
    const url = load.url;
    const uri = response.uri || url;
    let text = SU.fromUTF8(response.data);
    if (HLS_RELAY_NOT_READY.test(text)) {
      const last = _hlsLastPlaylist.get(uri);
      if (last) {
        response.data = SU.toUTF8(last);
        return;
      }
      liveEngine.relayWaits++;
      diagLog('Shaka Player waits for the relay of the provider');
      const from = Date.now();
      while (Date.now() - from < HLS_RELAY_WAIT_MAX_MS) {
        await new Promise(r => setTimeout(r, HLS_RELAY_WAIT_MS));
        if (_shakaLoad !== load) return;
        const req = shaka.net.NetworkingEngine.makeRequest(
            [uri], player.getConfiguration().manifest.retryParameters);
        // The response of this request goes through this filter too. The
        // filter does not examine a request with this mark. The response keeps
        // the request object (originalRequest), also after a redirect.
        req.iptvRaw = true;
        let r = null;
        try {
          r = await player.getNetworkingEngine().request(type, req).promise;
        } catch (_) {
          continue;
        }
        text = SU.fromUTF8(r.data);
        if (!HLS_RELAY_NOT_READY.test(text)) {
          response.data = r.data;
          break;
        }
      }
      if (_shakaLoad !== load) return;
      if (HLS_RELAY_NOT_READY.test(text)) {
        // Shaka Player reports the text as a bad playlist
        liveEngine.lastReply = text.replace(/\s+/g, ' ').trim().slice(0, 160);
        return;
      }
    }
    if (!/^\s*#EXTM3U/.test(text)) {
      liveEngine.lastReply = text.replace(/\s+/g, ' ').trim().slice(0, 160);
      return;
    }
    const media = /^#EXTINF/m.test(text);
    if (!media) {
      noteShakaRenditions([uri, response.originalUri || uri], text);
    }
    // Not for an audio or a subtitle playlist (the same as hls.js)
    const video = media && !_shakaRenditions.has(uri) &&
        !_shakaRenditions.has(response.originalUri || uri);
    // The playlist of a catch-up (the provider archive) has an end
    const archive = !!catchup && catchup.url === url;
    const seqBefore = _shakaSeq.get(uri);
    if (media && !archive && playlistRestarted(uri, text)) {
      // A paused channel with a picture stays (the same as
      // shakaManifestFailed): Shaka Player gets the last good playlist, and the
      // restart occurs at the first refresh after you resume.
      const last = _hlsLastPlaylist.get(uri);
      if (last && videoPlayer.paused && videoPlayer.readyState >= 2) {
        _shakaSeq.set(uri, seqBefore);
        response.data = SU.toUTF8(last);
        return;
      }
      if (hlsRelayRestart(url)) return;
    }
    const clean = archive ?
        text :
        text.replace(/^#EXT-X-(ENDLIST|PLAYLIST-TYPE:[A-Z]*)[ \t]*\r?$/gm, '');
    response.data = SU.toUTF8(clean);
    _hlsLastPlaylist.set(uri, clean);
    liveEngine.manifestFails = 0;
    if (video) notePlaceholderPlaylist(text);
  };
}
// A cold relay can also restart. Its next playlist then starts again at
// MEDIA-SEQUENCE 0 with a different segment (seen on one
// event (PPV) channel, 2026-10-25). hls.js cannot merge it ("media sequence
// mismatch") and stops with a fatal level parsing error. A new hls.js on the
// same URL reads the new playlist. HLS_RELAY_RESTARTS limits the restarts of 1
// URL in HLS_RELAY_WINDOW_MS. Then the usual hand-over to the native player
// occurs.
const HLS_RELAY_RESTARTS = 5;
const HLS_RELAY_WINDOW_MS = 120 * 1000;
const _hlsRelayRestart = {
  url: '',
  n: 0,
  at: 0
};
/**
 * Starts hls.js again on the playing live channel after its relay restarted.
 * @param {string} url The URL of the channel.
 * @return {boolean} True when hls.js started again.
 */
function hlsRelayRestart(url) {
  if (!(vodMode === 'live' && !vodPlay.active && currentChannelIndex >= 0 &&
        channels[currentChannelIndex].url === url)) {
    return false;
  }
  const r = _hlsRelayRestart, now = Date.now();
  if (r.url !== url || now - r.at > HLS_RELAY_WINDOW_MS) {
    r.url = url;
    r.n = 0;
    r.at = now;
  }
  if (r.n >= HLS_RELAY_RESTARTS) return false;
  r.n++;
  diagLog(`${liveEngineName()} restarted after a relay restart (${r.n}/${
      HLS_RELAY_RESTARTS})`);
  loadLiveSource(url);
  videoPlayer.play().catch(() => {});
  return true;
}
// Shaka Player detaches itself asynchronously, and at the end it removes the
// src attribute of the <video>. Thus, the next source waits for the detach.
// The detaches make a chain: a slow detach can end after a fast one, and then
// it would remove the source of the next channel.
let _shakaTeardown = null;
/**
 * Stops the live engine.
 * @param {boolean=} keepShaka True when the next source is a Shaka Player
 *     load: the player stays attached, and its next load replaces the
 *     channel.
 */
function liveEngineDestroy(keepShaka = false) {
  if (liveEngine.hls) {
    try {
      liveEngine.hls.destroy();
    } catch (_) { /* already gone */
    }
    liveEngine.hls = null;
  }
  if (liveEngine.shaka) {
    const p = liveEngine.shaka;
    liveEngine.shaka = null;
    if (!keepShaka) {
      const prev = _shakaTeardown || Promise.resolve();
      const t = prev.then(() => p.detach()).catch(() => {}).then(() => {
        if (_shakaTeardown === t) _shakaTeardown = null;
      });
      _shakaTeardown = t;
    }
  }
  _shakaLoad = null;
  stopShakaLoading();
  tsStop();
  shakaReleaseRequests();
  liveEngine.engineWait = '';
  liveEngine.nativeWait = '';
  liveEngine.url = '';
  liveEngine.tech = '';
  liveEngine.placeholder = false;
  if (!catchupAtEdge()) hideLiveNotice();
}
/**
 * Runs a function when no Shaka Player destroy is pending.
 * @param {function()} fn The function.
 */
function afterLiveTeardown(fn) {
  if (_shakaTeardown)
    _shakaTeardown.then(fn);
  else
    fn();
}
/**
 * Points the live <video> at a URL on the native pipeline.
 * @param {string} url The URL.
 */
function setNativeSrc(url) {
  liveEngine.nativeWait = url;
  afterLiveTeardown(() => {
    // A different source (an engine, VOD, the start page) took the element
    // meanwhile: liveEngineDestroy() cleared the URL
    if (liveEngine.nativeWait !== url || liveEngineActive()) return;
    liveEngine.nativeWait = '';
    videoPlayer.src = url;
    videoPlayer.load();
  });
}
/**
 * Gives the playing channel to the native pipeline after a fatal engine
 * error. Its own error handler and reload budget take over from here.
 * @param {string} url The URL of the channel.
 * @param {boolean=} hlsWorks See catchupHlsFailed.
 */
function liveHandToNative(url, hlsWorks = false) {
  if (catchup && catchup.url === url) {
    catchupHlsFailed(url, hlsWorks);
    return;
  }
  if (vodMode === 'live' && !vodPlay.active && currentChannelIndex >= 0 &&
      channels[currentChannelIndex].url === url) {
    umsNoteCurrentId();
    setNativeSrc(nativeLiveUrl(url));
    liveUmsRefresh();
    videoPlayer.play().catch(() => {});
  }
}
// The tracks that you selected in the tracks menu, for the URL that plays. An
// automatic reload loads the same URL again, and it must keep the selection. A
// value is undefined with no selection, and null for "Off".
const _livePick = {
  url: '',
  sub: undefined,
  audio: undefined
};
/**
 * Tells if Shaka Player can play a URL that is not HLS: a .ts channel or a .ts
 * archive.
 * @param {string} url
 * @return {boolean}
 */
function tsOnlyPlays(url) {
  if (liveMseEngine() !== 'shaka') return false;
  return catchup && catchup.url === url ? catchupTsPlays(url) :
                                          tsLiveUrl(url) === url;
}
// Point the live <video> at a channel URL through whichever engine fits.
// Returns true when an MSE engine took it. A cause (for example 'watchdog')
// goes to the diagnostics log, so that each unusual start tells why it
// occurred.
function loadLiveSource(url, cause = '') {
  if (_livePick.url !== url) {
    _livePick.url = url;
    _livePick.sub = undefined;
    _livePick.audio = undefined;
  }
  _lastStreamOpenAt = Date.now();
  _shakaRecovers = [];
  _capSentenceEnd = true;  // the first caption of a source starts a sentence
  clearLiveCaptions();
  if (cause) {
    const ch = channels[currentChannelIndex];
    diagLog(`Live start (${cause}): ${ch ? ch.name.slice(0, 60) : url}`);
  }
  const engine = _hlsBroken.has(url) ? '' :
      isHlsUrl(url)                  ? liveMseEngine() :
      tsOnlyPlays(url)               ? 'shaka' :
                                       '';
  // An attached Shaka Player keeps its MediaSource for the next load
  const reuse = engine === 'shaka' && !!_shakaPlayer && !_shakaTeardown &&
      _shakaPlayer.getMediaElement() === videoPlayer;
  liveEngineDestroy(engine === 'shaka');
  const c = catchup && catchup.url === url ? catchup : null;
  if (!engine) {
    setNativeSrc(c ? catchupNativeUrl(c) : nativeLiveUrl(url));
    return false;
  }
  if (c) c.base = null;
  liveEngine.url = url;
  liveEngine.tech = '';
  liveEngine.recovered = false;
  liveEngine.resumeUrl = '';
  liveEngine.fps = 0;
  liveEngine.fpsSamples = [];
  liveEngine.relayWaits = 0;
  liveEngine.placeholder = false;
  liveEngine.bitrate = 0;
  liveEngine.reach = settings.liveBuffer;
  liveEngine.appendBytes = 0;
  liveEngine.appendSpan = 0;
  liveEngine.segments = 0;
  liveEngine.pendingSamples = 0;
  liveEngine.videoTrackId = 0;
  liveEngine.lastReply = '';
  liveEngine.manifestFails = 0;
  _hlsLastPlaylist.clear();  // a new start must not get an old playlist
  _shakaSeq.clear();
  _shakaRenditions.clear();
  liveEngine.subManual = false;
  liveEngine.audioManual = false;
  // The engine attaches its MediaSource
  if (!reuse) videoPlayer.removeAttribute('src');
  const loaded = engine === 'shaka' ? typeof shaka !== 'undefined' :
                                      typeof Hls !== 'undefined';
  if (!loaded) {
    // The first channel of an engine waits for its script. A different
    // source clears liveEngine.engineWait (liveEngineDestroy).
    liveEngine.engineWait = url;
    // Stop the previous source immediately. The provider account has 1
    // connection.
    afterLiveTeardown(() => {
      if (liveEngine.engineWait === url) videoPlayer.load();
    });
    const load = engine === 'shaka' ? loadShakaScript() : loadHlsScript();
    load.then(ok => {
      if (liveEngine.engineWait !== url) return;
      liveEngine.engineWait = '';
      // The settings can change during the load (buffer Off). If Shaka
      // Player did not load, hls.js can play the channel.
      const now = liveMseEngine();
      if (ok && now === engine)
        startEngineSource(engine, url);
      else if (now && now !== engine && isHlsUrl(url))
        loadLiveSource(url);
      else
        liveHandToNative(url);
    });
    return true;
  }
  startEngineSource(engine, url);
  return true;
}
/**
 * Starts the engine on a live URL. The script of the engine must be loaded.
 * @param {string} engine 'shaka' or 'hls'.
 * @param {string} url The URL of the channel.
 */
function startEngineSource(engine, url) {
  if (engine === 'shaka')
    loadShakaSource(url);
  else
    loadHlsSource(url);
}
/**
 * Starts hls.js on a live URL. `Hls` must be loaded.
 * @param {string} url The URL of the channel.
 */
function loadHlsSource(url) {
  const secs = settings.liveBuffer * 60;
  const hls = new Hls({
    backBufferLength: secs,  // keep this much behind the playhead for rewind
    maxBufferLength: secs,   // and fetch this far ahead, so a pause can be
                             // resumed from the buffer
    maxMaxBufferLength: secs * 2,
    maxBufferSize: HLS_BUFFER_BYTES,  // bytes ahead of the playhead; below the
                                      // TV's ~86 MB SourceBuffer quota
    liveSyncDurationCount: 3,
    liveMaxLatencyDurationCount:
        Infinity,  // never force the playhead back to the live edge
    lowLatencyMode: false,
    enableWorker: true,
    capLevelToPlayerSize: false,
    manifestLoadingMaxRetry: 2,
    fragLoadingMaxRetry: 4,
    pLoader: livePlaylistLoader(),  // a live playlist never ends
    // The provider can keep a playlist request open for approximately 10 s
    playlistLoadPolicy: {
      default: {
        maxTimeToFirstByteMs: 20000,
        maxLoadTimeMs: 30000,
        timeoutRetry: {maxNumRetry: 2, retryDelayMs: 0, maxRetryDelayMs: 0},
        errorRetry: {maxNumRetry: 2, retryDelayMs: 1000, maxRetryDelayMs: 8000}
      }
    },
  });
  liveEngine.hls = hls;
  hls.on(Hls.Events.ERROR, (_, data) => onHlsError(url, data));
  // hls.js selects its own subtitle track immediately after this event. Thus,
  // the selection of the app comes after it.
  hls.on(
      Hls.Events.SUBTITLE_TRACKS_UPDATED,
      () => setTimeout(applyHlsTrackPrefs, 0));
  hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, applyHlsTrackPrefs);
  hls.on(Hls.Events.MANIFEST_PARSED, liveTechFromHls);
  hls.on(Hls.Events.LEVEL_SWITCHED, liveTechFromHls);
  hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, liveTechFromHls);
  hls.on(Hls.Events.BUFFER_APPENDING, (_, d) => hlsFpsFromAppend(hls, d));
  afterLiveTeardown(() => {
    if (liveEngine.hls !== hls) return;
    hls.loadSource(url);
    hls.attachMedia(videoPlayer);
  });
}
// ── Shaka Player
// The retry parameters of Shaka Player. They have the same values as the
// hls.js policies: the provider can keep a playlist request open for
// approximately 10 s.
const SHAKA_RETRY = {
  timeout: 30000,
  stallTimeout: 20000,
  connectionTimeout: 20000,
  maxAttempts: 3,
  baseDelay: 1000,
  backoffFactor: 2,
  fuzzFactor: 0.5
};
// The download speed that Shaka Player measured, in bits per second. Shaka
// Player starts each channel with an estimate of 1 Mbps. With a playlist of
// more than 1 quality, it downloaded a segment of a low quality, measured the
// speed, and downloaded the same segment again in a better quality before the
// picture came. Thus, each channel starts with the last measured speed. The
// value stays for the first channel of the next start of the app.
const SHAKA_SPEED_KEY = 'iptv_shaka_speed';
let _shakaSpeed = +loadJson(SHAKA_SPEED_KEY, 0) || 0;
/**
 * Keeps the download speed that Shaka Player measured.
 * @param {!Object} player The Shaka Player.
 */
function noteShakaSpeed(player) {
  let bps = 0;
  try {
    bps = Math.round(player.getStats().estimatedBandwidth);
  } catch (_) { /* not loaded */
  }
  if (!(bps > 0) || !isFinite(bps)) return;
  // Before the first measurement, the statistics give the start value
  const net = navigator.connection;
  if (bps === player.getConfiguration().abr.defaultBandwidthEstimate ||
      (net && bps === net.downlink * 1e6))
    return;
  // A small change is not important, and each write uses the TV storage
  if (_shakaSpeed && Math.abs(bps - _shakaSpeed) < _shakaSpeed * 0.2) return;
  _shakaSpeed = bps;
  saveJson(SHAKA_SPEED_KEY, bps);
}
/**
 * Gives the configuration of a Shaka Player for a live channel.
 * @param {number} secs The buffer ahead of and behind the playhead, in
 *     seconds.
 * @param {boolean=} archive True for a catch-up.
 * @param {boolean=} stream True for a continuous stream.
 * @return {!Object} The configuration.
 */
function shakaConfig(secs, archive = false, stream = false) {
  return {
    abr: _shakaSpeed > 0 ?
        {defaultBandwidthEstimate: _shakaSpeed, useNetworkInformation: false} :
        {},
    streaming: {
      bufferingGoal: secs,  // fetch this far ahead, so a pause can be resumed
                            // from the buffer
      bufferBehind: secs,   // keep this much behind the playhead for rewind
      // The segments of a continuous stream are in memory, thus the picture
      // does not wait for 2 s of media. After the start, the goal is 2 s (see
      // shakaOnSegment).
      rebufferingGoal: stream ? TS_START_BUFFER_SECS : SHAKA_REBUFFER_SECS,
      // The wait before the next look for a new segment
      updateIntervalSeconds: stream ? 0.25 : 1,
      // With the default (2 s), Shaka Player also downloads the segment before
      // the start position. A live channel starts at the start of a segment,
      // thus it does not use that segment. A seek in a catch-up can use it.
      inaccurateManifestTolerance: archive && !stream ? 2 : 0,
      retryParameters: Object.assign({}, SHAKA_RETRY, {maxAttempts: 4}),
      lowLatencyMode: false,
      // After a decode error, Shaka Player gets the media at the playhead
      // again. An archive does not have it in memory: the app opens the archive
      // again.
      allowMediaSourceRecoveries: !(archive && stream),
      segmentPrefetchLimit: 0
    },
    manifest: {
      updatePeriod: -1,  // the time between 2 segments
      // The playlist of a continuous stream waits for the next segment: no
      // limit for the time (a long pause, or a new connection)
      retryParameters: stream ?
          Object.assign(
              {}, SHAKA_RETRY,
              {timeout: 0, stallTimeout: 0, connectionTimeout: 0}) :
          SHAKA_RETRY,
      // The seek range of a live stream is the playlist window. The buffer
      // behind the playhead must stay seekable, and the playhead must not go
      // back to the live edge by itself.
      // All the media of an archive stays available: its download is far ahead
      // of the playhead.
      availabilityWindowOverride: archive && stream ? Infinity : secs * 2,
      // The multivariant playlist of a continuous stream has no CODECS. With
      // no guess, Shaka Player reads the codecs in the segment.
      hls: {
        liveSegmentsDelay: archive && stream ? 1 : 3,
        disableCodecGuessing: stream
      }
    }
  };
}
// The media that is necessary to start, and to continue after a stall (s)
const SHAKA_REBUFFER_SECS = 2;
const TS_START_BUFFER_SECS = 0.5;
let _shakaPolyfilled = false;
// The text displayer of Shaka Player. Shaka Player 5 has no public method for
// the text visibility, and selectTextTrack alone left a caption track
// "hidden" with no cues (seen on the C4, 2026-11-08, also with 3.16.0). With
// the visibility on before the selection, the track was active, and cues
// came. Thus, the app makes the displayer, and shakaSelectText sets the
// visibility.
let _shakaText = null;
/**
 * Selects a text track of Shaka Player, and shows or hides the text.
 * @param {!Object} p The player.
 * @param {?Object} track The track, or null for no text.
 */
function shakaSelectText(p, track) {
  try {
    if (_shakaText && typeof _shakaText.setTextVisibility === 'function')
      _shakaText.setTextVisibility(!!track);
  } catch (_) { /* the displayer is not ready */
  }
  p.selectTextTrack(track);
}
// The app has 1 Shaka Player. A channel change calls load() again on the same
// player: the player keeps its MediaSource, and the change does not wait for a
// destroy. The player is detached when a different source takes the <video>
// (the native pipeline, hls.js, or VOD).
let _shakaPlayer = null;
// The load that plays ({url, uri, stream, n}). `uri` is the URL that Shaka
// Player gets: the URL of the channel, or the playlist of a continuous stream.
// The response filter compares it after each wait, because the player is the
// same for each channel.
let _shakaLoad = null;
let _shakaLoads = 0;
// A new load of Shaka Player waits until the previous load stops, and Shaka
// Player does not stop the download of that load. Thus, a channel change
// during the start of a channel waited for the end of a segment that no
// channel used. The app stops the requests of a load that it does not need:
// they fail, and then the load fails.
let _shakaLoading = null;   // the load that did not complete
let _shakaStopping = null;  // the load that the app stops
const _shakaRequests = new Set();  // functions that stop the requests
/**
 * Puts the HTTP requests of Shaka Player through the app, so that the app can
 * stop them.
 */
function trackShakaRequests() {
  const net = shaka.net, engine = net.NetworkingEngine;
  const E = shaka.util.Error;
  const send = net.HttpFetchPlugin.isSupported() ? net.HttpFetchPlugin.parse :
                                                   net.HttpXHRPlugin.parse;
  // An error with no retry. OPERATION_ABORTED is not usable: the HLS parser
  // ignores it, and the load does not end.
  const stopped = () => new E(
      E.Severity.CRITICAL, E.Category.NETWORK, E.Code.HTTP_ERROR, '', null,
      engine.RequestType.MANIFEST);
  const track = send => (uri, ...args) => {
    // The first request of the next load: the previous load ended
    if (_shakaStopping && _shakaLoad && uri === _shakaLoad.uri)
      _shakaStopping = null;
    if (_shakaStopping)
      return shaka.util.AbortableOperation.failed(stopped());
    const op = send(uri, ...args);
    let stop = null;
    const promise = new Promise((resolve, reject) => {
      stop = () => {
        reject(stopped());
        op.abort();
      };
      op.promise.then(resolve, reject);
    });
    const done = () => _shakaRequests.delete(stop);
    _shakaRequests.add(stop);
    promise.then(done, done);
    return new shaka.util.AbortableOperation(promise, () => op.abort());
  };
  for (const scheme of ['http', 'https'])
    engine.registerScheme(
        scheme, track(send), engine.PluginPriority.APPLICATION, true);
  engine.registerScheme(
      TS_SCHEME, track(tsSchemeRequest), engine.PluginPriority.APPLICATION,
      true);
}
/**
 * Stops the requests of a load that did not complete. After the load, Shaka
 * Player stops its requests without help.
 */
function stopShakaLoading() {
  if (!_shakaLoading) return;
  _shakaStopping = _shakaLoading;
  _shakaLoading = null;
  for (const stop of [..._shakaRequests]) stop();
}
/**
 * Gives the Shaka Player of the app, and makes it the first time.
 * @return {!Object} The Shaka Player.
 */
function shakaPlayer() {
  if (_shakaPlayer) return _shakaPlayer;
  if (!_shakaPolyfilled) {
    _shakaPolyfilled = true;
    try {
      shaka.polyfill.installAll();
    } catch (_) { /* the polyfills are optional */
    }
    trackShakaRequests();
  }
  const player = new shaka.Player();
  try {
    player.configure(
        'textDisplayFactory',
        p => (_shakaText = new shaka.text.NativeTextDisplayer(p)));
  } catch (_) { /* the default displayer stays */
  }
  player.addEventListener('mediasourcerecovered', shakaRecovered);
  player.addEventListener('error', e => {
    // Not an error of a load that the app stops: the URL is the next one
    if (liveEngine.shaka === player && !_shakaStopping)
      onShakaError(liveEngine.url, e.detail);
  });
  player.addEventListener('trackschanged', applyShakaTrackPrefs);
  player.addEventListener('audiotrackschanged', applyShakaTrackPrefs);
  player.addEventListener('loaded', liveTechFromShaka);
  player.addEventListener('variantchanged', liveTechFromShaka);
  player.addEventListener('adaptation', liveTechFromShaka);
  player.addEventListener('bufferappending', e => shakaOnAppend(player, e));
  player.addEventListener('segmentappended', e => shakaOnSegment(player, e));
  const net = player.getNetworkingEngine();
  net.registerRequestFilter(shakaRequestFilter);
  net.registerResponseFilter(shakaResponseFilter(player));
  _shakaPlayer = player;
  return player;
}
// A channel change that stops the start of a different channel waits for this
// time. Thus, a user who pushes CH+ many times opens only the first and the
// last stream: the provider counts each stream for approximately 15 s, and an
// account can have only 1 connection.
const QUICK_ZAP_MS = 300;
let _shakaQuickAt = 0;
let _tsToHls = false;  // true while tsStreamFailed loads the channel as HLS
/**
 * Starts the Shaka Player on a live channel or on a catch-up. `loadLiveSource`
 * has reset the state of `liveEngine` before the call.
 * @param {string} url The URL of the channel.
 */
function loadShakaSource(url) {
  const player = shakaPlayer();
  const archive = !!catchup && catchup.url === url;
  if (!isHlsUrl(url) && !tsOnlyPlays(url)) {
    // The settings changed during the load of the script
    liveEngineDestroy();
    liveHandToNative(url);
    return;
  }
  const onFail = (s, reason, refused) => {
    if (_tsStream === s) tsStreamFailed(url, reason, refused);
  };
  const canWait = secs =>
      videoPlayer.paused || stallBufferedEnd() - videoPlayer.currentTime > secs;
  const tsUrl = archive ? '' : tsLiveUrl(url);
  const stream = tsUrl          ? new TsLiveStream(tsUrl, onFail, canWait) :
      archive && !isHlsUrl(url) ? catchupTsStream(url, onFail, canWait) :
                                  null;
  if (tsUrl === url) stream.raw = true;
  const load =
      {url, uri: stream ? stream.playlistUrl : url, stream, n: ++_shakaLoads};
  // Not for the change of 1 channel from its continuous stream to HLS
  const quick = !_tsToHls &&
      (!!_shakaStopping || Date.now() - _shakaQuickAt < QUICK_ZAP_MS);
  if (quick) _shakaQuickAt = Date.now();
  liveEngine.shaka = player;
  _shakaLoad = load;
  _tsStream = stream;
  // The download starts while Shaka Player stops the previous channel
  if (stream && !quick) stream.start();
  player.configure(shakaConfig(settings.liveBuffer * 60, archive, !!stream));
  // A catch-up starts at its position in the programme. The download of a .ts
  // archive starts at that position, and its media time is 0.
  const start = archive && stream ? 0 :
      archive && catchup.seekTo   ? catchup.seekTo :
                                    null;
  afterLiveTeardown(() => {
    if (_shakaLoad !== load) return;
    const ready = player.getMediaElement() === videoPlayer ?
        Promise.resolve() :
        player.attach(videoPlayer);
    ready
        .then(
            () => quick ? new Promise(r => setTimeout(r, QUICK_ZAP_MS)) : null)
        .then(() => {
          if (_shakaLoad !== load) return null;
          _shakaLoading = load;
          if (!stream) return player.load(url, start);
          stream.start();
          return player.load(load.uri, start, 'application/x-mpegurl')
              .then(() => {
                // Shaka Player waits for the length of 1 segment before it
                // gets the next playlist. A new period starts a request
                // immediately, and the playlist waits for the next segment.
                if (_shakaLoad !== load) return;
                player.configure({manifest: {updatePeriod: 0.2}});
                if (archive) tsArchiveLoaded(player);
              });
        })
        .catch(e => {
          if (_shakaLoad === load) onShakaError(url, e);
        })
        .then(() => {
          if (_shakaLoading === load) _shakaLoading = null;
          if (_shakaStopping === load) _shakaStopping = null;
        });
  });
}
/**
 * Opens the full length of a .ts archive for seeks. Shaka Player uses a clock
 * for the end of a live playlist, but an archive comes faster than real time:
 * with a clock that is 1 day ahead, the end is the last segment.
 * @param {!Object} player The Shaka Player.
 */
function tsArchiveLoaded(player) {
  const s = catchupStream();
  if (!s) return;
  s.loaded();
  // A seek during the load stays
  if (!catchup.waits) catchup.moveTo = -1;
  try {
    player.getManifest().presentationTimeline.setClockOffset(86400 * 1000);
  } catch (_) { /* a seek goes only to the end of the clock */
  }
}
// webOS freezes the timers and the network of a hidden app (see the
// visibilitychange listener). Shaka Player has no stopLoad(), thus a request
// filter holds each request while the app is hidden. The buffer stays, and the
// requests continue when the app is in the front again.
let _shakaHold = null;  // {promise, release} while the requests wait
let _shakaHiddenAt = 0;
// Measured on the C4 with the provider (2026-10-27): after 15 s and 30 s in
// the background, the playback continued from the buffer. After 60 s, the
// provider answered the playlist refresh with HTTP 509, and only after 2
// refreshes did shakaManifestFailed start the channel again.
const SHAKA_BACKGROUND_MAX_MS = 30 * 1000;
/**
 * Tells if the channel must start again after a time in the background.
 * @param {number} away The time in the background, in ms.
 * @return {boolean} True after more than SHAKA_BACKGROUND_MAX_MS, or after
 *     more time than the buffer holds.
 */
function shakaAwayTooLong(away) {
  return away > Math.min(SHAKA_BACKGROUND_MAX_MS, settings.liveBuffer * 60000);
}
function shakaHoldRequests() {
  if (_shakaHold) return;
  let release = null;
  const promise = new Promise(r => release = r);
  _shakaHold = {promise, release};
}
function shakaReleaseRequests() {
  const h = _shakaHold;
  _shakaHold = null;
  if (h) h.release();
}
/**
 * The request filter of the Shaka Player.
 * @return {Promise|undefined} A promise that waits while the requests are
 *     held.
 */
function shakaRequestFilter() {
  if (_shakaHold) return _shakaHold.promise;
}
/**
 * Gives the name of a Shaka Player error code.
 * @param {number} code The code.
 * @return {string} The name, or the number as text.
 */
function shakaCodeName(code) {
  const C = shaka.util.Error.Code;
  for (const k in C)
    if (C[k] === code) return k;
  return String(code);
}
// A fatal Shaka Player error. The error categories follow the hls.js types:
// a network error or a reply that is not a playlist is not held against the
// channel. Content that Shaka Player cannot play (codecs, a bad playlist, a
// media error) puts the channel in `_hlsBroken`, and the native pipeline takes
// it. Shaka Player does its own media source recovery
// (streaming.allowMediaSourceRecoveries) before a fatal error.
const SHAKA_RECOVERS = 3;
const SHAKA_RECOVERS_MS = 60 * 1000;
let _shakaRecovers = [];  // the times of the last recoveries
/**
 * Counts the decode errors that Shaka Player corrects itself. Each one removes
 * the buffer. A source with many of them goes to a different engine.
 */
function shakaRecovered() {
  const now = Date.now();
  _shakaRecovers =
      _shakaRecovers.filter(t => now - t < SHAKA_RECOVERS_MS).concat(now);
  diagLog('Shaka Player: a decode error, gets the media again');
  if (_shakaRecovers.length < SHAKA_RECOVERS) return;
  _shakaRecovers = [];
  const E = shaka.util.Error;
  onShakaError(
      liveEngine.url,
      new E(E.Severity.CRITICAL, E.Category.MEDIA, E.Code.VIDEO_ERROR, 3));
}
function onShakaError(url, err) {
  if (!err || liveEngine.url !== url || !liveEngine.shaka) return;
  const E = shaka.util.Error;
  const isShaka = err instanceof E;
  if (isShaka && err.severity !== E.Severity.CRITICAL) {
    if (err.category === E.Category.NETWORK &&
        shakaRequestType(err) ===
            shaka.net.NetworkingEngine.RequestType.MANIFEST)
      shakaManifestFailed(url, err);
    return;
  }
  // The app changed the source during a load (LOAD_INTERRUPTED,
  // OPERATION_ABORTED)
  if (isShaka && err.category === E.Category.PLAYER) return;
  if (catchupStream() && isShaka && !document.hidden &&
      [E.Code.VIDEO_ERROR, E.Code.HTTP_ERROR].includes(err.code) &&
      Date.now() - (catchup.reopenAt || 0) > CATCHUP_REOPEN_MS) {
    diagLog(`Catch-up: ${shakaCodeName(err.code)}, opens the archive again`);
    catchup.reopenAt = Date.now();
    catchupKeepPosition(url);
    const paused = videoPlayer.paused;
    catchupLoad(catchup);
    if (paused) videoPlayer.pause();
    return;
  }
  // A codec that the TV cannot play as MSE is the same in the HLS segments:
  // the native pipeline plays the channel
  if (_tsStream &&
      !(isShaka && err.code === E.Code.CONTENT_UNSUPPORTED_BY_BROWSER)) {
    tsStreamFailed(
        url,
        isShaka ? `Shaka Player ${err.category}/${shakaCodeName(err.code)}` :
                  err.message || String(err),
        true);
    return;
  }
  const code = isShaka ? err.code : 0, cat = isShaka ? err.category : 0;
  const name = isShaka ? shakaCodeName(code) : (err.message || String(err));
  const data = Array.isArray(err.data) ? err.data : [];
  const badStatus = isShaka && code === E.Code.BAD_HTTP_STATUS;
  const status = badStatus ? +data[1] || 0 : 0;
  // A refused stream (one-connection account in use, expired, rate limited)
  // is an HTML or text page, which Shaka Player reports as a playlist with no
  // header
  const notPlaylist = isShaka && code === E.Code.HLS_PLAYLIST_HEADER_MISSING;
  const reply = notPlaylist ?
      (liveEngine.lastReply || '(empty)') :
      badStatus ?
      String(data[2] || '').replace(/\s+/g, ' ').trim().slice(0, 160) :
      '';
  console.log('Shaka Player fatal error', cat, name);
  diagLog(`Shaka Player fatal ${cat}/${name}${status ? ` HTTP ${status}` : ''}${
      reply ? ` reply: ${reply}` : ''}${
      notPlaylist ? ' → not a playlist, treated as a network failure' :
                    ''}${document.hidden ? ' (app hidden)' : ''}`);
  noteStreamFail(
      'Shaka Player', `${cat}/${name}${status ? ` · HTTP ${status}` : ''}`,
      reply);
  catchupKeepPosition(url);
  if (document.hidden) {
    liveEngine.resumeUrl = url;
    liveEngineDestroy();
    return;
  }
  if (_tsStream) _tsHandOverAt = Date.now();
  // The archive played as HLS until a network error
  const hlsWorks =
      isShaka && cat === E.Category.NETWORK && liveEngine.segments > 0;
  const incompatible = isShaka &&
      ((cat === E.Category.MEDIA && code !== E.Code.QUOTA_EXCEEDED_ERROR) ||
       (cat === E.Category.MANIFEST && !notPlaylist));
  if (incompatible) {
    _hlsBroken.add(url);
    if (catchupStream() && channels[catchup.chIdx])
      _catchupTsBad.add(catchupTsKey());
  }
  // The relay did not start in HLS_RELAY_WAIT_MAX_MS (seen on an event
  // channel after the end of the event, 2026-10-27). The native pipeline then
  // shows a black picture, thus the app tells why.
  const relayDown = notPlaylist && HLS_RELAY_NOT_READY.test(reply);
  liveEngineDestroy();
  liveHandToNative(url, hlsWorks);
  if (relayDown && !catchup && vodMode === 'live' && !vodPlay.active &&
      currentChannelIndex >= 0 && channels[currentChannelIndex].url === url) {
    statusArea.innerText = '⚠️ The provider did not start this channel';
    showLiveNotice(
        'No broadcast',
        `The provider did not start this channel in ${
            HLS_RELAY_WAIT_MAX_MS / 1000} s.`);
  }
}
// The provider can count the closed stream for approximately 15 s. On an
// account with 1 connection, it then refuses the native pipeline. Thus, the
// automatic reloads in this time do not count.
let _tsHandOverAt = 0;
const TS_HAND_OVER_MS = 20 * 1000;
// 1 media error in this time opens an archive again, a second one does not
const CATCHUP_REOPEN_MS = 60 * 1000;
// The reasons that are not about the media: a different program of the same
// channel can play
const TS_ANSWER_REASON =
    /^HTTP |^placeholder|answer|not-ts|no picture|HTTP_ERROR/;
/**
 * Plays a channel as HLS, because its continuous stream is not usable. A .ts
 * channel and a .ts archive have no HLS: the native pipeline plays them.
 * @param {string} url The URL of the channel.
 * @param {string} reason
 * @param {boolean} refused True when a new try cannot help.
 */
function tsStreamFailed(url, reason, refused) {
  if (liveEngine.url !== url || !_tsStream) return;
  // A paused channel with a picture stays, and it can play to the end of the
  // buffer. The change to HLS occurs when you resume.
  const stream = _tsStream;
  if (videoPlayer.paused && videoPlayer.readyState >= 2 && !document.hidden) {
    videoPlayer.addEventListener('play', () => {
      if (_tsStream === stream) tsStreamFailed(url, reason, refused);
    }, {once: true});
    return;
  }
  const tsOnly = !isHlsUrl(url);
  diagLog(`Continuous stream failed: ${reason}${
      document.hidden ? ' (app hidden)' :
          tsOnly      ? ' → native pipeline' :
                        ' → HLS'}`);
  noteStreamFail('Continuous stream', reason, '');
  catchupKeepPosition(url);
  if (document.hidden) {
    liveEngine.resumeUrl = url;
    liveEngineDestroy();
    return;
  }
  if (stream.archive) {
    if (refused && !TS_ANSWER_REASON.test(reason))
      _catchupTsBad.add(catchupTsKey());
  } else {
    // An answer of the server can change. An Xtream channel has HLS with the
    // same functions, and a .ts channel does not. A text page can be the
    // "too many connections" of a provider.
    const always = refused && reason !== 'not-ts' &&
        !(stream.raw && TS_ANSWER_REASON.test(reason));
    _tsRefused.set(url, always ? Infinity : Date.now() + TS_REFUSED_MS);
    // A file, and media that Shaka Player cannot play, tell nothing about other
    // channels
    if (!stream.played && !(stream.raw && (always || /a file/.test(reason))))
      tsProviderCount(url, 'failed');
  }
  if (tsOnly) {
    if (stream.answered || (!refused && /^HTTP (4|509)/.test(reason)))
      _tsHandOverAt = stream.answered ? Date.now() : stream.startedAt;
    liveEngineDestroy();
    liveHandToNative(url);
    return;
  }
  _tsToHls = true;
  loadLiveSource(url);
  _tsToHls = false;
  videoPlayer.play().catch(() => {});
}
// Seen on the C4 (2026-10-26, one 4K channel): the relay of the provider
// restarted, and the redirect URL of the first playlist then answered HTTP 509
// on each refresh. Shaka Player reports each failed refresh cycle as a
// recoverable error and tries again without end, while the playhead waits at
// the end of the buffer. hls.js stops with a fatal level load error in the
// same case. After SHAKA_MANIFEST_FAILS cycles, the engine starts again on the
// channel URL, which gives a new redirect. The restart limit of
// hlsRelayRestart applies, then the native pipeline gets the channel.
const SHAKA_MANIFEST_FAILS = 2;
/**
 * Gives the request type of a Shaka Player network error. The index of the
 * type in `data` depends on the code: BAD_HTTP_STATUS has
 * [uri, status, text, headers, type], HTTP_ERROR has [uri, error, type], and
 * TIMEOUT has [uri, type].
 * @param {!shaka.util.Error} err The error.
 * @return {number|undefined} The `shaka.net.NetworkingEngine.RequestType`.
 */
function shakaRequestType(err) {
  const C = shaka.util.Error.Code, d = Array.isArray(err.data) ? err.data : [];
  return err.code === C.BAD_HTTP_STATUS ? d[4] :
      err.code === C.HTTP_ERROR         ? d[2] :
      err.code === C.TIMEOUT            ? d[1] :
                                          undefined;
}
/**
 * Counts a failed playlist refresh of Shaka Player (a recoverable error).
 * @param {string} url The URL of the channel.
 * @param {!shaka.util.Error} err The error.
 */
function shakaManifestFailed(url, err) {
  // A paused channel with a picture stays: a new start would play it at the
  // live point and remove the rewind buffer. Shaka Player tries the refresh
  // again, and the count starts when you resume.
  if (videoPlayer.paused && videoPlayer.readyState >= 2) {
    liveEngine.manifestFails = 0;
    return;
  }
  if (++liveEngine.manifestFails < SHAKA_MANIFEST_FAILS) return;
  liveEngine.manifestFails = 0;
  const status = err.code === shaka.util.Error.Code.BAD_HTTP_STATUS ?
      +err.data[1] || 0 :
      0;
  const what = `${shakaCodeName(err.code)}${status ? ` HTTP ${status}` : ''}`;
  diagLog(`Shaka Player: the playlist refresh failed (${what})`);
  if (hlsRelayRestart(url)) return;
  noteStreamFail('Shaka Player', `playlist refresh: ${what}`, '');
  catchupKeepPosition(url);
  liveEngineDestroy();
  liveHandToNative(url);
}
/**
 * Reads a big-endian 32-bit unsigned integer.
 * @param {!Uint8Array} b The data.
 * @param {number} i The index of the first byte.
 * @return {number} The value.
 */
function mp4U32(b, i) {
  return ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
}
/**
 * Reads the boxes of an ISO BMFF (MP4) byte range.
 * @param {!Uint8Array} b The data.
 * @param {number} start The first byte of the range.
 * @param {number} end The byte after the range.
 * @return {!Array<{type: string, start: number, end: number}>} The boxes,
 *     with `start` at the box header.
 */
function mp4Boxes(b, start, end) {
  const out = [];
  let i = start;
  while (i + 8 <= end) {
    let size = mp4U32(b, i);
    const type = String.fromCharCode(b[i + 4], b[i + 5], b[i + 6], b[i + 7]);
    let hdr = 8;
    if (size === 1) {  // largesize: the high 32 bits are 0 for a segment
      size = mp4U32(b, i + 12);
      hdr = 16;
    } else if (size === 0)
      size = end - i;
    if (size < hdr) break;
    out.push({type, start: i, end: Math.min(end, i + size), hdr});
    i += size;
  }
  return out;
}
/**
 * Gives the track ID of the video track of an fMP4 init segment.
 * @param {!Uint8Array} b The init segment.
 * @return {number} The track ID, or 0.
 */
function mp4VideoTrackId(b) {
  for (const moov of mp4Boxes(b, 0, b.length)) {
    if (moov.type !== 'moov') continue;
    for (const trak of mp4Boxes(b, moov.start + moov.hdr, moov.end)) {
      if (trak.type !== 'trak') continue;
      let id = 0, video = false;
      for (const x of mp4Boxes(b, trak.start + trak.hdr, trak.end)) {
        if (x.type === 'tkhd')
          id =
              mp4U32(b, x.start + x.hdr + (b[x.start + x.hdr] === 1 ? 20 : 12));
        else if (x.type === 'mdia')
          for (const y of mp4Boxes(b, x.start + x.hdr, x.end))
            if (y.type === 'hdlr')
              video =
                  String.fromCharCode(...b.subarray(
                      y.start + y.hdr + 8, y.start + y.hdr + 12)) === 'vide';
      }
      if (video && id) return id;
    }
  }
  return 0;
}
/**
 * Gives the number of samples of a track in an fMP4 media segment (the
 * `trun` boxes of its `traf`). A segment can have more than 1 `moof` (CMAF
 * chunks): the count is the total of all the `moof` boxes. The walk does
 * not read the data of an `mdat`: it uses the length in its header.
 * @param {!Uint8Array} b The segment.
 * @param {number} trackId The track ID, or 0 for the first track.
 * @return {number} The sample count, or 0.
 */
function mp4SampleCount(b, trackId) {
  let want = trackId, total = 0;
  for (const moof of mp4Boxes(b, 0, b.length)) {
    if (moof.type !== 'moof') continue;
    for (const traf of mp4Boxes(b, moof.start + moof.hdr, moof.end)) {
      if (traf.type !== 'traf') continue;
      let id = 0, n = 0;
      for (const x of mp4Boxes(b, traf.start + traf.hdr, traf.end)) {
        if (x.type === 'tfhd')
          id = mp4U32(b, x.start + x.hdr + 4);
        else if (x.type === 'trun')
          n += mp4U32(b, x.start + x.hdr + 4);
      }
      if (!n) continue;
      if (!want) want = id;
      if (id === want) {
        total += n;
        break;
      }
    }
  }
  return total;
}
/**
 * Notes a frame rate sample (video samples over the segment span).
 * @param {number} n The number of video samples.
 * @param {number} span The span of the segment, in seconds.
 * @param {function()} show Shows the codec line when the rate is known.
 */
function noteFpsSample(n, span, show) {
  if (!(n > 0 && span > 0.9) || liveEngine.fps) return;
  const fs = liveEngine.fpsSamples;
  fs.push(n / span);
  if (span >= 6)
    liveEngine.fps = fpsSnap(n / span);
  else if (fs.length >= 3)
    liveEngine.fps = fpsSnap(fs.slice().sort((a, b2) => a - b2)[1]);
  else
    return;
  show();
}
// Shaka Player appends the transmuxed fMP4 of each segment: `bufferappending`
// carries the data (video and audio can be in 1 moof), and `segmentappended`
// then carries the time span. The sample count and the span give the frame
// rate, the bytes and the span give the bitrate.
function shakaOnAppend(player, e) {
  if (liveEngine.shaka !== player || !e || !e.data) return;
  const b = e.data instanceof Uint8Array ? e.data : new Uint8Array(e.data);
  if (e.contentType !== 'video') {
    if (!e.isInitData) liveEngine.appendBytes += b.length;
    return;
  }
  if (e.isInitData) {
    liveEngine.videoTrackId = mp4VideoTrackId(b) || liveEngine.videoTrackId;
    return;
  }
  liveEngine.appendBytes += b.length;
  if (!liveEngine.fps)
    liveEngine.pendingSamples = mp4SampleCount(b, liveEngine.videoTrackId);
}
function shakaOnSegment(player, e) {
  if (liveEngine.shaka !== player || !e || e.contentType !== 'video') return;
  const span = e.end - e.start;
  if (!(span > 0)) return;
  if (liveEngine.pendingSamples) {
    noteFpsSample(liveEngine.pendingSamples, span, liveTechFromShaka);
    liveEngine.pendingSamples = 0;
  }
  liveEngine.appendSpan += span;
  liveEngine.segments++;
  if (_tsStream && liveEngine.segments === 3)
    player.configure('streaming.rebufferingGoal', SHAKA_REBUFFER_SECS);
  if (liveEngine.segments <= 3 || liveEngine.segments % 30 === 0)
    noteShakaSpeed(player);
  if (liveEngine.segments >= SHAKA_NO_VIDEO_SEGMENTS &&
      shakaVideoEmpty(player)) {
    shakaNoVideo();
    return;
  }
  if (liveEngine.appendSpan >= 6 || liveEngine.segments >= 3) {
    const was = liveEngine.bitrate;
    liveEngine.bitrate =
        Math.round(liveEngine.appendBytes * 8 / liveEngine.appendSpan);
    shakaFitBuffer(player);
    // The codec line shows the first measurement, then a change of 20 %
    if (!was || Math.abs(liveEngine.bitrate - was) > was * 0.2)
      liveTechFromShaka();
  }
}
// Seen on the C4 (2026-10-26, one 4K channel with H.264 1920×1084 video and 3
// E-AC-3 streams): Shaka Player appended the transmuxed video segments, but the
// video SourceBuffer stayed empty, the element kept readyState 1, no frame was
// decoded, and Shaka Player gave no error. The element did not start, thus the
// watchdog saw a paused element. After SHAKA_NO_VIDEO_SEGMENTS video segments
// with an empty video buffer, the channel is incompatible with the engine, and
// the native pipeline plays it.
const SHAKA_NO_VIDEO_SEGMENTS = 3;
/**
 * Tells if the video SourceBuffer of a Shaka Player is empty.
 * @param {!Object} player The Shaka Player.
 * @return {boolean} True when no video range is buffered.
 */
function shakaVideoEmpty(player) {
  try {
    return player.getBufferedInfo().video.length === 0;
  } catch (_) {
    return false;
  }
}
function shakaNoVideo() {
  const url = liveEngine.url, n = liveEngine.segments;
  if (_tsStream) {
    tsStreamFailed(url, `no video after ${n} segments`, true);
    return;
  }
  diagLog(`Shaka Player appended ${
      n} video segments, but the video buffer is empty → native pipeline`);
  noteStreamFail('Shaka Player', `no video after ${n} segments`, '');
  _hlsBroken.add(url);
  catchupKeepPosition(url);
  liveEngineDestroy();
  liveHandToNative(url);
}
// The TV's SourceBuffer refuses appends at ~86 MB (see HLS_BUFFER_BYTES). The
// buffer ahead and the buffer behind the playhead share that budget, thus
// each gets half of the seconds that fit at the measured bitrate.
function shakaFitBuffer(player) {
  const secs = settings.liveBuffer * 60;
  const fit = liveEngine.bitrate > 0 ?
      Math.max(10, Math.floor(HLS_BUFFER_BYTES * 8 / liveEngine.bitrate / 2)) :
      secs;
  const goal = Math.min(secs, fit);
  const reach = Math.max(1, Math.floor(goal / 60));
  const cur = player.getConfiguration().streaming.bufferingGoal;
  // Only the values that the goal sets
  if (Math.abs(cur - goal) > cur * 0.1)
    player.configure({
      streaming: {bufferingGoal: goal, bufferBehind: goal},
      manifest:
          {availabilityWindowOverride: catchupStream() ? Infinity : goal * 2}
    });
  liveEngine.reach = reach;
}
/**
 * Gives the playback statistics of the Shaka Player for Diagnostics.
 * @return {string} The line, or '' when Shaka Player does not play.
 */
function shakaStatsLine() {
  const p = liveEngine.shaka;
  let s = null;
  try {
    s = p && p.getStats();
  } catch (_) { /* not loaded yet */
  }
  if (!s) return '';
  const num = v => typeof v === 'number' && isFinite(v) ? v : 0;
  const decoded = num(s.decodedFrames), dropped = num(s.droppedFrames);
  const parts = [`frames ${decoded} decoded, ${dropped} dropped${
      decoded ? ` (${(dropped / decoded * 100).toFixed(1)} %)` : ''}`];
  if (num(s.corruptedFrames)) parts.push(`${s.corruptedFrames} corrupted`);
  parts.push(`buffering ${num(s.bufferingTime).toFixed(1)} s`);
  parts.push(`stalls ${num(s.stallsDetected)}`);
  parts.push(`gaps jumped ${num(s.gapsJumped)}`);
  if (num(s.estimatedBandwidth))
    parts.push(
        `bandwidth ${(s.estimatedBandwidth / 1e6).toFixed(1)} Mbps (estimate)`);
  if (num(s.loadLatency)) parts.push(`load ${s.loadLatency.toFixed(1)} s`);
  if (num(s.bytesDownloaded))
    parts.push(`${Math.round(s.bytesDownloaded / 1e6)} MB downloaded`);
  return `Shaka Player: ${parts.join(' · ')}`;
}
// Body of the manifest response hls.js could not parse ('' when there was none)
function hlsReplyBody(data) {
  return data && data.response && typeof data.response.data === 'string' ?
      data.response.data :
      '';
}
function onHlsError(url, data) {
  if (!data || !data.fatal || liveEngine.url !== url) return;
  console.log('hls.js fatal error', data.type, data.details);
  // A provider that refuses the stream (one-connection account in use, expired,
  // rate limited) answers the playlist request with an HTML or text page, which
  // hls.js reports as a manifest parsing error. Only a real playlist (#EXTM3U)
  // that still fails to parse says the channel is unplayable through hls.js.
  const isParse = data.details === Hls.ErrorDetails.MANIFEST_PARSING_ERROR;
  const body = isParse ? hlsReplyBody(data) : '';
  const notPlaylist = isParse && !/^\s*#EXTM3U/.test(body);
  const nd = data.networkDetails,
        status = nd && nd.status ? nd.status :
                                   (data.response && data.response.code) || 0;
  const reply = isParse ?
      (body.replace(/\s+/g, ' ').trim().slice(0, 160) || '(empty)') :
      '';
  const cause = data.reason || (data.error && data.error.message) || '';
  const why = !isParse && cause ?
      ` (${String(cause).replace(/\s+/g, ' ').slice(0, 120)})` :
      '';
  diagLog(
      `hls.js fatal ${data.type}/${data.details}${
          status ? ` HTTP ${status}` : ''}${reply ? ` reply: ${reply}` : ''}` +
      `${why}${
          notPlaylist ? ' → not a playlist, treated as a network failure' :
                        ''}${document.hidden ? ' (app hidden)' : ''}`);
  noteStreamFail(
      'hls.js',
      `${data.type}/${data.details}${status ? ` · HTTP ${status}` : ''}`,
      reply);
  const hls = liveEngine.hls;
  // Hidden app: webOS freezes the page's timers and network, which hls.js
  // reports as failed requests. Nothing is wrong with the channel; retry on the
  // hls path when the app is visible again.
  if (document.hidden) {
    liveEngine.resumeUrl = url;
    liveEngineDestroy();
    return;
  }
  if (data.details === Hls.ErrorDetails.LEVEL_PARSING_ERROR &&
      hlsRelayRestart(url)) {
    return;
  }
  // A media error gets one in-place recovery (hls.js re-creates its
  // SourceBuffers) before we give up on it. A codec that hls.js cannot demux
  // ("Unsupported EC-3 in M2TS found") gets no recovery: the same segments
  // fail again, and the provider refused the next playlist with HTTP 509.
  const unsupported = /\bunsupported\b/i.test(cause);
  if (hls && data.type === Hls.ErrorTypes.MEDIA_ERROR && !unsupported &&
      !liveEngine.recovered &&
      data.details !== Hls.ErrorDetails.BUFFER_INCOMPATIBLE_CODECS_ERROR) {
    liveEngine.recovered = true;
    try {
      hls.recoverMediaError();
      videoPlayer.play().catch(() => {});
      return;
    } catch (_) { /* fall through to native */
    }
  }
  // Content hls.js cannot handle (codecs it cannot demux, unparsable manifest)
  // is remembered so the native pipeline takes the channel for the rest of the
  // session; plain network failures are not held against it
  const incompatible = data.type === Hls.ErrorTypes.MEDIA_ERROR ||
      data.type === Hls.ErrorTypes.MUX_ERROR || (isParse && !notPlaylist) ||
      data.details === Hls.ErrorDetails.MANIFEST_INCOMPATIBLE_CODECS_ERROR;
  if (incompatible) _hlsBroken.add(url);
  liveEngineDestroy();
  liveHandToNative(url);
}
// Codec / resolution / bitrate line from the HLS level (the media service does
// not describe MSE playback)
function liveTechFromHls() {
  const hls = liveEngine.hls;
  if (!hls || !hls.levels || !hls.levels.length) return;
  const lvl = hls.levels[hls.currentLevel >= 0 ? hls.currentLevel : 0];
  liveTechSet(lvl, lvl.bitrate, hlsReachMinutes(lvl.bitrate));
}
// The same line from the active variant track of Shaka Player. The provider's
// playlists carry no BANDWIDTH, thus the measured bitrate comes first.
function liveTechFromShaka() {
  const p = liveEngine.shaka;
  if (!p) return;
  let t = null;
  try {
    t = p.getVariantTracks().find(x => x.active) || null;
  } catch (_) { /* not loaded yet */
  }
  if (!t) return;
  liveTechSet(
      {
        videoCodec: t.videoCodec,
        audioCodec: t.audioCodec,
        width: t.width,
        height: t.height,
        // Shaka Player estimates the rate from the first MPEG-TS segment, and
        // the estimate is wrong on the C4 (6.25 or 37 for a 50 fps channel).
        // The line shows only the measured rate.
        frameRate: liveEngine.fps
      },
      liveEngine.bitrate || t.bandwidth || 0, liveEngine.reach);
}
/**
 * Gives the frame rate that the live engine knows (the playlist of hls.js,
 * else the measured rate). The estimate of Shaka Player in its variant track
 * is not used: it is incorrect on the C4 (see `liveTechFromShaka`).
 * @return {number} The frame rate, or 0.
 */
function liveEngineFps() {
  if (liveEngine.hls) {
    const hls = liveEngine.hls,
          lvl = hls.levels &&
        hls.levels[hls.currentLevel >= 0 ? hls.currentLevel : 0];
    return (lvl && lvl.frameRate) || liveEngine.fps || 0;
  }
  if (liveEngine.shaka) return liveEngine.fps || 0;
  return 0;
}
/**
 * Writes the codec line of the live engine and shows it.
 * @param {!Object} lvl The level or track: videoCodec, audioCodec, width,
 *     height, frameRate.
 * @param {number} bitrate The bitrate in bits per second, or 0.
 * @param {number} reach The rewind reach in minutes.
 */
function liveTechSet(lvl, bitrate, reach) {
  const bits = [];
  const vc = String(lvl.videoCodec || '').toLowerCase();
  if (vc)
    bits.push(
        /^(avc|h264)/.test(vc)         ? 'H.264' :
            /^(hvc|hev|h265)/.test(vc) ? 'HEVC' :
                                         vc.split('.')[0].toUpperCase());
  if (lvl.width && lvl.height)
    bits.push(`${lvl.width}×${lvl.height}`);
  else if (videoPlayer.videoWidth)
    bits.push(`${videoPlayer.videoWidth}×${videoPlayer.videoHeight}`);
  const fps = lvl.frameRate || liveEngine.fps;
  if (fps) bits.push(fmtFps(fps));
  if (bitrate) bits.push(`${Math.round(bitrate / 1000)} kbps`);
  const ac = String(lvl.audioCodec || '').toLowerCase();
  if (ac)
    bits.push(
        /^mp4a\.(40\.34|6b|69)/.test(ac) ? 'MP3' :
            /^mp4a\.40/.test(ac)         ? 'AAC' :
            /^ac-3/.test(ac)             ? 'AC-3' :
            /^ec-3/.test(ac)             ? 'E-AC-3' :
                                           ac.toUpperCase());
  // The rewind reach is for live playback. A catch-up has the full programme.
  if (!catchup)
    bits.push(`⏪ ${reach < settings.liveBuffer ? '~' : ''}${reach} min`);
  liveEngine.tech = bits.join(' · ');
  noteCurrentStreamTech();
  if (livePlayer.active) {
    const el = document.getElementById('vodOsdTech');
    if (el) el.textContent = liveEngine.tech;
  } else
    showFeedStats(liveEngine.tech);
}
// Frame rate as shown on the codec line; measured rates snap to the broadcast
// ones (23.976 … 120) within 2 %
const FPS_STD =
    [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 100, 119.88, 120];
function fpsSnap(f) {
  let best = 0;
  for (const c of FPS_STD)
    if (Math.abs(f - c) / c < 0.02 &&
        (!best || Math.abs(f - c) < Math.abs(f - best)))
      best = c;
  return best || Math.round(f);
}
function fmtFps(f) {
  return `${(+f).toFixed(3).replace(/\.?0+$/, '')} fps`;
}
// HLS playlists rarely state FRAME-RATE (the provider's never do), so the
// hls.js path counts it: hls.js remuxes each segment to fMP4 before appending,
// and the moof's trun carries the number of video samples in it. Samples over
// the segment's PTS span is the frame rate. One segment of 6 s or more is
// enough (a frame more or less moves the rate by under 0.2 fps; some channels
// are a single 600 s segment); shorter ones take the median of three.
function hlsFpsFromAppend(hls, d) {
  if (liveEngine.hls !== hls || liveEngine.fps || !d || d.type !== 'video' ||
      !(d.data instanceof Uint8Array))
    return;
  const b = d.data, f = d.frag;
  const es = f && f.elementaryStreams && f.elementaryStreams.video;
  const span = es && es.endPTS > es.startPTS ? es.endPTS - es.startPTS :
                                               (f && f.duration) || 0;
  if (!(span > 1)) return;
  noteFpsSample(mp4SampleCount(b, 0), span, liveTechFromHls);
}
// Where the live playhead may go on the MSE path: the buffered range around
// it, up to the live edge
function liveBufferRange() {
  const hls = liveEngine.hls;
  const t = videoPlayer.currentTime || 0;
  const b = videoPlayer.buffered;
  let start = t, end = t;
  for (let i = 0; i < b.length; i++)
    if (b.start(i) - 1 <= t && t <= b.end(i) + 1) {
      start = b.start(i);
      end = b.end(i);
      break;
    }
  if (b.length && start === t && end === t) {
    start = b.start(0);
    end = b.end(b.length - 1);
  }
  let live = end;
  if (hls && typeof hls.liveSyncPosition === 'number' &&
      hls.liveSyncPosition > 0)
    live = hls.liveSyncPosition;
  else if (liveEngine.shaka) {
    try {
      const r = liveEngine.shaka.seekRange();
      if (r && r.end > 0) live = r.end;
    } catch (_) { /* not loaded yet */
    }
  }
  return {start, end: Math.max(end, live), live};
}
function liveBehindSecs() {
  if (!liveEngineActive()) return 0;
  const t = videoPlayer.currentTime || 0;
  return Math.max(0, (Date.now() - liveWallTimeAt(t)) / 1000);
}
function liveGoLive() {
  if (!liveEngineActive()) return;
  _clearSteps();  // a waiting step must not move the playhead back
  if (_tsStream && _tsStream.full) {
    // The download stopped in a long pause: load the channel again
    videoPlayer.play().catch(() => {});
    reloadStream(false, 'go to live');
    return;
  }
  try {
    if (liveEngine.shaka)
      liveEngine.shaka.goToLive();
    else
      videoPlayer.currentTime = liveBufferRange().live;
  } catch (_) { /* not seekable yet */
  }
  videoPlayer.play().catch(() => {});
  if (livePlayer.active) showVodOsd();
}
// ----- Provider connection limit (Xtream) -----
// A second device on a one-connection account makes every channel fail with a
// plain network error. On a stream failure the auth call is repeated (cheap,
// never a stream) and active_cons / max_connections tell.
// The provider counts the last stream of this app for approximately 15 s after
// a channel change. Thus, a full account is reported only when a second check
// _consRecheckMs later is also full and the channel still does not play
// (`confirmed`). Before, the app told you that a different device streamed.
let _consInfo = null;  // { active, max, status, exp, at, confirmed }
let _consCheckAt = 0;
let _consRecheckMs = 20 * 1000;  // the e2e suite sets a shorter time
async function xtreamCheckConnections(force = false) {
  if (!_xt || (!force && Date.now() - _consCheckAt < 15000)) return _consInfo;
  _consCheckAt = Date.now();
  // If a different playlist loads during the fetch, ignore the answer. The
  // account of the previous playlist must not apply to the next playlist.
  const xt = _xt;
  try {
    const j = await netFetch(
        `${xt.base}/player_api.php?username=${xt.u}&password=${xt.pw}`,
        NET_ANSWER_MS, r => r.ok ? r.json() : null);
    if (_xt !== xt) return null;
    const ui = j && j.user_info;
    if (!ui) return _consInfo;
    const active = parseInt(ui.active_cons), max = parseInt(ui.max_connections);
    _consInfo = {
      active: isNaN(active) ? -1 : active,
      max: isNaN(max) ? -1 : max,
      status: String(ui.status || ''),
      exp: parseInt(ui.exp_date) > 0 ? parseInt(ui.exp_date) * 1000 : 0,
      at: Date.now(),
      confirmed: false
    };
  } catch (_) { /* provider unreachable: nothing to say */
  }
  return _xt === xt ? _consInfo : null;
}
// Human explanation of a failing stream when the account, not the channel, is
// the cause; '' otherwise
function accountProblemText(ci) {
  if (!ci || Date.now() - ci.at > 60000) return '';
  if (/expired|disabled|banned/i.test(ci.status))
    return `Account ${ci.status.toLowerCase()}`;
  if (ci.confirmed && consFull(ci))
    return ci.max === 1 ?
        'Another device is streaming with this account (1 connection allowed)' :
        `All ${ci.max} connections of this account are in use`;
  return '';
}
/**
 * Tells if all the connections of the account are in use.
 * @param {?Object} ci The result of xtreamCheckConnections.
 * @return {boolean} True when the account is full.
 */
function consFull(ci) {
  return !!ci && ci.max > 0 && ci.active >= ci.max;
}
let _consRecheckTimer = null;  // 1 recheck for the app, not for each channel
/**
 * Clears the account check state. goToHomeScreen calls it: the result of a
 * playlist must not apply to the next playlist.
 */
function resetAccountCheck() {
  clearTimeout(_consRecheckTimer);
  _consRecheckTimer = null;
  _consInfo = null;
  _consCheckAt = 0;
}
let _lastStreamOpenAt = 0;  // set by loadLiveSource
function noteStreamFailureForAccount(idx) {
  if (!_xt || currentPlaylistType !== 'xtream') return;
  const xt = _xt;
  xtreamCheckConnections().then(ci => {
    if (!ci || _xt !== xt || currentChannelIndex !== idx) return;
    if (accountProblemText(ci)) {
      reportAccountProblem(ci);
    } else if (consFull(ci)) {
      scheduleAccountRecheck();
    }
  });
}
/**
 * Tells if a recheck of a full account is pending.
 * @return {boolean} True while the app waits for the recheck.
 */
function consRecheckPending() {
  return !!_consRecheckTimer;
}
/**
 * Starts the recheck _consRecheckMs after the last stream that the app opened.
 * The automatic reloads and the alternate sources open new streams, and the
 * provider counts each of them for a short time.
 */
function scheduleAccountRecheck() {
  if (_consRecheckTimer) return;
  const wait = _lastStreamOpenAt + _consRecheckMs - Date.now();
  _consRecheckTimer = setTimeout(recheckFullAccount, Math.max(wait, 0));
}
/**
 * Checks the account again after a first check found it full. Only a new
 * answer counts: on a failure, xtreamCheckConnections gives the old result.
 */
function recheckFullAccount() {
  _consRecheckTimer = null;
  if (Date.now() - _lastStreamOpenAt < _consRecheckMs) {
    scheduleAccountRecheck();  // the app opened a stream in the wait
    return;
  }
  const playing = !videoPlayer.paused && videoPlayer.readyState >= 3;
  if (currentChannelIndex < 0 || vodMode !== 'live' || playing) return;
  const old = _consInfo;  // a new answer is always a new object
  const xt = _xt;
  xtreamCheckConnections(true).then(ci => {
    if (!ci || _xt !== xt || ci === old || !consFull(ci)) return;
    ci.confirmed = true;
    reportAccountProblem(ci);
  });
}
/**
 * Shows the account problem in the status line and a toast, and logs it.
 * @param {!Object} ci The result of xtreamCheckConnections.
 */
function reportAccountProblem(ci) {
  const t = accountProblemText(ci);
  if (!t) return;
  statusArea.innerText = `⚠️ ${t}`;
  showEPGToast(
      `${t}. Stop playback on the other device, then press Reload.`, 'error',
      'Connection limit');
  hideEPGToast(8000);
  diagLog(`Account: ${t} (active ${ci.active} / max ${ci.max})`);
}

// ----- AV sync through Homebrew root exec (rooted TVs only) -----
// The app cannot reach LG's AV Sync Adjustment itself (settingsservice is
// denied by the ACG); on a rooted TV the Homebrew Channel service runs commands
// as root, so the TV's own setting is driven through luna-send and put back
// when the app goes to the background or exits.
let _hbAvailable = null;  // null = not probed yet
function hbExec(command, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    let done = false;
    const t = setTimeout(() => {
      if (!done) {
        done = true;
        reject(new Error('timeout'));
      }
    }, timeoutMs);
    try {
      if (typeof webOS === 'undefined' || !webOS.service ||
          !webOS.service.request)
        throw new Error('no webOS service bridge');
      webOS.service.request('luna://org.webosbrew.hbchannel.service', {
        method: 'exec',
        parameters: {command},
        onSuccess: r => {
          if (done) return;
          done = true;
          clearTimeout(t);
          resolve(
              (r &&
               (r.stdoutString !== undefined ? r.stdoutString : r.stdout)) ||
              '');
        },
        onFailure: e => {
          if (done) return;
          done = true;
          clearTimeout(t);
          reject(new Error((e && e.errorText) || 'exec failed'));
        }
      });
    } catch (e) {
      if (!done) {
        done = true;
        clearTimeout(t);
        reject(e);
      }
    }
  });
}
function hbProbe() {
  if (_hbAvailable !== null) return Promise.resolve(_hbAvailable);
  return hbExec('echo hb-ok', 3000)
      .then(out => {
        _hbAvailable = /hb-ok/.test(out);
        return _hbAvailable;
      })
      .catch(() => {
        _hbAvailable = false;
        return false;
      });
}
const AV_SYNC_OPTIONS = (() => {
  const o = [{v: -1, label: 'TV setting'}];
  for (let v = AV_SYNC_MIN; v <= AV_SYNC_MAX; v++)
    o.push({v, label: String(v)});
  return o;
})();
const AV_SYNC_KEYS = [
  'avSyncSpeaker', 'avSyncSpdif', 'avSyncBtSurround', 'avSyncWisa'
];  // one per sound output family, all 0-60
// Which settingsservice key the TV's AV Sync Adjustment uses for the current
// sound output
function avSyncKeyFor(soundOutput) {
  const o = String(soundOutput || '');
  if (/optical/.test(o) && !/arc/.test(o)) return 'avSyncSpdif';
  if (/^bt_|bluetooth|bt_surround|bt_tv_atmos/.test(o))
    return 'avSyncBtSurround';
  if (/wisa/.test(o)) return 'avSyncWisa';
  return 'avSyncSpeaker';  // TV speaker, HDMI ARC/eARC and the rest
}
let _avSyncOrig =
    null;  // { avSync, <key>: value } as found before the app changed anything
let _avSyncKey = 'avSyncSpeaker';
// The TV can stop the app with no event (memory limit, power cut). Then the TV
// keeps the value of the app. Thus, the initial value is also in localStorage
// while the TV has the value of the app: {key, set, orig}.
const AV_SYNC_STORE_KEY = 'iptv_avsync_orig';
/**
 * Puts the initial TV value back when the previous run of the app did not. If
 * the TV has a different value now, you changed it after that run, and it
 * stays.
 * @param {!Object} s The TV settings from avSyncRead. The function changes
 *     them.
 */
async function avSyncRecover(s) {
  const left = loadJson(AV_SYNC_STORE_KEY, null);
  if (!left || !left.key || !left.orig) return;
  if (s.avSync === 'on' && String(s[left.key]) === left.set) {
    await hbExec(lunaSettingsCmd(
        'setSystemSettings', {category: 'sound', settings: left.orig}));
    Object.assign(s, left.orig);
    diagLog('AV sync: the previous run did not put the TV value back');
  }
  avSyncForget();
}
function avSyncForget() {
  try {
    localStorage.removeItem(AV_SYNC_STORE_KEY);
  } catch (_) { /* storage unavailable */
  }
}
function lunaSettingsCmd(method, payload) {
  return `luna-send -n 1 luna://com.webos.settingsservice/${method} '${
      JSON.stringify(payload)}'`;
}
async function avSyncRead() {
  const out = await hbExec(lunaSettingsCmd('getSystemSettings', {
    category: 'sound',
    keys: ['avSync', 'soundOutput'].concat(AV_SYNC_KEYS)
  }));
  const j = JSON.parse(out);
  if (!j || !j.settings) throw new Error('no settings');
  return j.settings;
}
// The apply and the restore operations run 1 after the other. The restore
// keeps _avSyncOrig until its write completes. Thus, an apply that starts
// during a restore does not read the app value as the initial value.
let _avSyncQueue = Promise.resolve();
/**
 * Puts an AV sync operation in the queue.
 * @param {function(): !Promise<boolean>} fn The operation.
 * @return {!Promise<boolean>} The result of the operation.
 */
function avSyncQueue(fn) {
  const p = _avSyncQueue.then(fn);
  _avSyncQueue = p.catch(() => false);
  return p;
}
function avSyncApply(v) {
  if (!_hbAvailable || !(v >= 0)) return Promise.resolve(false);
  return avSyncQueue(() => avSyncApplyNow(v));
}
async function avSyncApplyNow(v) {
  if (_avSyncOrig === null) {
    try {
      const s = await avSyncRead();
      await avSyncRecover(s);
      _avSyncKey = avSyncKeyFor(s.soundOutput);
      _avSyncOrig = {avSync: s.avSync, [_avSyncKey]: s[_avSyncKey]};
    } catch (e) {
      diagLog('AV sync: cannot read TV setting: ' + e.message);
      return false;
    }
  }
  try {
    storageSet(
        AV_SYNC_STORE_KEY,
        JSON.stringify({key: _avSyncKey, set: String(v), orig: _avSyncOrig}));
    await hbExec(lunaSettingsCmd('setSystemSettings', {
      category: 'sound',
      settings: {avSync: 'on', [_avSyncKey]: String(v)}
    }));
    // The app went to the background during the write: put the TV value back
    if (document.hidden) await avSyncRestoreNow();
    return true;
  } catch (e) {
    diagLog('AV sync: cannot set TV setting: ' + e.message);
    return false;
  }
}
// The restore starts at once. webOS stops the timers and the network of a
// hidden app, thus a restore behind a write in the queue can wait until the
// app is visible again. Later operations wait for the restore.
function avSyncRestore() {
  const p = avSyncRestoreNow();
  _avSyncQueue = _avSyncQueue.then(() => p).catch(() => false);
  return p;
}
async function avSyncRestoreNow() {
  const o = _avSyncOrig;
  if (!o) return false;
  try {
    await hbExec(
        lunaSettingsCmd('setSystemSettings', {category: 'sound', settings: o}));
    // The TV has the initial value again. The next apply reads it again.
    if (_avSyncOrig === o) {
      _avSyncOrig = null;
      avSyncForget();
    }
    return true;
  } catch (e) {
    // Keep the initial value. The TV can have the value of the app.
    diagLog('AV sync: restore failed: ' + e.message);
    return false;
  }
}
function avSyncOnVisibility() {
  if (!_hbAvailable || !(settings.avSync >= 0)) return;
  if (document.hidden)
    avSyncRestore();
  else
    avSyncApply(settings.avSync);
}
window.addEventListener('pagehide', () => {
  if (_avSyncOrig && _hbAvailable) avSyncRestore();
});

// Hidden (another app in front, Home, screensaver): stop fetching segments so
// nothing times out while the page is frozen; visible again: resume, or re-open
// the channel if the engine was torn down meanwhile.
document.addEventListener('visibilitychange', () => {
  avSyncOnVisibility();
  if (liveEngine.hls) {
    try {
      if (document.hidden)
        liveEngine.hls.stopLoad();
      else
        liveEngine.hls.startLoad(-1);
    } catch (_) { /* engine gone */
    }
    return;
  }
  // Shaka Player has no stopLoad(). Its request filter holds the requests
  // while the app is hidden, and the buffer stays.
  if (liveEngine.shaka) {
    if (document.hidden) {
      _shakaHiddenAt = Date.now();
      shakaHoldRequests();
      if (_tsStream) _tsStream.hide();
      return;
    }
    const away = _shakaHiddenAt ? Date.now() - _shakaHiddenAt : 0;
    _shakaHiddenAt = 0;
    shakaReleaseRequests();
    // After a long time, the playlist of the relay is not available, or the
    // playhead is out of the playlist window: the channel starts again at
    // the live edge
    if (!catchup && shakaAwayTooLong(away))
      reloadStream(false, 'return from background');
    else if (_tsStream)
      _tsStream.show();
    return;
  }
  if (!document.hidden && liveEngine.resumeUrl && vodMode === 'live' &&
      !vodPlay.active && currentChannelIndex >= 0 &&
      (catchup ? catchup.url : channels[currentChannelIndex].url) ===
          liveEngine.resumeUrl) {
    liveEngine.resumeUrl = '';
    reloadStream(false, 'return from background');
  }
});


let _holdKeyDir =
    null;  // 'left' | 'right' | null — tracks which key is physically held
let _holdKeyStart = 0;
const HOLD_THRESHOLD_MS = 500;

// Trick play (hold Left or Right). Measured on the C4 (2026-11-08, 720p,
// Shaka Player): a seek takes 456 to 611 ms. The previous code set
// currentTime each 100 ms. Thus, each seek stopped the previous seek, and the
// picture stayed frozen (40 seeks in 4 s, 1 completed). While the key is held,
// a virtual position moves on the bar. The video seeks 1 time when the key is
// released.
let _trickInterval = null;
let _trickHoldStart = 0;
let _trickHoldDir =
    null;  // 'left' | 'right' | null — null means not in trick play
let _trickBadgeTimer = null;
// The speeds of the virtual position (seconds of content in 1 s of hold)
const _VOD_SCRUB_RAMP = [
  {after: 0, speed: 10},
  {after: 1500, speed: 30},
  {after: 4000, speed: 60},
  {after: 8000, speed: 120},
];
const _LIVE_SCRUB_RAMP = [
  {after: 0, speed: 5},
  {after: 1500, speed: 10},
  {after: 4000, speed: 30},
  {after: 8000, speed: 60},
];
// A seek to less than this distance from the live point goes live (s)
const LIVE_EDGE_SECS = 4;
let _scrubPos = null;       // virtual position of a VOD or catch-up scrub (s)
let _liveScrubWall = null;  // virtual position of a live scrub (clock ms)
// Short presses while a seek runs add up. The app sends 1 seek to the target
// after the `seeked` event.
let _stepPos = null;   // VOD and catch-up (s)
let _stepWall = null;  // live (clock ms)

function _seekRange() {
  if (!vodPlay.active && catchupIsPart()) return {start: 0, end: catchup.dur};
  // A catch-up through Shaka Player is a VOD playlist: the full programme is
  // seekable
  if (liveEngineActive() && !vodPlay.active && !catchup) {
    const r = liveBufferRange();
    return {start: r.start, end: r.end};
  }
  if (videoPlayer.seekable && videoPlayer.seekable.length > 0)
    return {
      start: videoPlayer.seekable.start(0),
      end: videoPlayer.seekable.end(0)
    };
  return {start: 0, end: videoPlayer.duration || 0};
}

/** @return {number} The position in a VOD or in the program of a catch-up. */
function _playPos() {
  return catchup && !vodPlay.active ? catchupPos() :
                                      (videoPlayer.currentTime || 0);
}

/**
 * Goes to a position in a VOD or in the program of a catch-up.
 * @param {number} pos The position (s).
 */
function _seekToPos(pos) {
  try {
    if (catchup && !vodPlay.active)
      catchupSeek(pos);
    else
      videoPlayer.currentTime = pos;
  } catch (_) { /* not seekable yet */
  }
}

/**
 * Plays after a seek. A .ts archive on the native pipeline that ended starts
 * with its next load: play() would start the same file again from 0.
 */
function _playAfterSeek() {
  if (videoPlayer.ended && !vodPlay.active && catchup && catchup.base !== null)
    return;
  videoPlayer.play().catch(() => {});
}

function _getRampSpeed(ramp, heldMs) {
  let speed = ramp[0].speed;
  for (const step of ramp) {
    if (heldMs >= step.after) speed = step.speed;
  }
  return speed;
}

function _showTrickBadge(text) {
  const el = document.getElementById('pbTrickBadge');
  if (!el) return;
  if (_trickBadgeTimer) {
    clearTimeout(_trickBadgeTimer);
    _trickBadgeTimer = null;
  }
  el.textContent = text;
  el.style.display = '';
}

function _hideTrickBadge() {
  const el = document.getElementById('pbTrickBadge');
  if (el) el.style.display = 'none';
}

/**
 * Shows a message in the trick badge for 2.5 s.
 * @param {string} text The message.
 */
function _flashTrickBadge(text) {
  _showTrickBadge(text);
  _trickBadgeTimer = setTimeout(() => {
    _trickBadgeTimer = null;
    if (!_trickHoldDir) _hideTrickBadge();
  }, 2500);
}

/** @return {boolean} True when the live player shows a live channel. */
function _liveTrick() {
  return livePlayer.active && !vodPlay.active && !catchup;
}

/**
 * The clock time of the live playhead. The native pipeline has no buffer,
 * thus its playhead is at the live point.
 * @return {number} The clock time (ms).
 */
function _livePlayheadWall() {
  return liveEngineActive() ? liveWallTimeAt(videoPlayer.currentTime || 0) :
                              Date.now();
}

/**
 * The limits of a live scrub in clock time: the buffer, and the archive of an
 * archive channel. The archive does not have the last seconds. Thus, on the
 * native pipeline, the scrub starts `ARCHIVE_NATIVE_BEHIND_MS` before the live
 * point.
 * @return {{min: number, max: number, bufStart: number}} Clock times (ms).
 */
function _liveScrubLimits() {
  const now = Date.now();
  let min = now, max = now, bufStart = now;
  if (liveEngineActive()) {
    const r = liveBufferRange();
    bufStart = min = liveWallTimeAt(r.start, r);
    max = liveWallTimeAt(r.end, r);
  }
  const ai = archiveChannelIdx(), ch = ai >= 0 ? channels[ai] : null;
  if (ch && !liveEngine.engineWait) {
    min = Math.min(min, now - ch.archive * 86400000 + 60000);
    if (!liveEngineActive()) max = now - ARCHIVE_NATIVE_BEHIND_MS;
  }
  return {min, max, bufStart};
}

/**
 * Moves the live playhead to a clock time: in the buffer, to the live point,
 * or into the archive.
 * @param {number} wall The clock time (ms).
 */
function _liveSeekToWall(wall) {
  const now = Date.now();
  if (liveEngineActive()) {
    const r = liveBufferRange();
    if (wall >= liveWallTimeAt(r.start, r) - 500) {
      let t = r.live - (now - wall) / 1000;
      if (t >= r.live - LIVE_EDGE_SECS) {
        liveGoLive();
        return;
      }
      if (_tsStream) t = _tsStream.withLag(t);
      try {
        videoPlayer.currentTime = Math.max(r.start, t);
      } catch (_) { /* not seekable yet */
      }
      videoPlayer.play().catch(() => {});
      return;
    }
  }
  if (wall < now - 1000 && rewindIntoArchive(wall)) return;
  // The archive has no program at that time, or the buffer start moved during
  // the hold. Go to the oldest point of the buffer, so that the release does
  // not do nothing. The native pipeline has no buffer: it stays at live. The
  // message shows only on a channel with an archive.
  if (wall < now - 1000) {
    if (liveEngineActive()) {
      try {
        videoPlayer.currentTime = liveBufferRange().start;
      } catch (_) { /* not seekable yet */
      }
    }
    if (archiveChannelIdx() >= 0) _flashTrickBadge('No archive at this time');
  }
  videoPlayer.play().catch(() => {});
}

/** Sends the seek of the short presses that waited for `seeked`. */
function _flushStep() {
  if (_stepWall !== null) {
    const w = _stepWall;
    _stepWall = null;
    _liveSeekToWall(w);
  }
  if (_stepPos !== null) {
    const p = _stepPos;
    _stepPos = null;
    _seekToPos(p);
    _playAfterSeek();
  }
}

/** Sends the step seek now, or after the seek that runs at this time. */
function _queueStep() {
  if (videoPlayer.seeking)
    videoPlayer.addEventListener('seeked', _flushStep, {once: true});
  else
    _flushStep();
}

/**
 * A short press of Left or Right in a player: 3 s on a live channel, 10 s in
 * VOD and catch-up.
 * @param {number} sign -1 for Left, 1 for Right.
 */
function playerStep(sign) {
  if (_liveTrick()) {
    if (liveEngine.engineWait) return;
    if (!liveEngineActive()) {
      // The native pipeline: Left goes into the archive of an archive channel
      if (sign < 0 && !liveLeftIntoArchive(3))
        _flashTrickBadge('Rewind is not available on this channel');
      return;
    }
    const lim = _liveScrubLimits();
    const base = _stepWall !== null ? _stepWall : _livePlayheadWall();
    const target = Math.max(lim.min, Math.min(lim.max, base + sign * 3000));
    if (target < lim.bufStart - 500) {
      _stepWall = null;  // the archive starts at once
      _liveSeekToWall(target);
      return;
    }
    _stepWall = target;
    _queueStep();
    showVodOsd();
    return;
  }
  const range = _seekRange();
  const end = isFinite(range.end) && range.end > 0 ? range.end - 1 : Infinity;
  const base = _stepPos !== null ? _stepPos : _playPos();
  _stepPos = Math.max(range.start, Math.min(end, base + sign * 10));
  _queueStep();
  showVodOsd();
}

function _startHold(dir) {
  if (_trickHoldDir) return;
  _stepPos = _stepWall = null;
  const live = _liveTrick();
  if (live) {
    if (liveEngine.engineWait) return;
    // The native pipeline plays at the live point: no fast forward
    if (dir === 'right' && !liveEngineActive()) {
      _flashTrickBadge('● Live');
      return;
    }
    const lim = _liveScrubLimits();
    if (lim.max - lim.min < 1000) {
      _flashTrickBadge(
          dir === 'left' ? 'Rewind is not available on this channel' :
                           '● Live');
      return;
    }
    _liveScrubWall = Math.max(lim.min, Math.min(lim.max, _livePlayheadWall()));
  }
  _trickHoldDir = dir;
  _trickHoldStart = Date.now();
  // The native live pipeline keeps playing: it has no buffer to pause in
  if (!live || liveEngineActive()) videoPlayer.pause();
  // Native speed playback only once the pipeline is attached and has described
  // the file
  if (vodPlay.active && vodPlay.ums && vodPlay.ums.mediaId &&
      vodPlay.ums.video && !_umsRateBroken) {
    startNativeRate(dir);
    return;
  }
  if (!live) _scrubPos = _playPos();
  if (vodPlay.osdTimer) {
    clearTimeout(vodPlay.osdTimer);
    vodPlay.osdTimer = null;
  }
  document.getElementById('vodOsd').classList.add('visible');
  const ramp = vodPlay.active ? _VOD_SCRUB_RAMP : _LIVE_SCRUB_RAMP;
  const sign = dir === 'left' ? -1 : 1;
  let lim = null, limAt = 0;  // live limits, read again each 500 ms
  const tick = () => {
    const speed = _getRampSpeed(ramp, Date.now() - _trickHoldStart);
    _showTrickBadge((sign < 0 ? '◀◀ ' : '▶▶ ') + speed + '×');
    if (live) {
      const now = Date.now();
      if (!limAt || now - limAt >= 500) {
        lim = _liveScrubLimits();
        limAt = now;
      }
      _liveScrubWall = Math.max(
          lim.min, Math.min(lim.max, _liveScrubWall + sign * speed * 100));
      updateLiveOsd();
      if (sign > 0 && _liveScrubWall >= lim.max) _stopHold();
      return;
    }
    let lo = 0, hi = Infinity;
    if (vodPlay.active) {
      const dur = (isFinite(videoPlayer.duration) && videoPlayer.duration) ||
          vodPlay.dur || 0;
      if (dur) hi = Math.max(0, dur - 1);
    } else {
      // Catch-up: the rewind stops at the start of the programme
      const r = _seekRange();
      lo = r.start;
      if (isFinite(r.end) && r.end > 0) hi = Math.max(lo, r.end - 1);
    }
    _scrubPos = Math.max(lo, Math.min(hi, _scrubPos + sign * speed * 0.1));
    updateVodOsd(_scrubPos);
    if ((sign > 0 && _scrubPos >= hi) || (sign < 0 && _scrubPos <= lo))
      _stopHold();
  };
  _showTrickBadge((sign < 0 ? '◀◀ ' : '▶▶ ') + ramp[0].speed + '×');
  _trickInterval = setInterval(tick, 100);
}

function _stopHold() {
  if (_trickInterval) {
    clearInterval(_trickInterval);
    _trickInterval = null;
  }
  videoPlayer.playbackRate = 1;
  _trickHoldDir = null;
  _trickHoldStart = 0;
  _hideTrickBadge();
  if (_nativeRate !== 0) {
    // VOD native speed playback: back to 1× with audio
    _nativeRate = 0;
    if (vodPlay.ums)
      umsCall(
          'setPlayRate',
          {mediaId: vodPlay.ums.mediaId, playRate: 1, audioOutput: true});
    // An ended file stays ended: play() starts it again from 0
    if (!videoPlayer.ended) videoPlayer.play().catch(() => {});
    if (vodPlay.active) showVodOsd();
    return;
  }
  if (_liveScrubWall !== null) {
    // Live: one seek to the virtual position (the buffer, the live point, or
    // the archive)
    const w = _liveScrubWall;
    _liveScrubWall = null;
    _liveSeekToWall(w);
    if (livePlayer.active) showVodOsd();
    return;
  }
  if (_scrubPos !== null) {
    // VOD and catch-up: one seek to the scrubbed position, then resume
    const target = _scrubPos;
    _scrubPos = null;
    _seekToPos(target);
    _playAfterSeek();
    if (playerActive()) showVodOsd();
    return;
  }
  if (!videoPlayer.ended) videoPlayer.play().catch(() => {});
}

/**
 * Stops a hold and the short presses with no seek. Use it when the player
 * closes or the channel changes.
 */
function _cancelHold() {
  _scrubPos = null;
  _liveScrubWall = null;
  _clearSteps();
  if (_isHolding()) _stopHold();
}

/** Removes the short presses that wait for `seeked`. */
function _clearSteps() {
  _stepPos = null;
  _stepWall = null;
  videoPlayer.removeEventListener('seeked', _flushStep);
}

function _isHolding() {
  return _trickHoldDir !== null;
}

const LANG_NAMES = {
  // Western Europe
  en: 'English',
  fr: 'French',
  de: 'German',
  it: 'Italian',
  es: 'Spanish',
  pt: 'Portuguese',
  nl: 'Dutch',
  sv: 'Swedish',
  da: 'Danish',
  fi: 'Finnish',
  nb: 'Norwegian',
  no: 'Norwegian',
  is: 'Icelandic',
  lb: 'Luxembourgish',
  ca: 'Catalan',
  gl: 'Galician',
  eu: 'Basque',
  mt: 'Maltese',
  cy: 'Welsh',
  ga: 'Irish',
  af: 'Afrikaans',
  // Eastern Europe
  ru: 'Russian',
  pl: 'Polish',
  cs: 'Czech',
  sk: 'Slovak',
  hu: 'Hungarian',
  ro: 'Romanian',
  uk: 'Ukrainian',
  bg: 'Bulgarian',
  hr: 'Croatian',
  sr: 'Serbian',
  sl: 'Slovenian',
  bs: 'Bosnian',
  mk: 'Macedonian',
  sq: 'Albanian',
  el: 'Greek',
  // Baltic
  lt: 'Lithuanian',
  lv: 'Latvian',
  et: 'Estonian',
  // Middle East / Central Asia
  ar: 'Arabic',
  he: 'Hebrew',
  fa: 'Persian',
  ur: 'Urdu',
  tr: 'Turkish',
  az: 'Azerbaijani',
  ka: 'Georgian',
  hy: 'Armenian',
  kk: 'Kazakh',
  uz: 'Uzbek',
  // South Asia
  hi: 'Hindi',
  bn: 'Bengali',
  ta: 'Tamil',
  te: 'Telugu',
  ml: 'Malayalam',
  mr: 'Marathi',
  gu: 'Gujarati',
  pa: 'Punjabi',
  si: 'Sinhala',
  ne: 'Nepali',
  // East / Southeast Asia
  zh: 'Chinese',
  ja: 'Japanese',
  ko: 'Korean',
  vi: 'Vietnamese',
  th: 'Thai',
  id: 'Indonesian',
  ms: 'Malay',
  tl: 'Filipino',
  my: 'Burmese',
  km: 'Khmer',
  // Africa
  sw: 'Swahili',
  am: 'Amharic',
  yo: 'Yoruba',
  ig: 'Igbo',
  ha: 'Hausa',
  so: 'Somali',
  // Americas
  ht: 'Haitian Creole',
  qu: 'Quechua',
  // Mongolian / misc
  mn: 'Mongolian'
};

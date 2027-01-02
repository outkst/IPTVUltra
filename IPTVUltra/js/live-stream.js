/**
 * @fileoverview The continuous MPEG-TS streams: 1 HTTP download, cut into
 * segments in memory, as a live playlist for Shaka Player. An Xtream live
 * channel, a .ts channel of an M3U playlist, and a .ts catch-up play this way.
 */

// ----- Continuous stream (Xtream live channels) -----
// The provider sends each Xtream live channel as HLS (.m3u8) and as 1 endless
// MPEG-TS stream (.ts). As HLS, each channel change gets a redirect, a
// playlist, and a full segment of approximately 10 s before the picture comes.
// The .ts stream starts with the last seconds of the channel at full speed.
// Thus, the app reads the .ts stream with 1 fetch, TsCutter cuts it at its key
// frames, and Shaka Player gets the segments from the memory of the app
// through the URL scheme `iptvts:`. All the functions of Shaka Player stay
// (rewind, captions, tracks), and the provider sees only 1 connection.
//
// When the .ts stream is not usable, tsStreamFailed() in live-engine.js plays
// the channel as HLS.
//
// Two other sources have only a .ts stream:
// - A .ts channel of an M3U playlist (`raw`).
// - The archive of a provider that does not send it as HLS (TsArchiveStream).
// When their stream is not usable, the native pipeline plays them. The native
// pipeline gives no rewind and no captions, and it can open more than 1
// connection to the same URL.
const TS_SCHEME = 'iptvts';
const TS_START_MS = 15 * 1000;  // no segment after this time: play as HLS
// After this time, the channel plays as HLS when the stream sent no data, or
// when its key frames are far apart: it does not get better.
const TS_NO_DATA_MS = 5 * 1000;
const TS_LONG_GOP_SECS = 4;
// A .ts channel of an M3U playlist can come from a tuner that starts slowly,
// and HLS is not available for it
const TS_RAW_NO_DATA_MS = 15 * 1000;
// A shorter answer with a length is a file, not a live stream. Some servers
// give a very large length for a live stream.
const TS_FILE_BYTES = 20 * 1000 * 1000 * 1000;
const TS_STALL_TICKS = 8;  // seconds without data, then a new connection
// The same, when the picture stops soon. A provider that sends the media in
// large parts gets more time.
const TS_STALL_DRY_TICKS = 4;
// The waits before each new connection of a stream that stopped. Data for
// TS_GOOD_MS restores the full number of connections.
const TS_RETRY_MS = [0, 1000, 2000, 4000, 8000];
const TS_GOOD_MS = 30 * 1000;
// A stream that stops again and again is not good, also when each connection
// sends media: more than TS_MAX_LOSSES in 1 minute, or the picture stopped
// TS_MAX_DRY times in TS_DRY_MS.
const TS_MAX_LOSSES = 8;
const TS_MAX_DRY = 2;
const TS_DRY_MS = 5 * 60 * 1000;
const TS_DRY_SECS = 0.6;  // Shaka Player stops the picture at 0.5 s
const TS_STALL_DRY_SECS = 1;
const TS_WAIT_SECS = 3;  // a buffer for a new connection
const TS_LAST_SECS = 10;  // the last media that a new connection sends again
// The memory for segments that Shaka Player did not get (a long pause). At
// this limit, the download stops. It starts again when most of them played.
const TS_WAITING_BYTES = 48 * 1000 * 1000;
const TS_REFILL_BYTES = 12 * 1000 * 1000;
// The memory for segments that Shaka Player has. It can get a segment again
// after a seek.
const TS_OLD_BYTES = 8 * 1000 * 1000;
// A provider without a fast start sends the media in real time. The first
// playlist then waits for more media, else the picture stops immediately.
const TS_SLOW_START_SECS = 3;
// A new connection sends the last seconds again at full speed: the maximum of
// this overlap, and the time in which it comes. After this time, old media is
// a relay that started again with a new clock.
const TS_OVERLAP_SECS = 120;
const TS_OVERLAP_MS = 5000;
// On a slow link, the overlap is longer: old media that comes faster than real
// time is not live.
const TS_OVERLAP_MAX_MS = 15 * 1000;
// The caption data is usually in each frame. Some channels have it only with
// the words, thus the app looks for it in the first segments.
const TS_CAPTION_SEGMENTS = 30;
// The URL of a stream -> the captions that it has (INSTREAM-ID values)
const _tsCaptions = new Map();
const TS_WRAP_SECS = TS_WRAP / TS_CLOCK;
// A refused channel plays as HLS until the time in this map
const _tsRefused = new Map();
const TS_REFUSED_MS = 5 * 60 * 1000;
// The origin of the provider -> its state (see tsProvider). All its channels
// play as HLS for TS_PROVIDER_MS after one of these results:
// - TS_PROVIDER_FAILS channels failed and no channel played: the provider has
//   no .ts streams, or a different device uses the account.
// - TS_PROVIDER_SLOW channels started in real time: HLS starts faster.
// - TS_PROVIDER_BAD channels stopped again and again, were refused at the
//   start, or had their key frames far apart. TS_BAD_RESET_MS of good playback
//   sets this count to 0.
const _tsProviders = new Map();
const TS_PROVIDER_FAILS = 3;
const TS_PROVIDER_SLOW = 2;
const TS_PROVIDER_BAD = 2;
const TS_PROVIDER_MS = 10 * 60 * 1000;
const TS_BAD_RESET_MS = 5 * 60 * 1000;
const TS_REAL_TIME = 1.2;  // media seconds in 1 s: not faster than real time

/**
 * Gives the state of a provider.
 * @param {string} url A URL of the provider.
 * @return {{played: boolean, failed: number, slow: number, bad: number,
 *     badUrl: string, hlsUntil: number}}
 */
function tsProvider(url) {
  const origin = url.replace(/^(\w+:\/\/[^/]+).*$/, '$1');
  let p = _tsProviders.get(origin);
  if (!p)
    _tsProviders.set(origin, p = {
      played: false,
      failed: 0,
      slow: 0,
      bad: 0,
      badUrl: '',
      hlsUntil: 0
    });
  return p;
}
/**
 * Counts a bad result of a provider.
 * @param {string} url The URL of the channel.
 * @param {string} what The count: 'failed', 'slow', or 'bad'.
 */
function tsProviderCount(url, what) {
  const p = tsProvider(url);
  if (what === 'bad') {
    if (p.badUrl === url) return;  // the same channel again
    p.badUrl = url;
  }
  p[what]++;
  if (p.hlsUntil ||
      !((!p.played && p.failed >= TS_PROVIDER_FAILS) ||
        p.slow >= TS_PROVIDER_SLOW || p.bad >= TS_PROVIDER_BAD))
    return;
  p.hlsUntil = Date.now() + TS_PROVIDER_MS;
  diagLog(`No continuous streams from this provider for 10 minutes (${
      p.failed} failed, ${p.slow} slow, ${p.bad} not stable)`);
}
/**
 * Tells if the channels of a provider play as HLS at this time.
 * @param {string} url A URL of the provider.
 * @return {boolean}
 */
function tsProviderHls(url) {
  const p = tsProvider(url);
  if (!p.hlsUntil) return false;
  if (Date.now() < p.hlsUntil) return true;
  // 1 new try: the same result again starts the time again
  p.hlsUntil = 0;
  p.failed = Math.min(p.failed, TS_PROVIDER_FAILS - 1);
  p.slow = Math.min(p.slow, TS_PROVIDER_SLOW - 1);
  p.bad = Math.min(p.bad, TS_PROVIDER_BAD - 1);
  p.badUrl = '';
  return false;
}
/**
 * Tells if the settings and the browser permit continuous streams.
 * @return {boolean}
 */
function tsStreamsOn() {
  return settings.xtreamStream === 'ts' &&
      typeof ReadableStream !== 'undefined' &&
      typeof AbortController !== 'undefined';
}
// The .ts channels of M3U playlists. An Xtream provider also gives an M3U
// playlist with URLs that have no extension: /user/pass/1234.
const TS_RAW_PATH = /^https?:\/\/[^?#]+\.ts(\?|#|$)/i;
const TS_RAW_QUERY = /^https?:\/\/[^#]*[?&](type|output)=(ts|mpegts)(&|#|$)/i;
const TS_RAW_XTREAM = /^https?:\/\/[^/?#]+\/(live\/)?[^/?#]+\/[^/?#]+\/\d+$/i;
/**
 * Tells if a URL of a live channel is an MPEG-TS stream, not HLS.
 * @param {string} url
 * @return {boolean}
 */
function isRawTsUrl(url) {
  // fetch() refuses a URL with a user name
  return !isHlsUrl(url) && !/^\w+:\/\/[^/?#]*@/.test(url) &&
      (TS_RAW_PATH.test(url) || TS_RAW_QUERY.test(url) ||
       TS_RAW_XTREAM.test(url));
}
/**
 * Gives the URL of the continuous stream of a live channel.
 * @param {string} url The URL of the channel.
 * @return {string} The .ts URL, or '' when the channel plays as HLS, or on the
 *     native pipeline.
 */
function tsLiveUrl(url) {
  const raw = isRawTsUrl(url);
  if (!tsStreamsOn() || !(raw || XTREAM_LIVE_HLS.test(url))) return '';
  if ((_tsRefused.get(url) || 0) > Date.now()) return '';
  if (tsProviderHls(url)) return '';
  return raw ? url : url.replace(XTREAM_LIVE_HLS, '$1.ts');
}
/** Lets each channel try its continuous stream again. */
function tsForgetFailures() {
  _tsRefused.clear();
  _tsProviders.clear();
  _catchupTsBad.clear();
}

let _tsStreams = 0;    // the number of the last stream
let _tsStream = null;  // the stream that plays

/**
 * Tells if 2 segments are the same media. A relay can start each connection
 * with the same clock, thus the start time is not sufficient.
 * @param {!Object} a
 * @param {!Object} b
 * @return {boolean}
 */
function tsSameData(a, b) {
  if (a.start !== b.start || a.data.length !== b.data.length) return false;
  for (let i = 0; i < a.data.length; i += 61)
    if (a.data[i] !== b.data[i]) return false;
  return true;
}

/** The continuous stream of 1 channel, as a live playlist. */
class TsLiveStream {
  /**
   * @param {string} url The URL of the .ts stream.
   * @param {function(!TsLiveStream, string, boolean)} onFail Gets the reason,
   *     and true when a new try cannot help.
   * @param {function(number): boolean} canWait Tells if the picture continues
   *     without the stream for a number of seconds (a pause, or a buffer).
   */
  constructor(url, onFail, canWait) {
    this.id = ++_tsStreams;
    this.url = url;
    this.playlistUrl = `${TS_SCHEME}://live/${this.id}/index.m3u8`;
    this.bytes = 0;
    this.connections = 0;
    /** True for a .ts channel that has no HLS. */
    this.raw = false;
    /** True for a catch-up. */
    this.archive = false;
    /** True when all the media came: only for a catch-up. */
    this.finished = false;
    this._onFail = onFail;
    this._canWait = canWait;
    this._stopped = false;
    this._hidden = false;
    /** True when a long pause stopped the download: the end is not live. */
    this.full = false;
    this._segments = [];  // {seq, data, start, duration, discontinuity, sent}
    this._seq = 0;
    this._started = false;      // true after the first playlist
    this._main = null;          // the first playlist (see firstPlaylist)
    this._removedBreaks = 0;    // the discontinuities before the first segment
    this._served = -1;          // the last segment of the last playlist
    this._waiting = new Set();  // the playlist requests: {resolve, reject}
    this._end = -1;             // the DTS at the end of the last segment (s)
    this._abort = null;         // stops the connection
    this._failed = false;
    /** True after an answer of the server that was not an error. */
    this.answered = false;
    /** True when the channel has DVB or teletext subtitles. */
    this.subtitles = false;
    this.startedAt = Date.now();
    // The clock time of the last media when no connection sends media, or 0
    this._lostAt = 0;
    this._total = 0;  // the media time at the end of the last segment (s)
    this._gaps = [];  // {at, lag}: the seconds that are missing at a media time
    this._tries = 0;
    this._same = 0;      // the connections that sent only old media
    this._losses = [];   // the times of the connections that stopped
    this._dry = [];      // the times when the picture stopped
    this._lossSeq = -1;  // the segment after the last loss
    this._drySeq = -1;
    this._retryTimer = 0;
    this._idle = 0;
    this._longestIdle = 0;
    this._cutter = null;
    this._firstByteAt = 0;
    this._addAt = 0;  // the time of the last segment of the cutter
    this._goodFrom = 0;
    this._startTimer = 0;
    this._tick = 0;
    this._held = null;   // {promise, release} while the download waits
    this._first = null;  // the first segment of a .ts channel
    this._newConnection = false;
  }

  /** @return {boolean} True after the first segment. */
  get played() {
    return this._seq > 0;
  }

  /** Opens the stream. */
  start() {
    if (this._stopped || this._tick) return;
    this._tick = setInterval(() => {
      if (!this._abort || this._held) return;
      if (this._firstByteAt &&
          performance.now() - this._firstByteAt > TS_BAD_RESET_MS) {
        const p = tsProvider(this.url);
        p.bad = 0;
        p.badUrl = '';
      }
      // A tuner or an archive starts slowly. Before the first picture,
      // _limitStart() has the time limit.
      if ((this.raw || (this.archive && !this._started)) &&
          !this._firstByteAt &&
          (!this._started || ++this._idle < TS_RAW_NO_DATA_MS / 1000))
        return;
      if (++this._idle >= TS_STALL_TICKS ||
          (this._seq &&
           this._idle >= Math.max(TS_STALL_DRY_TICKS, this._longestIdle + 2) &&
           !this._canWait(TS_STALL_DRY_SECS)))
        this._lost('no data');
    }, 1000);
    if (this._hidden) return;  // show() connects
    this._limitStart();
    this._connect();
  }

  /** Limits the time to the first playlist. */
  _limitStart() {
    clearTimeout(this._startTimer);
    const fail = () => this._fail('no picture', this.raw);
    this._startTimer = setTimeout(() => {
      const secs = !this._seq && this._firstByteAt && this._cutter ?
          this._cutter.mediaSecs :
          0;
      if (secs > TS_LONG_GOP_SECS) this._count('bad');
      if (!this._firstByteAt || secs > TS_LONG_GOP_SECS)
        fail();
      else
        this._startTimer = setTimeout(fail, TS_START_MS - TS_NO_DATA_MS);
    }, this.raw ? TS_RAW_NO_DATA_MS : TS_NO_DATA_MS);
  }

  /**
   * Counts a bad result of the provider.
   * @param {string} what See tsProviderCount.
   */
  _count(what) {
    // A server in the home network sends in real time. HLS is not available,
    // and the native pipeline is not faster.
    if (this.raw && what === 'slow') return;
    tsProviderCount(this.url, what);
  }

  /** @return {string} The URL of the next connection. */
  _address() {
    return this.url;
  }

  /** Stops the download and removes the segments. */
  stop() {
    if (this._stopped) return;
    this._stopped = true;
    clearTimeout(this._startTimer);
    clearTimeout(this._retryTimer);
    clearInterval(this._tick);
    this._disconnect();
    this._segments = [];
    for (const w of this._waiting) w.reject();
    this._waiting.clear();
  }

  /**
   * Closes the connection while the app is hidden: a different device or app
   * can then use the account.
   */
  hide() {
    if (this._stopped || this._hidden) return;
    this._hidden = true;
    this._noteLost();
    clearTimeout(this._retryTimer);
    clearTimeout(this._startTimer);
    this._disconnect();
  }

  /** Connects again when the app is in the front. */
  show() {
    if (this._stopped || !this._hidden) return;
    this._hidden = false;
    this._tries = 0;
    if (!this._tick) return;  // start() connects
    if (!this._started) this._limitStart();
    if (!this.full) this._connect();
  }

  _disconnect() {
    const abort = this._abort;
    this._abort = null;
    this._cutter = null;
    if (abort) abort.abort();
  }

  async _connect() {
    if (this._stopped || this._hidden || this._failed) return;
    const abort = new AbortController();
    this._abort = abort;
    this.connections++;
    this._newConnection = true;
    const firstSeq = this._seq;
    this._idle = 0;
    this._firstByteAt = 0;
    const cutter = new TsCutter({
      onSegment: s => {
        if (this._cutter === cutter) this._add(s);
      },
      onError: reason => {
        if (this._cutter !== cutter) return;
        // Some providers send a text page for "too many connections". A
        // provider with .ts streams gets the same new tries as for an error.
        if (reason === 'not-ts' &&
            (this.archive || tsProvider(this.url).played))
          this._lost('the answer is not MPEG-TS', true);
        else
          this._fail(reason, true);
      }
    });
    this._cutter = cutter;
    try {
      const r = await fetch(
          this._address(), {signal: abort.signal, cache: 'no-store'});
      if (this._abort !== abort) return;
      if (!r.ok) {
        // A wrong URL or format does not get better. Other answers can be the
        // connection of the previous channel that the provider still counts.
        if (!this._seq && [400, 404, 405, 406, 410, 415].includes(r.status))
          this._fail(`HTTP ${r.status}`, true);
        else
          this._lost(`HTTP ${r.status}`, r.status < 500 || r.status === 509);
        return;
      }
      this.answered = true;
      // The black picture of an event that did not start: as HLS, the app
      // tells why there is no picture
      if (HLS_PLACEHOLDER_SEGMENT.test(r.url || '')) {
        this._fail('placeholder', true);
        return;
      }
      if (/mpegurl/i.test(r.headers.get('content-type') || '') || !r.body) {
        this._fail('the answer is not a stream', true);
        return;
      }
      const length = +r.headers.get('content-length') || 0;
      // A text page is an error of the provider: the cutter finds it
      if (this.raw && length > 0 && length < TS_FILE_BYTES &&
          !/^text|json/i.test(r.headers.get('content-type') || '')) {
        this._fail('the answer is a file, not a live stream', true);
        return;
      }
      const reader = r.body.getReader();
      for (;;) {
        const {done, value} = await reader.read();
        if (this._abort !== abort) return;
        if (done) break;
        if (!value.length) continue;
        if (this._firstByteAt)
          this._longestIdle = Math.max(this._longestIdle, this._idle);
        this._idle = 0;
        this.bytes += value.length;
        if (!this._firstByteAt)
          this._firstByteAt = this._goodFrom = performance.now();
        cutter.push(value);
        if (this._abort !== abort || this._hasMoreTracks()) return;
        if (this._tries && performance.now() - this._goodFrom > TS_GOOD_MS)
          this._tries = 0;
        this._answer();
        // No segment: the key frames are far apart, and this does not change
        if (this.raw && !this._seq && cutter.mediaSecs > TS_LONG_GOP_SECS &&
            performance.now() - this._firstByteAt > TS_NO_DATA_MS) {
          this._fail('the key frames are far apart', true);
          return;
        }
        if (this._held) {
          // The provider waits too, because the app does not read
          await this._held.promise;
          if (this._abort !== abort) return;
          this._idle = 0;
        }
      }
      if (this._closed(cutter, firstSeq)) return;
      // An error page that is not MPEG-TS gives an error. After the start, the
      // new connection sends the last segment again, and complete.
      if (!this._seq) cutter.flush();
      if (this._abort !== abort) return;
      if (firstSeq && this._seq === firstSeq && cutter.mediaSecs > 0 &&
          ++this._same > 1) {
        // A short clip that starts again at each connection
        this._fail('the provider sends the same media again', false);
        return;
      }
      this._lost('the provider closed the stream');
    } catch (e) {
      if (this._abort === abort)
        this._lost(`network error (${e && e.message || e})`);
    }
  }

  /**
   * Does the work for a connection that the provider closed without an error.
   * @param {!TsCutter} cutter The cutter of the connection.
   * @param {number} firstSeq The number of the next segment at its start.
   * @return {boolean} True when no more work is necessary.
   */
  _closed(cutter, firstSeq) {
    return false;
  }

  /**
   * Connects again after the connection stopped.
   * @param {string} reason
   * @param {boolean=} refused True when the provider refused the connection.
   */
  _lost(reason, refused = false) {
    this._noteLost();
    this._disconnect();
    if (this._seq && this._stopsAgain()) {
      this._failAgain(reason);
      return;
    }
    // Before the first picture, and when the buffer is almost empty, HLS is
    // faster than many new tries. A .ts channel has no HLS, and the provider
    // can count the connection of the previous channel for some seconds.
    const busy = this.raw && refused && !this._seq;
    if (this._tries >= (busy ? 4 : 2) &&
        !(this._seq && this._canWait(TS_WAIT_SECS))) {
      // The provider counts the connection of the previous channel longer than
      // the app can wait
      if (!this._seq && refused && !this.raw && tsProvider(this.url).played)
        this._count('bad');
      this._fail(reason, false);
      return;
    }
    // The first try without a wait is only for a stream that played. Then the
    // longest wait comes again and again, but not longer than the buffer.
    const n = Math.min(this._tries, TS_RETRY_MS.length - 1);
    let wait = TS_RETRY_MS[this._seq ? n : busy ? Math.max(1, n) : 1];
    if (this._seq && !this._canWait(wait / 1000 + TS_WAIT_SECS))
      wait = Math.min(wait, 1000);
    this._tries = this._seq || busy ? n + 1 : 2;
    diagLog(`Continuous stream: ${reason}, connects again`);
    this._retryTimer = setTimeout(() => this._connect(), wait);
  }

  /** Keeps the clock time of the last media. */
  _noteLost() {
    if (this._seq && !this._lostAt) this._lostAt = Date.now();
  }

  /**
   * Notes the media that is missing before a new segment.
   * @param {number} gap The seconds between the 2 segments, from their clock.
   * @param {number} late The age of the segment when its clock is new (s).
   */
  _noteGap(gap, late) {
    if (!this._lostAt) return;
    const away = (Date.now() - this._lostAt) / 1000;
    this._lostAt = 0;
    // A new clock: the provider sends the last seconds again
    const lag = gap > -1 && gap < away + 30 ? gap : away - late;
    if (lag > 1) this._gaps.push({at: this._total, lag});
  }

  /**
   * Gives the time that a position of the stream is older than its distance
   * from the last segment: a long pause stops the download, and then the last
   * segment is not live.
   * @param {number} t The media time (s).
   * @return {number} The time (s).
   */
  lag(t) {
    let secs = this._lostAt ? (Date.now() - this._lostAt) / 1000 : 0;
    for (const g of this._gaps)
      if (t < g.at) secs += g.lag;
    return secs;
  }

  /**
   * The inverse of lag().
   * @param {number} t The media time of a position, without the lag (s).
   * @return {number} The media time (s).
   */
  withLag(t) {
    if (this._lostAt) t += (Date.now() - this._lostAt) / 1000;
    for (let i = this._gaps.length - 1; i >= 0; i--) {
      const g = this._gaps[i];
      if (t < g.at) t = Math.min(g.at, t + g.lag);
    }
    return t;
  }

  /** @param {string} reason The reason of the last loss. */
  _failAgain(reason) {
    this._count('bad');
    this._fail(`${reason}, again and again`, false);
  }

  /**
   * Counts 1 time for each loss that the picture stopped: at the loss, or
   * before the new connection sent new media.
   */
  _noteDry() {
    if (this._drySeq === this._lossSeq || this._canWait(TS_DRY_SECS)) return;
    this._drySeq = this._lossSeq;
    const now = performance.now();
    this._dry = this._dry.filter(t => now - t < TS_DRY_MS);
    this._dry.push(now);
  }

  /**
   * Counts a connection that sent new media and stopped.
   * @return {boolean} True when the stream stops again and again.
   */
  _stopsAgain() {
    // Only 1 time for each part of the stream: a network failure has many
    // losses
    if (this._lossSeq === this._seq) return false;
    this._lossSeq = this._seq;
    const now = performance.now();
    this._losses = this._losses.filter(t => now - t < 60 * 1000);
    this._losses.push(now);
    this._noteDry();
    return this._losses.length > TS_MAX_LOSSES ||
        this._dry.length >= TS_MAX_DRY;
  }

  /**
   * @param {string} reason
   * @param {boolean} refused True when a new try cannot help.
   */
  _fail(reason, refused) {
    if (this._stopped) return;
    this._failed = true;
    this._disconnect();
    clearTimeout(this._retryTimer);
    clearTimeout(this._startTimer);
    clearInterval(this._tick);
    this._onFail(this, reason, refused);
  }

  /**
   * Tells if the previous connection sent this segment too.
   * @param {!Object} s The segment.
   * @param {number} gap The seconds between the last segment and this one, or
   *     NaN for the first segment.
   * @param {number} age The time after the first byte of the connection (ms).
   * @param {boolean} fast True when it came faster than real time.
   * @return {boolean}
   */
  _isOld(s, gap, age, fast) {
    return !s.discontinuity && gap > -TS_OVERLAP_SECS &&
        gap + s.duration <= 0.05 &&
        (age < TS_OVERLAP_MS || (fast && age < TS_OVERLAP_MAX_MS));
  }

  /**
   * Gives a source to the native pipeline when Shaka Player cannot play all its
   * tracks.
   * @return {boolean} True when the stream stopped.
   */
  _hasMoreTracks() {
    const c = this._cutter;
    if (this._seq || !(this.raw || this.archive) || !c) return false;
    this.subtitles = c.subtitles;
    if (c.languages.size < 2 && !(c.subtitles && settings.subAuto))
      return false;
    this._fail('more tracks than Shaka Player can play', true);
    return true;
  }

  /**
   * Adds a segment of the cutter.
   * @param {!Object} s
   */
  _add(s) {
    if (this._hasMoreTracks()) return;
    let discontinuity = s.discontinuity, gap = NaN;
    const now = performance.now(), age = now - this._firstByteAt;
    const fast = s.duration * 1000 >
        TS_REAL_TIME * (now - Math.max(this._addAt, this._firstByteAt));
    this._addAt = now;
    if (this._end >= 0) {
      // The provider sends the last seconds again after a new connection. The
      // clock has 33 bits.
      gap = (s.start - this._end) % TS_WRAP_SECS;
      if (gap > TS_WRAP_SECS / 2) gap -= TS_WRAP_SECS;
      if (gap < -TS_WRAP_SECS / 2) gap += TS_WRAP_SECS;
    }
    if (this._isOld(s, gap, age, fast)) return;
    if (this.raw) {
      // A file with no length: a new connection starts at its first frame
      if (!this._seq) this._first = s;
      if (this._newConnection && this._seq && tsSameData(s, this._first)) {
        this._fail('the answer is a file, not a live stream', true);
        return;
      }
      this._newConnection = false;
    }
    if (Math.abs(gap) > 0.1) discontinuity = true;
    // The start of a connection can be media of the last seconds
    this._noteGap(gap, fast ? TS_LAST_SECS : s.duration);
    this._total += s.duration;
    this._end = (s.start + s.duration) % TS_WRAP_SECS;
    if (!this._seq && !this.archive) tsProvider(this.url).played = true;
    // Some providers close each connection after some minutes: new media shows
    // that the stream is good. The next wait is 1 s, not 0.
    this._tries = Math.min(this._tries, 1);
    this._same = 0;
    if (this._seq && this._seq === this._lossSeq) {
      this._noteDry();
      if (this._dry.length >= TS_MAX_DRY) {
        this._failAgain('the picture stopped');
        return;
      }
    }
    if (this._seq < TS_CAPTION_SEGMENTS) {
      let found = _tsCaptions.get(this.url);
      if (!found) _tsCaptions.set(this.url, found = new Set());
      tsFindCaptions(s.data, found);
    }
    this._segments.push({
      seq: this._seq++,
      data: s.data,
      duration: s.duration,
      discontinuity,
      sent: false
    });
    this._trim();
    this._answer();
  }

  /**
   * Removes old segments, and stops the download when too many segments wait.
   * The segments to the last one that Shaka Player got are old, also when it
   * did not get all of them.
   */
  _trim() {
    const list = this._segments;
    let old = 0, waiting = 0;
    for (const s of list) {
      waiting += s.data.length;
      if (s.sent) {
        old += waiting;
        waiting = 0;
      }
    }
    while (list.length > 4 && old > TS_OLD_BYTES) {
      const s = list.shift();
      old -= s.data.length;
      if (s.discontinuity) this._removedBreaks++;
    }
    this._limit(waiting);
  }

  /**
   * Stops or continues the download.
   * @param {number} waiting The bytes that Shaka Player did not get.
   */
  _limit(waiting) {
    if (waiting > TS_WAITING_BYTES && !this.full) {
      this.full = true;
      this._noteLost();
      this._disconnect();
      diagLog('Continuous stream: the memory is full, the download stops');
    } else if (this.full && waiting < TS_REFILL_BYTES) {
      this.full = false;
      this._tries = 0;
      this._connect();
    }
  }

  /** Answers the playlist requests when there is a new segment. */
  _answer() {
    if (!this._waiting.size || !this._segments.length ||
        (this._seq - 1 <= this._served && !this.finished))
      return;
    if (!this._started) {
      if (!this.finished && !this._ready()) return;
      this._started = true;
      clearTimeout(this._startTimer);
    }
    const text = this._playlist();
    this._served = this._seq - 1;
    for (const w of this._waiting) w.resolve(text);
    this._waiting.clear();
  }

  /**
   * @return {boolean} True when the playback can start: the media comes faster
   *     than real time, or there is sufficient media.
   */
  _ready() {
    let secs = 0;
    for (const s of this._segments) secs += s.duration;
    const speed = this._cutter ? this._cutter.mediaSecs * 1000 /
            Math.max(1, performance.now() - this._firstByteAt) :
                                 0;
    const fast = speed > 2;
    if (!fast && secs < TS_SLOW_START_SECS && this._cutter) return false;
    const p = tsProvider(this.url);
    if (speed >= TS_REAL_TIME)
      p.slow = 0;
    else if (this._slowLink())
      diagLog('Continuous stream: the network is not faster than the channel');
    else
      this._count('slow');
    return true;
  }

  /**
   * @return {boolean} True when the channel needs most of the download speed
   *     that Shaka Player measured: HLS is then not faster.
   */
  _slowLink() {
    const secs = this._cutter ? this._cutter.mediaSecs : 0;
    return secs > 0 && _shakaSpeed > 0 &&
        this.bytes * 8 / secs > _shakaSpeed * 0.6;
  }

  /** @return {string} The media playlist. */
  _playlist() {
    const list = this._segments;
    const longest = Math.max(...list.map(s => s.duration));
    const out = [
      '#EXTM3U', '#EXT-X-VERSION:6',
      `#EXT-X-TARGETDURATION:${Math.ceil(longest)}`,
      `#EXT-X-MEDIA-SEQUENCE:${list[0].seq}`,
      `#EXT-X-DISCONTINUITY-SEQUENCE:${this._removedBreaks}`,
      '#EXT-X-INDEPENDENT-SEGMENTS'
    ];
    for (const s of list) {
      if (s.discontinuity) out.push('#EXT-X-DISCONTINUITY');
      out.push(
          `#EXTINF:${s.duration.toFixed(5)},`,
          `${TS_SCHEME}://live/${this.id}/${s.seq}.ts`);
    }
    if (this.finished) out.push('#EXT-X-ENDLIST');
    return out.join('\n') + '\n';
  }

  /**
   * Gives the answer for the URL of the first playlist. Shaka Player gets a
   * media playlist again at each update, and it does not accept a multivariant
   * playlist there. Thus, the type of the first answer stays.
   * @return {string} The multivariant playlist, or '' for the media playlist.
   */
  firstPlaylist() {
    if (this._main === null) {
      this._main = this.mainPlaylist();
      // The media playlist is the next request: it must not wait
      if (this._main) this._served = -1;
    }
    return this._main;
  }

  /**
   * Gives the multivariant playlist. Shaka Player finds the
   * captions of a channel only in the first segment that it gets, and a short
   * segment can have no words. Thus, a multivariant playlist gives the captions
   * that the app found.
   * @return {string} The playlist, or '' when there are no captions.
   */
  mainPlaylist() {
    const ids = [...(_tsCaptions.get(this.url) || [])].sort();
    // Automatic subtitles: captions that start later need their track now
    if (!ids.length && settings.subAuto) ids.push('CC1');
    if (!ids.length) return '';
    return [
      '#EXTM3U',
      ...ids.map(
          id => `#EXT-X-MEDIA:TYPE=CLOSED-CAPTIONS,GROUP-ID="cc",NAME="${
              id.replace('SERVICE', 'svc')}",INSTREAM-ID="${id}"`),
      '#EXT-X-STREAM-INF:BANDWIDTH=5000000,CLOSED-CAPTIONS="cc"',
      `${TS_SCHEME}://live/${this.id}/media.m3u8`, ''
    ].join('\n');
  }

  /**
   * Gives the next playlist. The promise waits for a new segment, thus Shaka
   * Player gets each segment immediately.
   * @return {{promise: !Promise<string>, cancel: function()}}
   */
  playlist() {
    let w = null;
    const promise = new Promise((resolve, reject) => w = {resolve, reject});
    if (this._stopped) {
      w.reject();
    } else {
      this._waiting.add(w);
      this._answer();
    }
    return {
      promise,
      cancel: () => {
        this._waiting.delete(w);
        w.reject();
      }
    };
  }

  /**
   * @param {number} seq The number of the segment.
   * @return {?Uint8Array} The data, or null when the segment is not in memory.
   */
  segment(seq) {
    const s = this._segments.find(x => x.seq === seq);
    if (!s || !s.data.length) return null;
    if (!s.sent) {
      s.sent = true;
      this._trim();
    }
    return s.data;
  }

  /** @return {string} The line for Diagnostics. */
  statsLine() {
    const held = this._segments.reduce((n, s) => n + s.data.length, 0);
    return `Continuous stream: ${(this.bytes / 1e6).toFixed(1)} MB · ${
        this._seq} segments · ${this.connections} connection${
        this.connections === 1 ?
            '' :
            's'} · ${(held / 1e6).toFixed(1)} MB in memory`;
  }
}

// ----- Catch-up from a .ts archive -----
// The archive of a provider gives a programme as 1 .ts download. Its URL has a
// start minute and a length in minutes, and no other position is possible.
// Thus, a seek out of the buffer opens the archive again at the minute of the
// target, and the app removes the media before the target.
//
// The archive comes faster than real time. When much media waits for Shaka
// Player, the app does not read the answer, and the provider waits.
const TS_ARCHIVE_START_MS = 20 * 1000;  // no picture: the native pipeline
const TS_ARCHIVE_HOLD_BYTES = 24 * 1000 * 1000;
// A seek removes the media before its target for this time. On a slow link,
// the picture then starts before the target.
const TS_ARCHIVE_SKIP_MS = 3000;
// The last seconds of a programme can be missing in the archive
const TS_ARCHIVE_END_SECS = 15;
// The provider counts the previous connection for some seconds
const TS_ARCHIVE_TRIES = 4;
// The same, while the buffer has media (a network failure, or a pause)
const TS_ARCHIVE_MAX_TRIES = 50;
// The media before the end, when the target is after it
const TS_ARCHIVE_LAST_SECS = 10;
// The clock of the media is correct when it agrees with the minute of the URL
const TS_ARCHIVE_CLOCK_SECS = 15;
const TS_ARCHIVE_SMALL_SECS = 15;  // the media of a connection that is small
const TS_ARCHIVE_SMALL_MAX = 6;

/** The archive of 1 programme, as a playlist that grows and then ends. */
class TsArchiveStream extends TsLiveStream {
  /**
   * @param {string} url The URL of the full programme.
   * @param {function(number): {url: string, from: number}} at Gives the
   *     archive URL for a position in the programme, and the position where
   *     its media starts (s).
   * @param {number} dur The length of the programme (s).
   * @param {number} target The position where the picture starts (s).
   * @param {function(!TsLiveStream, string, boolean)} onFail
   * @param {function(number): boolean} canWait
   */
  constructor(url, at, dur, target, onFail, canWait) {
    super(url, onFail, canWait);
    this.archive = true;
    this.dur = dur;
    /** The position in the programme where the media time is 0. */
    this.base = target;
    /** The position in the programme after the last segment. */
    this.end = target;
    this._at = at;
    this._target = target;
    this._from = 0;        // the position at the start of the connection
    this._next = 0;        // the position of its next segment
    this._joined = false;  // true after its first new segment
    this._reopen = false;  // true when a connection closed during a hold
    this._before = [];     // the last segments before the target
    this._shorts = 0;      // the connections that did not come to the target
    this._loaded = false;  // true after the start of Shaka Player
    this._endBefore = 0;   // `end` at the start of the connection
    this._small = 0;       // the connections that gave only a little media
  }

  /** @return {boolean} True while the download waits. */
  get held() {
    return !!this._held;
  }

  /**
   * @return {boolean} True while a new connection sends media that the app has
   *     already.
   */
  get overlaps() {
    return this._seq > 0 && !!this._abort && !this._joined;
  }

  _limitStart() {
    clearTimeout(this._startTimer);
    this._startTimer =
        setTimeout(() => this._fail('no picture', false), TS_ARCHIVE_START_MS);
  }

  // The results of an archive tell nothing about the live channels
  _count(what) {}

  _address() {
    const a = this._at(this._seq ? this.end : this._target);
    this._endBefore = this.end;
    this._from = this._next = a.from;
    this._joined = this._reopen = false;
    this._before = [];
    return a.url;
  }

  stop() {
    super.stop();
    this._release();
  }

  show() {
    if (this.finished) {
      this._hidden = false;
      return;
    }
    super.show();
  }

  _isOld(s, gap, age, fast) {
    const at = this._next;
    this._next += s.duration;
    if (!this._seq) {
      if (at + s.duration <= this._target && age < TS_ARCHIVE_SKIP_MS) {
        this._before.push(s);
        let secs = this._before.reduce((n, x) => n + x.duration, 0);
        while (secs > TS_ARCHIVE_LAST_SECS && this._before.length > 1)
          secs -= this._before.shift().duration;
        return true;
      }
      this._joined = true;
      this.base = this.end = at;
    } else if (!this._joined) {
      // The clock of the media is exact, but it can start again in each answer
      if (Math.abs(gap - (at - this.end)) < TS_ARCHIVE_CLOCK_SECS ?
              gap + s.duration <= 0.05 :
              at + s.duration <= this.end + 0.05)
        return true;
      this._joined = true;
    }
    return false;
  }

  _add(s) {
    const n = this._seq;
    super._add(s);
    if (this._seq === n) return;
    this.end += s.duration;
    this._tries = 0;
  }

  _trim() {
    // Before the start, Shaka Player reads the codecs in a later segment. The
    // playback then starts at the first one.
    if (this._loaded)
      super._trim();
    else
      this._limit(this._segments.reduce((n, s) => n + s.data.length, 0));
  }

  /** @return {boolean} True after the start of Shaka Player. */
  get started() {
    return this._loaded;
  }

  /** Tells that Shaka Player started: old segments can go away. */
  loaded() {
    this._loaded = true;
    // Only the segment for the codecs went out. Shaka Player gets it again.
    for (const s of this._segments) s.sent = false;
    this._trim();
  }

  /**
   * Ends the programme when the connection sent its last media.
   * @param {boolean} closed True when the provider closed the connection.
   * @return {boolean} True when the programme ended.
   */
  _endHere(closed) {
    const cutter = this._cutter, abort = this._abort;
    if (!cutter || cutter.error) return false;
    const secs = cutter.mediaSecs, last = this.dur - TS_ARCHIVE_END_SECS;
    const near = (secs > 0 && this._from + secs >= last) ||
        (this._seq > 0 && this.end >= last);
    // The archive stops before the target. A new connection gives the same.
    const short =
        closed && !this._seq && secs > 0 && ++this._shorts >= TS_ARCHIVE_TRIES;
    if (!near && !short) return false;
    cutter.flush();
    if (this._abort !== abort) return true;
    if (!this._seq) {
      // The target is after the last media: the last seconds play
      const list = this._before;
      this._before = [];
      this._target = -Infinity;
      this._next -= list.reduce((n, s) => n + s.duration, 0);
      for (const s of list) this._add(s);
    }
    if (!this._seq) return false;
    this._finish();
    return true;
  }

  /**
   * The programme ends, or the provider closed the connection before its end.
   */
  _closed(cutter, firstSeq) {
    if (this._endHere(true)) return true;
    if (this._seq === firstSeq) {
      // The archive has no more media: 2 connections sent only old media
      if (!firstSeq || !cutter.mediaSecs) return false;
      if (++this._same < 2)
        this._lost('the provider closed the stream');
      else
        this._finish();
      return true;
    }
    this._disconnect();
    const wait = this._growWait();
    if (this._held)
      this._reopen = true;
    else if (wait < 0)
      this._finish();
    else if (wait)
      this._retryTimer = setTimeout(() => this._connect(), wait);
    else
      this._connect();
    return true;
  }

  /**
   * Gives the wait before the next connection, if the archive grows: then each
   * connection gives only a little media.
   * @return {number} The time (ms), or 0. After a rewind to the newest media,
   *     -1: the stream ends, and the app waits for a full minute of media
   *     (catchupContinues). Then the buffer is sufficient for longer waits.
   */
  _growWait() {
    this._small = this.end - this._endBefore < TS_ARCHIVE_SMALL_SECS ?
        this._small + 1 :
        0;
    if (this._small < 2) return 0;
    if (this._canWait(2 * TS_WAIT_SECS)) return 5000;
    const c = catchup;
    const newest = !!c && c.follow &&
        Date.now() - c.prog.start - this.end * 1000 < CATCHUP_LATE_MS;
    return newest && this._small >= TS_ARCHIVE_SMALL_MAX ? -1 : 1000;
  }

  _lost(reason, refused = false) {
    if (this._endHere(false)) return;
    const wait = this._seq && this.end > this._endBefore ? this._growWait() : 0;
    if (wait < 0) {
      this._finish();
      return;
    }
    this._disconnect();
    const n = this._tries++;
    // After the last media, a provider answers with an error or with no data
    const gone = this._seq > 0 && /^HTTP 4(04|10)|closed/.test(reason);
    if (n >= TS_ARCHIVE_TRIES &&
        (gone || n >= TS_ARCHIVE_MAX_TRIES ||
         !(this._seq && this._canWait(TS_WAIT_SECS)))) {
      if (gone)
        this._finish();
      else
        this._fail(reason, false);
      return;
    }
    diagLog(`Catch-up stream: ${reason}, connects again`);
    this._retryTimer = setTimeout(
        () => this._connect(),
        Math.max(wait, TS_RETRY_MS[Math.min(n + 1, TS_RETRY_MS.length - 1)]));
  }

  /** All the media came: the playlist gets its end. */
  _finish() {
    this._disconnect();
    clearTimeout(this._retryTimer);
    clearTimeout(this._startTimer);
    clearInterval(this._tick);
    this.finished = true;
    this._answer();
  }

  _limit(waiting) {
    if (waiting > TS_ARCHIVE_HOLD_BYTES) {
      if (this._held) return;
      let release = null;
      const promise = new Promise(r => release = r);
      this._held = {promise, release};
    } else if (this._held && waiting < TS_REFILL_BYTES) {
      this._release();
      if (!this._reopen) return;
      this._reopen = false;
      this._connect();
    }
  }

  _release() {
    const h = this._held;
    this._held = null;
    if (h) h.release();
  }
}

/** @return {?TsArchiveStream} The stream of the catch-up that plays. */
function catchupStream() {
  return catchup && _tsStream && _tsStream.archive ? _tsStream : null;
}

/**
 * Gives the captions that the app found after the start of the channel. Shaka
 * Player does not know them before the next load of the channel.
 * @param {!Array<!Object>} tracks The text tracks of Shaka Player.
 * @return {!Array<string>} The names of the captions (CC1, svc1).
 */
function tsLateCaptions(tracks) {
  if (!_tsStream) return [];
  return [...(_tsCaptions.get(_tsStream.url) || [])]
      .map(id => id.replace('SERVICE', 'svc'))
      .filter(
          name => !tracks.some(
              t => t.originalTextId === name || t.language === name))
      .sort();
}

/** Stops the continuous stream, if a channel plays with it. */
function tsStop() {
  const s = _tsStream;
  _tsStream = null;
  if (s) s.stop();
}

/**
 * The network plugin of Shaka Player for the URL scheme `iptvts:`.
 * @param {string} uri
 * @return {!Object} The shaka.util.AbortableOperation with the response.
 */
function tsSchemeRequest(uri) {
  const Op = shaka.util.AbortableOperation, E = shaka.util.Error;
  const type = shaka.net.NetworkingEngine.RequestType;
  const m = /^\w+:\/\/live\/(\d+)\/(?:(\d+)\.ts|(index|media)\.m3u8)/.exec(uri);
  const s = _tsStream && m && +m[1] === _tsStream.id ? _tsStream : null;
  const gone = () => new E(
      E.Severity.CRITICAL, E.Category.NETWORK, E.Code.HTTP_ERROR, uri, null,
      m && m[2] ? type.SEGMENT : type.MANIFEST);
  // `fromCache`: a copy from memory must not change the measured speed
  const reply = (data, mime) => ({
    uri,
    originalUri: uri,
    data,
    status: 200,
    headers: {'content-type': mime},
    fromCache: true
  });
  if (!s) return Op.failed(gone());
  if (m[2]) {
    const data = s.segment(+m[2]);
    return data ? Op.completed(reply(data, 'video/mp2t')) : Op.failed(gone());
  }
  const next = s.playlist();
  return new Op(
      next.promise.then(
          text => reply(
              shaka.util.StringUtils.toUTF8(
                  m[3] === 'index' && s.firstPlaylist() || text),
              'application/x-mpegurl'),
          () => {
            throw gone();
          }),
      () => {
        next.cancel();
        return Promise.resolve();
      });
}

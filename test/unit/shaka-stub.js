/**
 * @fileoverview A stub of Shaka Player for the unit tests of the live player.
 */
// The parts of Shaka Player that live-engine.js uses. `loads` has each load.
const SHAKA = `
class ShakaError extends Error {
  constructor(severity, category, code, ...data) {
    super('shaka ' + code);
    Object.assign(this, {severity, category, code, data});
  }
}
ShakaError.Severity = {RECOVERABLE: 1, CRITICAL: 2};
ShakaError.Category = {NETWORK: 1, MEDIA: 3, MANIFEST: 4, PLAYER: 7};
ShakaError.Code = {BAD_HTTP_STATUS: 1001, HTTP_ERROR: 1002, TIMEOUT: 1003,
  QUOTA_EXCEEDED_ERROR: 3017, HLS_PLAYLIST_HEADER_MISSING: 4015,
  CONTENT_UNSUPPORTED_BY_BROWSER: 4032};
class Net {
  registerRequestFilter() {}
  registerResponseFilter(f) { this.onResponse = f; }
}
Net.RequestType = {MANIFEST: 0, SEGMENT: 1};
Net.PluginPriority = {APPLICATION: 3};
Net.schemes = {};
Net.registerScheme = (scheme, plugin) => Net.schemes[scheme] = plugin;
class Operation {
  constructor(promise, onAbort) { this.promise = promise; this.end = onAbort; }
  async abort() { this.end(); }
  static failed(e) {
    const op = new Operation(Promise.reject(e), () => {});
    op.promise.catch(() => {});
    return op;
  }
  static completed(v) { return new Operation(Promise.resolve(v), () => {}); }
}
// The requests with no answer: {uri, aborted}
var requests = [];
const send = (uri) => {
  const r = {uri, aborted: false};
  requests.push(r);
  return new Operation(new Promise(() => {}), () => r.aborted = true);
};
var loads = [], configs = [], texts = [], audios = [], stats = {}, holdLoad = false,
    clocks = [];
var shaka = {
  polyfill: {installAll() {}},
  util: {Error: ShakaError, AbortableOperation: Operation, StringUtils:
      {fromUTF8: (d) => d, toUTF8: (d) => d}},
  text: {NativeTextDisplayer: class { setTextVisibility() {} }},
  net: {NetworkingEngine: Net,
      HttpFetchPlugin: {isSupported: () => true, parse: send}},
  Player: class {
    constructor() { this.on = {}; this.net = new Net(); this.media = null; }
    static isBrowserSupported() { return true; }
    configure(c, v) {
      if (typeof c === 'string') c = {[c]: v};
      this.config = Object.assign({}, this.config, c);
      configs.push(c);
    }
    getConfiguration() {
      return {abr: Object.assign({defaultBandwidthEstimate: 1e6},
          this.config.abr), streaming: {bufferingGoal: 1}};
    }
    getStats() { return stats; }
    addEventListener(t, f) { (this.on[t] = this.on[t] || []).push(f); }
    fire(t, detail) { (this.on[t] || []).forEach(f => f({detail})); }
    getNetworkingEngine() { return this.net; }
    getMediaElement() { return this.media; }
    async attach(v) { this.media = v; }
    async load(url, start) {
      loads.push({url, start});
      const own = Net.schemes[url.split(':')[0]];
      if (holdLoad || !/^http/.test(url)) await own(url).promise;
      texts.forEach(t => t.active = false);
      audios.forEach((t, i) => t.active = i === 0);
      Object.assign(this.media, {readyState: 4, currentTime: start || 0,
        paused: false});
      this.media.attrs.src = 'blob:x';
    }
    async detach() {
      Object.assign(this.media, {readyState: 0, currentTime: 0});
      delete this.media.attrs.src;
      this.media = null;
    }
    isBuffering() { return false; }
    getTextTracks() { return texts; }
    getAudioTracks() { return audios; }
    getVariantTracks() { return []; }
    selectTextTrack(t) { texts.forEach(x => x.active = x === t); }
    selectAudioTrack(t) { audios.forEach(x => x.active = x === t); }
    seekRange() { return this.range || {start: 0, end: 0}; }
    getManifest() {
      return {presentationTimeline: {setClockOffset: (ms) => clocks.push(ms)}};
    }
  }
};`;

module.exports = {SHAKA};

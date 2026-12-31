/**
 * @fileoverview Loads the app scripts in node:vm with a small stub of the
 * page, for the vod-*.test.js files. The stub has no layout and no network.
 *
 * APP_DIR selects a different copy of the app, for example a previous version.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const APP =
    process.env.APP_DIR || path.join(__dirname, '..', '..', 'IPTVUltra');

/** A page element with only the members that the app uses. */
class El {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase();
    this.doc = doc;
    this.children = [];
    this.dataset = {};
    this.listeners = {};
    this.value = '';
    this.textContent = '';
    this.innerText = '';
    this.scrollTop = 0;
    this.clientHeight = 700;
    this.clientWidth = 1400;
    this.paused = true;
    this.currentTime = 0;
    this.duration = NaN;
    this.html = '';
    this.style = {setProperty() {}};
    this.textTracks = Object.assign([], {addEventListener() {}});
    const names = new Set();
    this.classList = {
      add: (...x) => x.forEach((c) => names.add(c)),
      remove: (...x) => x.forEach((c) => names.delete(c)),
      contains: (c) => names.has(c),
      toggle: (c, on = !names.has(c)) => {
        if (on)
          names.add(c);
        else
          names.delete(c);
        return on;
      },
    };
  }
  get innerHTML() {
    return this.html;
  }
  set innerHTML(h) {
    this.html = h;
    this.children = [];
  }
  get firstChild() {
    return this.children[0] || null;
  }
  appendChild(e) {
    this.children.push(e);
    e.parentNode = this;
    return e;
  }
  insertBefore(e) {
    this.children.unshift(e);
    e.parentNode = this;
    return e;
  }
  addEventListener(t, f) {
    (this.listeners[t] = this.listeners[t] || []).push(f);
  }
  removeEventListener(t, f) {
    this.listeners[t] = (this.listeners[t] || []).filter((x) => x !== f);
  }
  focus() {
    this.doc.activeElement = this;
  }
  blur() {
    if (this.doc.activeElement === this) this.doc.activeElement = this.doc.body;
  }
  querySelector() {
    return new El('div', this.doc);
  }
  querySelectorAll() {
    return [];
  }
  closest() {
    return null;
  }
  contains() {
    return false;
  }
  setAttribute(k, v) {
    this[k] = v;
  }
  getAttribute(k) {
    return this[k];
  }
  removeAttribute(k) {
    delete this[k];
  }
  remove() {}
  scrollIntoView() {}
  load() {}
  pause() {
    this.paused = true;
  }
  play() {
    this.paused = false;
    return Promise.resolve();
  }
}

/**
 * Starts the app with a stub page.
 * @param {!Object<string, string>=} stored The start content of localStorage.
 * @return {{run: function(string): *, store: !Object, ctx: !Object,
 *     intervals: !Array}} `run` runs code in the global scope of the app.
 */
function boot(stored = {}) {
  const ids = {};
  const doc = {
    listeners: {},
    hidden: false,
    getElementById(id) {
      if (!ids[id]) {
        ids[id] = new El(
            /Input|Url|Name|Server|User|Pass/.test(id) ? 'input' : 'div', doc);
        ids[id].id = id;
        if (/Overlay|Dialog|vodNext$|vodTracks$|vodPlayer$/.test(id))
          ids[id].classList.add('hidden');
      }
      return ids[id];
    },
    createElement: (t) => new El(t, doc),
    querySelector: () => new El('div', doc),
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement = new El('html', doc);
  doc.head = new El('head', doc);
  doc.body = new El('body', doc);
  doc.activeElement = doc.body;
  const store = Object.assign({}, stored);
  const intervals = [];
  const ctx = {
    document: doc,
    console: {log() {}, warn() {}, error() {}},
    performance: {now: () => 1},
    navigator: {userAgent: 'test'},
    location: {href: 'http://localhost/'},
    localStorage: {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => {
        store[k] = String(v);
      },
      removeItem: (k) => {
        delete store[k];
      },
    },
    // Only the timers with no wait run: the tests start the other actions
    setTimeout: (f, ms) => (ms > 5 ? 1 : setImmediate(f)),
    clearTimeout() {},
    setInterval: (f, ms) => intervals.push({f, ms}),
    clearInterval() {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    addEventListener() {},
    fetch: () => Promise.reject(new Error('no network')),
    getComputedStyle: () => ({}),
    MutationObserver: class {
      observe() {}
    },
    ResizeObserver: class {
      observe() {}
    },
    AbortController,
    TextDecoder,
    URL,
    queueMicrotask,
  };
  ctx.window = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  const html = fs.readFileSync(path.join(APP, 'index.html'), 'utf8');
  for (const m of html.matchAll(/<script src="(js\/[^"]+)"/g))
    vm.runInContext(
        fs.readFileSync(path.join(APP, m[1]), 'utf8'), ctx, {filename: m[1]});
  return {ctx, store, intervals, run: (code) => vm.runInContext(code, ctx)};
}

const tests = [];
/**
 * Adds a test.
 * @param {string} name
 * @param {function(): (void|!Promise)} fn
 */
function test(name, fn) {
  tests.push({name, fn});
}
/** Runs the tests in sequence. The exit code is 1 when a test fails. */
async function runTests() {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`  ok   ${t.name}`);
    } catch (e) {
      failed++;
      console.log(`  FAIL ${t.name}\n       ${String(e.message || e)}`);
    }
  }
  process.exit(failed ? 1 : 0);
}

module.exports = {boot, test, runTests};

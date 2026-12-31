/**
 * @fileoverview Loads the app scripts in node:vm with small stubs of the DOM,
 * the video element, and IndexedDB, for the unit tests of the guide data and
 * the live player.
 *
 * APP_DIR selects a different copy of the app, for example a previous version.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const APP =
    process.env.APP_DIR || path.join(__dirname, '..', '..', 'IPTVUltra');

class Target {
  constructor() {
    this.handlers = {};
  }
  addEventListener(type, fn, opt) {
    (this.handlers[type] = this.handlers[type] || [])
        .push({fn, once: !!(opt && opt.once)});
  }
  removeEventListener(type, fn) {
    this.handlers[type] =
        (this.handlers[type] || []).filter((h) => h.fn !== fn);
  }
  dispatchEvent(e) {
    for (const h of (this.handlers[e.type] || []).slice()) {
      if (h.once) this.removeEventListener(e.type, h.fn);
      h.fn.call(this, e);
    }
    return true;
  }
}

class Element extends Target {
  constructor() {
    super();
    Object.assign(this, {
      children: [],
      dataset: {},
      attrs: {},
      style: {setProperty() {}},
      parentNode: null,
      textContent: '',
      innerText: '',
      innerHTML: '',
      value: '',
      clientWidth: 1500,
      clientHeight: 800,
      scrollTop: 0
    });
    const set = new Set();
    this.classList = {
      add: (...a) => a.forEach((c) => set.add(c)),
      remove: (...a) => a.forEach((c) => set.delete(c)),
      contains: (c) => set.has(c),
      toggle: (c, on = !set.has(c)) => {
        if (on)
          set.add(c);
        else
          set.delete(c);
        return on;
      }
    };
  }
  appendChild(c) {
    c.parentNode = this;
    this.children.push(c);
    return c;
  }
  insertBefore(c) {
    return this.appendChild(c);
  }
  querySelector() {
    return new Element();
  }
  querySelectorAll() {
    return [];
  }
  getElementsByClassName() {
    return [];
  }
  getAttribute(k) {
    return k in this.attrs ? this.attrs[k] : null;
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  removeAttribute(k) {
    delete this.attrs[k];
  }
  getBoundingClientRect() {
    return {left: 0, top: 0, width: 100, height: 100};
  }
  contains() {
    return false;
  }
  closest() {
    return null;
  }
  focus() {}
  blur() {}
  click() {}
  remove() {}
  scrollIntoView() {}
}

class Video extends Element {
  constructor() {
    super();
    const none = {length: 0, start() {}, end() {}};
    Object.assign(this, {
      currentTime: 0,
      readyState: 0,
      paused: true,
      ended: false,
      error: null,
      duration: NaN,
      buffered: none,
      seekable: none,
      videoWidth: 0,
      videoHeight: 0,
      plays: 0,
      textTracks: Object.assign(
          new Target(), {length: 0, [Symbol.iterator]: function*() {}})
    });
  }
  get src() {
    return this.attrs.src || '';
  }
  set src(u) {
    this.attrs.src = u;
    this.currentTime = 0;
    this.readyState = 0;
    this.error = null;
  }
  get currentSrc() {
    return this.src;
  }
  load() {}
  play() {
    this.plays++;
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
}

/** An IndexedDB with the calls that the app uses. */
function fakeIndexedDb(stores) {
  const request = (fn) => {
    const r = {};
    queueMicrotask(() => {
      r.result = fn();
      if (r.onsuccess) r.onsuccess();
    });
    return r;
  };
  const store = (m) => ({
    get: (k) => request(() => structuredClone(m.get(k))),
    put: (v, k) => m.set(k, structuredClone(v)),
    delete: (k) => m.delete(k),
    openCursor: () => request(() => null)
  });
  const db = {
    objectStoreNames: {contains: () => true},
    transaction() {
      const tx = {objectStore: (n) => store(stores[n])};
      setTimeout(() => tx.oncomplete && tx.oncomplete(), 0);
      return tx;
    }
  };
  return {open: () => request(() => db)};
}

/**
 * Loads the app.
 * @param {!Object=} opt `fetch`: the network. `realTime`: use the timers of
 *     Node.js, else the timers run only in `tick(ms)`. `now`: the start time.
 *     `storage`: the localStorage values. `without`: globals that this TV does
 *     not have. `globals`: more globals.
 * @return {!Object}
 */
function loadApp(opt = {}) {
  const els = {};
  const video = els.videoPlayer = new Video();
  const storage = opt.storage || {};
  const stores = {playlists: new Map(), epg: new Map()};
  let now = opt.now || Date.now(), timers = [], id = 0;
  const document = Object.assign(new Element(), {
    hidden: false,
    head: new Element(),
    body: new Element(),
    documentElement: new Element(),
    activeElement: null,
    createElement: () => new Element(),
    createTextNode: (text) => ({text}),
    createDocumentFragment: () => new Element(),
    getElementById: (n) => els[n] || (els[n] = new Element())
  });
  class FakeDate extends Date {
    constructor(...a) {
      if (a.length)
        super(...a);
      else
        super(now);
    }
    static now() {
      return now;
    }
  }
  const addTimer = (f, ms = 0, every = 0) => {
    timers.push({id: ++id, at: now + ms, f, every});
    return id;
  };
  const clear = (i) => {
    timers = timers.filter((t) => t.id !== i);
  };
  const win = new Target();
  const g = {
    document,
    console: {log() {}, warn() {}, error() {}},
    navigator: {userAgent: 'test'},
    location: {href: 'http://app/', reload() {}},
    localStorage: {
      getItem: (k) => k in storage ? storage[k] : null,
      setItem: (k, v) => {
        storage[k] = String(v);
      },
      removeItem: (k) => {
        delete storage[k];
      }
    },
    indexedDB: fakeIndexedDb(stores),
    IDBKeyRange: {bound: (a, b) => [a, b]},
    fetch: opt.fetch || (() => Promise.reject(new Error('no network'))),
    addEventListener: win.addEventListener.bind(win),
    removeEventListener() {},
    matchMedia: () => ({matches: false}),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    getComputedStyle: () => ({fontSize: '20'}),
    performance: {now: () => now},
    Date: FakeDate,
    setTimeout: (f, ms) => addTimer(f, ms),
    clearTimeout: clear,
    setInterval: (f, ms) => addTimer(f, ms, ms),
    clearInterval: clear,
    MediaSource: function() {},
    AbortController,
    DecompressionStream,
    Intl,
    ReadableStream,
    TextDecoder,
    TextDecoderStream,
    URL,
    atob,
    btoa,
    ...opt.globals
  };
  if (opt.realTime)
    Object.assign(g, {
      Date,
      performance,
      setTimeout,
      clearTimeout,
      setInterval: () => ++id,
      clearInterval() {}
    });
  for (const k of opt.without || []) delete g[k];
  g.window = g;
  vm.createContext(g);
  const html = fs.readFileSync(path.join(APP, 'index.html'), 'utf8');
  for (const m of html.matchAll(/<script src="(js\/[^"]+)"/g)) {
    if (m[1] === 'js/init.js') continue;  // the start-up code
    vm.runInContext(
        fs.readFileSync(path.join(APP, m[1]), 'utf8'), g, {filename: m[1]});
  }
  const flush = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };
  return {
    video,
    document,
    els,
    storage,
    stores,
    flush,
    run: (code) => vm.runInContext(code, g),
    async tick(ms) {
      const end = now + ms;
      for (;;) {
        const t =
            timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!t) break;
        now = Math.max(now, t.at);
        if (t.every)
          t.at += t.every;
        else
          clear(t.id);
        t.f();
        await flush();
      }
      now = end;
      await flush();
    }
  };
}

const tests = [];
/** Adds a test. */
function test(name, fn) {
  tests.push({name, fn});
}
/** Runs the tests of a file, and sets the exit code. */
async function runTests() {
  // A test that waits for a stub timer must not end the process with code 0
  const alive = setInterval(() => {}, 1000);
  let failed = 0;
  // An error in a timer of the app
  process.on('uncaughtException', (e) => {
    failed++;
    console.log(`FAIL  uncaught: ${e.message}`);
  });
  for (const t of tests) {
    try {
      let limit = 0;
      await Promise.race([
        t.fn(), new Promise((_, reject) => {
          limit = setTimeout(() => reject(new Error('no end in 20 s')), 20000);
        })
      ]);
      clearTimeout(limit);
      console.log(`PASS  ${t.name}`);
    } catch (e) {
      failed++;
      console.log(`FAIL  ${t.name}\n      ${
          String(e.message).split('\n').join('\n      ')}`);
    }
  }
  clearInterval(alive);
  process.exit(failed ? 1 : 0);
}

module.exports = {
  loadApp,
  test,
  runTests
};

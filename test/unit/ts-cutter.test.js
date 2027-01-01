/**
 * @fileoverview Tests of the MPEG-TS cutter with small synthetic packets and
 * the HLS fixtures.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const {test, runTests} = require('./play-harness');

const APP =
    process.env.APP_DIR || path.join(__dirname, '..', '..', 'IPTVUltra');
const FIXTURES = path.join(__dirname, '..', 'fixtures');
const TsCutter = vm.runInThisContext(
    fs.readFileSync(path.join(APP, 'js', 'ts-cutter.js'), 'utf8') + ';TsCutter',
    {filename: 'ts-cutter.js'});

const VIDEO = 0x100, AUDIO = 0x101, AUDIO2 = 0x102, DATA = 0x103, PMT = 0x1000;
const SEC = 90000;
const FRAME = SEC / 25;
const SPS = [0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1e];
const PPS = [0, 0, 1, 0x68, 0xce, 0x3c, 0x80];
const AUD = [0, 0, 0, 1, 9, 0xf0];
// first_mb_in_slice is 0, and slice_type is 7 (I) or 5 (P)
const IDR = [0, 0, 1, 0x65, 0x88, 0x84];
const I_SLICE = [0, 0, 1, 0x41, 0x88, 0x84];
const P_SLICE = [0, 0, 1, 0x41, 0x9a, 0x24];
const KEY = [...AUD, ...SPS, ...PPS, ...IDR];
const DELTA = [...AUD, ...P_SLICE];

/** The CRC of a PSI section, written differently from the CRC of the app. */
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const v of bytes) {
    for (let i = 7; i >= 0; i--) {
      const bit = (v >> i & 1) ^ (crc >>> 31);
      crc = (crc << 1 ^ (bit ? 0x04c11db7 : 0)) >>> 0;
    }
  }
  return [crc >>> 24, crc >>> 16 & 255, crc >>> 8 & 255, crc & 255];
}

/** Makes an MPEG-TS stream from packets. */
class Stream {
  constructor() {
    this.packets = [];
    this.counters = {};
  }
  /** Adds the packets of a payload. `stuffing` makes the first one shorter. */
  add(pid, payload, {start = true, stuffing = 0, scramble = 0} = {}) {
    const added = [];
    let at = 0;
    while (at < payload.length || (start && !at)) {
      const room = 184 - (at ? 0 : stuffing);
      const size = Math.min(room, payload.length - at);
      const fill = 184 - size;
      const n = this.counters[pid] = (this.counters[pid] + 1 || 0) & 15;
      const head = [
        0x47, (start && !at ? 0x40 : 0) | pid >> 8, pid & 255,
        (fill ? 0x30 : 0x10) | n | scramble << 6
      ];
      if (fill) head.push(fill - 1);
      if (fill > 1) head.push(0, ...Array(fill - 2).fill(0xff));
      added.push(new Uint8Array([...head, ...payload.slice(at, at + size)]));
      at += size;
    }
    this.packets.push(...added);
    return added;
  }
  section(pid, body) {
    const s = body.slice();
    s[1] = 0xb0 | s.length + 1 >> 8;
    s[2] = s.length + 1 & 255;
    s.push(...crc32(s));
    // Fill the last packet, as a multiplexer does
    while ((s.length + 1) % 184) s.push(0xff);
    this.add(pid, [0, ...s]);
  }
  /** Adds a PAT and a PMT. `streams` is [pid, type, descriptors] or more. */
  tables(streams, {network = false} = {}) {
    const entry = [0, 1, 0xe0 | PMT >> 8, PMT & 255];
    this.section(0, [
      0, 0, 0, 0, 1, 0xc1, 0, 0, ...network ? [0, 0, 0xe0, 16] : []
    ].concat(entry));
    const pmt = [2, 0, 0, 0, 1, 0xc1, 0, 0, 0xe1, 0, 0xf0, 0];
    for (const [pid, type, info = []] of streams) {
      pmt.push(type, 0xe0 | pid >> 8, pid & 255, 0xf0 | info.length >> 8);
      pmt.push(info.length & 255, ...info);
    }
    this.section(PMT, pmt);
    return this;
  }
  /** Adds a PES unit. `length` writes PES_packet_length. */
  pes(pid, dts, data, {pts = dts, length = false, ...opt} = {}) {
    const time = (mark, t) => {
      t = ((t % 2 ** 33) + 2 ** 33) % 2 ** 33;
      const top = Math.floor(t / 2 ** 30), low = t % 2 ** 30;
      return [
        mark << 4 | top << 1 | 1, low >> 22 & 255, low >> 14 & 254 | 1,
        low >> 7 & 255, low << 1 & 254 | 1
      ];
    };
    const both = pts !== dts;
    const times = both ? [...time(3, pts), ...time(1, dts)] : time(2, dts);
    const size = length ? 3 + times.length + data.length : 0;
    return this.add(
        pid,
        [
          0, 0, 1, pid === VIDEO ? 0xe0 : 0xc0, size >> 8, size & 255, 0x80,
          both ? 0xc0 : 0x80, times.length, ...times, ...data
        ],
        opt);
  }
  /**
   * Adds `count` frames with a key frame each `gop` frames, and with audio.
   * @return {number} The time after the last frame.
   */
  video(from, count, gop, {key = KEY, delta = DELTA, audio = true} = {}) {
    for (let i = 0; i < count; i++) {
      const t = from + i * FRAME;
      this.pes(VIDEO, t, [...i % gop ? delta : key, ...Array(300).fill(i | 1)]);
      if (audio) this.pes(AUDIO, t, Array(250).fill(0xaa), {length: true});
    }
    return from + count * FRAME;
  }
  bytes() {
    return Buffer.concat(this.packets);
  }
}

const AV = [[VIDEO, 0x1b], [AUDIO, 0x0f]];

/** Cuts bytes in chunks of `size` (a number, or a function). */
function cut(bytes, size = 4000, flush = true) {
  const segs = [], errors = [];
  const c = new TsCutter(
      {onSegment: s => segs.push(s), onError: reason => errors.push(reason)});
  for (let i = 0; i < bytes.length;) {
    const n = typeof size === 'function' ? size() : size;
    c.push(new Uint8Array(bytes.subarray(i, i + n)));
    i += n;
  }
  if (flush) c.flush();
  assert.deepStrictEqual(errors, c.error ? [c.error] : []);
  return {segs, c, error: c.error};
}

/** The packets of a segment: {pid, start, bytes}. */
function packets(data) {
  assert.strictEqual(data.length % 188, 0);
  const out = [];
  for (let i = 0; i < data.length; i += 188) {
    const bytes = data.subarray(i, i + 188);
    assert.strictEqual(bytes[0], 0x47);
    out.push({
      pid: (bytes[1] & 31) << 8 | bytes[2],
      start: (bytes[1] & 64) !== 0,
      bytes
    });
  }
  return out;
}

/** [start, duration, discontinuity] of each segment, rounded to 1 ms. */
function times(segs) {
  const ms = v => Math.round(v * 1000) / 1000;
  return segs.map(s => [ms(s.start), ms(s.duration), s.discontinuity]);
}

/** Checks the start of a segment, and gives the number of its frames. */
function checkSegment(seg) {
  const all = packets(seg.data);
  assert.deepStrictEqual([all[0].pid, all[1].pid], [0, PMT]);
  assert.ok(!all.slice(2).some(p => p.pid === 0 || p.pid === PMT));
  const first = new Set();
  for (const p of all.slice(2)) {
    if (!first.has(p.pid)) assert.ok(p.start, `PID ${p.pid} starts in a unit`);
    first.add(p.pid);
  }
  return all.filter(p => p.pid === VIDEO && p.start).length;
}

const packetsOf = (segs, pid) => Buffer.concat(segs.flatMap(
    s => packets(s.data).filter(p => p.pid === pid).map(p => p.bytes)));

test('each chunk size gives the same segments', () => {
  const s = new Stream().tables(AV);
  s.video(SEC, 130, 30);
  // Junk and a short packet, because a lost sync depends on the next bytes
  s.packets.splice(200, 0, new Uint8Array(77).fill(0x47));
  s.packets[300] = s.packets[300].subarray(0, 100);
  const bytes = s.bytes();
  const all = cut(bytes, bytes.length);
  assert.ok(all.segs.length > 3);
  let seed = 1;
  const random = () =>
      1 + (seed = seed * 48271 % 2147483647) % (seed % 3 ? 400 : 20000);
  for (const size of [1, 187, 188, 189, 563, 564, 565, 4096, random, random])
    assert.deepStrictEqual(cut(bytes, size).segs, all.segs);
});

test('no packet of the video or the audio is lost', () => {
  for (const name of ['hls50', 'hls50noidr']) {
    const bytes = Buffer.concat([0, 1, 2].map(
        i => fs.readFileSync(path.join(FIXTURES, name, `seg${i}.ts`))));
    const {segs, c} = cut(bytes, 7777);
    assert.deepStrictEqual(
        times(segs), [[1.421, 2, false], [3.421, 2, false], [5.421, 2, false]]);
    assert.strictEqual(c.mediaSecs, 6);
    for (const seg of segs) assert.strictEqual(checkSegment(seg), 100);
    for (const pid of [VIDEO, AUDIO]) {
      assert.ok(packetsOf(segs, pid).equals(packetsOf([{data: bytes}], pid)));
    }
  }
});

test('a segment has 1 s or more, and the first has 0.5 s or more', () => {
  const s = new Stream().tables(AV);
  s.video(0, 100, 10);  // a key frame each 0.4 s
  assert.deepStrictEqual(
      times(cut(s.bytes()).segs),
      [[0, 0.8, false], [0.8, 1.2, false], [2, 1.2, false], [3.2, 0.8, false]]);
});

test('the media before the first key frame is removed', () => {
  const s = new Stream().tables(AV);
  s.video(0, 10, 100, {key: DELTA});
  s.video(10 * FRAME, 30, 100);
  const {segs, c} = cut(s.bytes(), 4000, false);
  assert.strictEqual(segs.length, 0);
  assert.ok(Math.abs(c.mediaSecs - 29 / 25) < 1e-9);
  c.flush();
  assert.deepStrictEqual(times(segs), [[0.4, 1.2, false]]);
  assert.strictEqual(checkSegment(segs[0]), 30);
});

test('a PES unit without a length ends at the next unit', () => {
  const s = new Stream().tables([...AV, [DATA, 6, [0x59, 0]]]);
  s.video(0, 50, 50);
  const data = s.pes(DATA, 49 * FRAME, Array(300).fill(2));
  s.packets.pop();
  s.video(50 * FRAME, 1, 50);
  s.packets.push(data[1]);
  s.video(51 * FRAME, 2, 50, {key: DELTA});
  const {segs, c} = cut(s.bytes(), 4000, false);
  assert.strictEqual(segs.length, 0);
  s.packets = [];
  s.pes(DATA, 53 * FRAME, [4]);
  s.video(53 * FRAME, 1, 50, {key: DELTA});
  c.push(s.bytes());
  assert.strictEqual(segs.length, 1);
  assert.ok(packetsOf(segs, DATA).equals(Buffer.concat(data)));
  c.flush();
  segs.forEach(checkSegment);
});

test('a PES unit that crosses a cut stays in the old segment', () => {
  const s = new Stream().tables(AV);
  s.video(0, 50, 50, {audio: false});
  const audio = s.pes(AUDIO, 49 * FRAME, Array(700).fill(1), {length: true});
  s.packets.splice(-3);
  s.video(50 * FRAME, 1, 50, {audio: false});
  s.packets.push(...audio.slice(1));
  s.pes(AUDIO, 50 * FRAME, [3], {length: true});
  s.video(51 * FRAME, 5, 50, {key: DELTA, audio: false});
  const {segs} = cut(s.bytes());
  assert.strictEqual(segs.length, 2);
  assert.ok(packetsOf([segs[0]], AUDIO).equals(Buffer.concat(audio)));
  assert.strictEqual(packetsOf([segs[1]], AUDIO).length, 188);
  segs.forEach(checkSegment);
});

test('a PES unit without its end does not delay a segment', () => {
  const s = new Stream().tables(AV);
  s.video(0, 50, 50);
  s.pes(AUDIO, 49 * FRAME, Array(700).fill(1), {length: true});
  s.packets.splice(-2);
  const audio = s.packets.filter(p => p[2] === (AUDIO & 255)).length;
  s.video(50 * FRAME, 12, 50, {audio: false});
  const {segs, c} = cut(s.bytes(), 4000, false);
  assert.strictEqual(segs.length, 0);
  s.packets = [];
  s.video(62 * FRAME, 3, 50, {key: DELTA, audio: false});
  c.push(s.bytes());
  assert.strictEqual(segs.length, 1);
  // Shaka Player would play the bytes of the incomplete unit as audio
  assert.strictEqual(packetsOf(segs, AUDIO).length, (audio - 2) * 188);
  assert.strictEqual(packetsOf(segs, 0x1fff).length, 2 * 188);
});

test('the cutter finds the packets again after a lost sync', () => {
  const s = new Stream().tables(AV);
  s.video(0, 60, 30);
  const good = cut(s.bytes()).segs;
  // Junk before the stream and between 2 packets removes no packet
  s.packets.splice(90, 0, new Uint8Array(1000).fill(0x47, 3, 4));
  s.packets.unshift(new Uint8Array(500).fill(7));
  assert.deepStrictEqual(cut(s.bytes()).segs, good);
  // Only the packet that is not complete is removed
  s.packets[120] = s.packets[120].subarray(0, 60);
  const size = segs => segs.reduce((n, x) => n + x.data.length, 0);
  assert.strictEqual(size(cut(s.bytes()).segs), size(good) - 188);
});

test('an I picture with parameter sets is a key frame', () => {
  const s = new Stream().tables(AV);
  s.video(0, 100, 25, {key: [...AUD, ...SPS, ...PPS, ...I_SLICE]});
  assert.strictEqual(cut(s.bytes()).segs.length, 4);
});

test('a P picture with parameter sets is not a key frame', () => {
  const s = new Stream().tables(AV);
  s.video(0, 100, 50, {delta: [...AUD, ...SPS, ...PPS, ...P_SLICE]});
  assert.strictEqual(cut(s.bytes()).segs.length, 2);
});

test('an IDR picture without parameter sets starts no segment', () => {
  const s = new Stream().tables(AV);
  s.video(0, 100, 50, {delta: [...AUD, ...PPS, ...IDR]});
  const {segs} = cut(s.bytes());
  assert.deepStrictEqual(times(segs), [[0, 2, false], [2, 2, false]]);
});

test('HEVC: an IRAP picture with VPS, SPS, and PPS is a key frame', () => {
  const nal = type => [0, 0, 1, type << 1, 1, 0xaa];
  const key = type => [35, 32, 33, 34, 39, type].flatMap(nal);
  for (const [type, count] of [[19, 4], [21, 4], [1, 0]]) {
    const s = new Stream().tables([[VIDEO, 0x24], [AUDIO, 0x0f]]);
    s.video(0, 100, 25, {key: key(type), delta: [...nal(35), ...nal(0)]});
    assert.strictEqual(cut(s.bytes()).segs.length, count);
  }
  const s = new Stream().tables([[VIDEO, 0x24]]);
  s.video(0, 100, 25, {key: [33, 34, 19].flatMap(nal), audio: false});
  assert.strictEqual(cut(s.bytes()).segs.length, 0);
});

test('a start code and a PES header can continue in the next packet', () => {
  // Each length of the first packet, with a long SEI before the slice
  const sei = [0, 0, 1, 6, 4, ...Array(400).fill(0x55), 0x80];
  for (let stuffing = 120; stuffing < 184; stuffing++) {
    const s = new Stream().tables(AV);
    for (let i = 0; i < 60; i++) {
      const data = i % 30 ? DELTA : [...AUD, ...SPS, ...PPS, ...sei, ...IDR];
      s.pes(VIDEO, i * FRAME, data, {pts: (i + 2) * FRAME, stuffing});
    }
    assert.deepStrictEqual(
        times(cut(s.bytes()).segs), [[0, 1.2, false], [1.2, 1.2, false]]);
  }
});

test('a jump of the DTS ends the segment', () => {
  for (const jump of [-6.8, 11.2, 3600.2]) {
    const s = new Stream().tables(AV);
    let t = s.video(10 * SEC, 40, 50);
    t += jump * SEC;
    s.video(t, 5, 50, {key: DELTA});
    s.video(t + 5 * FRAME, 50, 50);
    const {segs, c} = cut(s.bytes());
    assert.deepStrictEqual(
        times(segs), [[10, 1.6, false], [Math.round(11.8 + jump), 2, true]]);
    segs.forEach(checkSegment);
    assert.strictEqual(c.mediaSecs, 3.6);
  }
  // A short step is not a jump
  const s = new Stream().tables(AV);
  const t = s.video(10 * SEC, 50, 50);
  s.video(t + 9 * SEC, 50, 50);
  assert.deepStrictEqual(
      times(cut(s.bytes()).segs), [[10, 11, false], [21, 2, false]]);
});

test('the 33-bit clock can start again at 0', () => {
  const s = new Stream().tables(AV);
  const from = 2 ** 33 - 3 * SEC;
  s.video(from, 150, 50);
  const start = Math.round(from / SEC * 1000) / 1000;
  assert.deepStrictEqual(
      times(cut(s.bytes()).segs),
      [[start, 2, false], [start + 2, 2, false], [start + 4, 2, false]]);
});

test('a new audio codec starts a segment with a discontinuity', () => {
  const s = new Stream().tables(AV);
  let t = s.video(0, 60, 50);
  s.tables([[VIDEO, 0x1b], [AUDIO, 0x81]]);
  const at = s.packets.length;
  t = s.video(t, 10, 50, {key: DELTA});
  s.video(t, 50, 50);
  const {segs} = cut(s.bytes());
  assert.deepStrictEqual(
      times(segs), [[0, 2, false], [2, 0.8, false], [2.8, 2, true]]);
  // No video is lost, and the old segment has no audio of the new codec
  assert.deepStrictEqual(segs.map(checkSegment), [50, 20, 50]);
  const audio = s.packets.slice(0, at).filter(p => p[2] === (AUDIO & 255));
  assert.strictEqual(
      packetsOf(segs.slice(0, 2), AUDIO).length, 188 * audio.length);
  assert.deepStrictEqual(
      segs.map(x => x.data[188 + 5 + 17]), [0x0f, 0x0f, 0x81]);
});

test('a new video PID starts a segment with a discontinuity', () => {
  const s = new Stream().tables(AV);
  s.video(0, 40, 50);
  s.tables([[AUDIO2, 0x1b], [AUDIO, 0x0f]]);
  for (let i = 0; i < 30; i++)
    s.pes(AUDIO2, (40 + i) * FRAME, i === 5 ? KEY : DELTA);
  assert.deepStrictEqual(
      times(cut(s.bytes()).segs), [[0, 1.6, false], [1.8, 1, true]]);
});

test('the same PMT, and a PMT with a CRC error, change nothing', () => {
  const s = new Stream().tables(AV);
  let t = s.video(0, 50, 50);
  s.tables(AV);
  t = s.video(t, 10, 50);
  s.tables([[VIDEO, 2]]);
  s.packets[s.packets.length - 1][19] ^= 1;
  s.video(t, 40, 50, {key: DELTA});
  assert.deepStrictEqual(
      times(cut(s.bytes()).segs), [[0, 2, false], [2, 2, false]]);
});

test('each segment has a PAT and a PMT that Shaka Player can read', () => {
  // The network table is the first entry, and the PMT has 3 packets
  const text = [5, 200, ...Array(200).fill(65)];
  const s = new Stream().tables(
      [[DATA, 6, text], [VIDEO, 0x1b, text], [AUDIO, 6, [0x6a, 1, 0]]],
      {network: true});
  assert.strictEqual(s.packets.length, 4);
  s.video(0, 30, 50);
  const [seg] = cut(s.bytes()).segs;
  checkSegment(seg);
  const [pat, pmt] = packets(seg.data).map(p => p.bytes);
  assert.strictEqual((pat[15] & 31) << 8 | pat[16], PMT);
  for (const p of [pat, pmt]) {
    const size = 3 + ((p[6] & 15) << 8 | p[7]);
    assert.deepStrictEqual(
        [...p.subarray(5 + size - 4, 5 + size)],
        crc32(p.subarray(5, 5 + size - 4)));
  }
  assert.deepStrictEqual(
      [...pmt.subarray(17, 30)],
      [0x1b, 0xe1, 0, 0xf0, 0, 6, 0xe1, 1, 0xf0, 3, 0x6a, 1, 0]);
});

test('null packets, damaged packets, and unknown PIDs are removed', () => {
  const s = new Stream().tables(AV);
  s.video(0, 30, 50);
  const good = cut(s.bytes()).segs;
  const extra = new Stream();
  extra.add(0x1fff, [1]);
  extra.add(0x11, [1]);
  extra.pes(VIDEO, 0, KEY)[0][1] |= 0x80;
  s.packets.splice(50, 0, ...extra.packets);
  assert.deepStrictEqual(cut(s.bytes()).segs, good);
});

test('a video codec that is not supported', () => {
  for (const type of [1, 2, 0x10, 0xea]) {
    const s = new Stream().tables([[VIDEO, type], [AUDIO, 3]]);
    s.pes(AUDIO, 0, [1]);
    assert.strictEqual(cut(s.bytes(), 4000, true).error, 'codec');
  }
});

test('a scrambled video', () => {
  const s = new Stream().tables(AV);
  s.video(0, 60, 50);
  s.pes(AUDIO, 60 * FRAME, [1], {scramble: 2});
  assert.strictEqual(cut(s.bytes()).error, '');
  // A short time without the descrambler of the relay is not an error
  for (let i = 0; i < 400; i++)
    s.pes(VIDEO, (60 + i / 400) * FRAME, DELTA, {scramble: 2});
  assert.strictEqual(cut(s.bytes()).error, '');
  for (let i = 0; i < 700; i++)
    s.pes(VIDEO, (61 + i / 700) * FRAME, DELTA, {scramble: 2});
  const {c, error, segs} = cut(s.bytes());
  assert.strictEqual(error, 'scrambled');
  assert.strictEqual(segs.length, 1);
  c.push(s.bytes());
  c.flush();
  assert.strictEqual(segs.length, 1);
});

test('a channel with only audio', () => {
  const s = new Stream().tables([[AUDIO, 0x0f]]);
  for (let i = 0; i < 130; i++)
    s.pes(AUDIO, i * FRAME, Array(200).fill(i), {length: true});
  const {segs} = cut(s.bytes());
  assert.deepStrictEqual(
      times(segs), [[0, 2, false], [2, 2, false], [4, 1.2, false]]);
  assert.deepStrictEqual(
      segs.map(x => packets(x.data).filter(p => p.start).length - 2),
      [50, 50, 30]);
});

test('data that is not MPEG-TS', () => {
  const page = Buffer.from('<html>error</html>\n'.repeat(5000));
  for (const size of [1000, 65536]) {
    assert.strictEqual(cut(page.subarray(0, 65535), size, false).error, '');
    assert.strictEqual(
        cut(page.subarray(0, 65536), size, false).error, 'not-ts');
  }
  // This text has the sync byte ('G') each 188 bytes, in some places
  const sync = Buffer.from('<html>GGG</html>\n'.repeat(30000));
  assert.strictEqual(cut(sync, 1000, false).error, 'not-ts');
  // A short error page
  assert.strictEqual(cut(page.subarray(0, 100)).error, 'not-ts');
  assert.strictEqual(cut(Buffer.alloc(0)).error, '');
});

test('a stream without a key frame', () => {
  const s = new Stream().tables(AV);
  s.video(0, 375, 999, {key: DELTA, audio: false});
  assert.strictEqual(cut(s.bytes()).error, '');
  s.video(375 * FRAME, 2, 999, {key: DELTA, audio: false});
  assert.strictEqual(cut(s.bytes()).error, 'no-keyframe');
  // Only audio comes, but the PMT has a video stream
  const radio = new Stream().tables(AV);
  for (let i = 0; i < 380; i++) radio.pes(AUDIO, i * FRAME, [1]);
  assert.strictEqual(cut(radio.bytes()).error, 'no-keyframe');
  // 48 MB in a short time
  const big = new Stream().tables(AV);
  big.pes(VIDEO, 0, DELTA);
  const block = Buffer.concat(Array(5000).fill(big.packets[2]));
  const {c} = cut(big.bytes(), 4000, false);
  for (let i = 0; i < 53; i++) c.push(block);
  assert.strictEqual(c.error, '');
  c.push(block);
  assert.strictEqual(c.error, 'no-keyframe');
});

test('flush sends the last segment only if it has 0.2 s', () => {
  for (const [count, segments] of [[4, 1], [5, 2]]) {
    const s = new Stream().tables(AV);
    s.video(0, 50 + count, 50);
    const {segs, c} = cut(s.bytes(), 4000, false);
    c.flush();
    c.flush();
    assert.strictEqual(segs.length, segments);
    assert.strictEqual(checkSegment(segs[segments - 1]), count > 4 ? 5 : 50);
  }
});

test('data that is not correct causes no exception', () => {
  const s = new Stream().tables([...AV, [DATA, 6, [5, 4, 1, 2, 3, 4]]]);
  s.video(0, 60, 30);
  const good = s.bytes();
  let seed = 7;
  const random = n => (seed = seed * 48271 % 2147483647) % n;
  for (let i = 0; i < 300; i++) {
    const bytes = Buffer.from(good);
    for (let k = 0; k < 40; k++) {
      // Also damage the tables and the packet headers
      const at = random(4) ? 188 * random(bytes.length / 188) + random(20) :
                             random(bytes.length);
      bytes[at] = random(256);
    }
    for (const seg of cut(bytes, 5000).segs) packets(seg.data);
  }
});

test('captions in the video', () => {
  const find = (...cc) => {
    const found = new Set();
    const count = cc.length / 3;
    tsFindCaptions(
        new Uint8Array([
          1, 2, 0x47, 0x41, 0x39, 0x34, 3, 0x40 | count, 0xff, ...cc, 0xff, 9
        ]),
        found);
    return [...found].sort().join();
  };
  assert.strictEqual(find(0xfc, 0x80, 0x80), 'CC1');  // no words, but captions
  assert.strictEqual(find(0xf8, 0x80, 0x80), '');     // not valid
  assert.strictEqual(find(0xfd, 0x80, 0x80), '');     // field 2 without words
  assert.strictEqual(find(0xfd, 0x15, 0x2c), 'CC3');
  assert.strictEqual(
      find(0xfc, 0x94, 0x2c, 0xff, 2, 0x21, 0xfe, 0, 0), 'CC1,SERVICE1');
  assert.strictEqual(find(0x47, 0x80, 0x80), '');  // the next TS packet
  const none = new Set();
  for (const name of ['hls50', 'hls50noidr'])
    tsFindCaptions(
        new Uint8Array(fs.readFileSync(path.join(FIXTURES, name, 'seg0.ts'))),
        none);
  assert.strictEqual(none.size, 0);
});

test('the PMT gives the languages and the subtitles', () => {
  const lang = (code, type = 0) => [0x0a, 4, ...Buffer.from(code), type];
  const read = (streams) => {
    const c = new TsCutter({onSegment() {}, onError() {}});
    const s = new Stream().tables(streams);
    s.video(0, 20, 50);
    c.push(new Uint8Array(s.bytes()));
    return [[...c.languages].join(), c.subtitles];
  };
  const audio = (...infos) => [[VIDEO, 0x1b]].concat(
      infos.map((info, i) => [AUDIO + 8 * i, 0x0f, info]));
  assert.deepStrictEqual(read(AV), ['', false]);
  assert.deepStrictEqual(
      read(audio(lang('eng'), lang('SPA'))), ['eng,spa', false]);
  assert.deepStrictEqual(read(audio(lang('eng'), lang('eng'))), ['eng', false]);
  // The audio descriptions
  assert.deepStrictEqual(
      read(audio(lang('eng'), lang('nar'), lang('qad'), lang('fra', 3))),
      ['eng', false]);
  for (const tag of [0x56, 0x59])
    assert.deepStrictEqual(
        read([...AV, [0x140, 6, [tag, 5, 1, 2, 3, 4, 5]]]), ['', true]);
  // A descriptor that is longer than the section
  assert.deepStrictEqual(
      read([[VIDEO, 0x1b], [AUDIO, 0x0f, [0x0a]]])[1], false);
});

runTests();

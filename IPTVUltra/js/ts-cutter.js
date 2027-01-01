/**
 * @fileoverview Cuts one endless MPEG-TS stream at its key frames into short
 * MPEG-TS segments. This file has no DOM and no network code.
 */

// ----- MPEG-TS cutter -----
const TS_PACKET = 188;
const TS_SYNC_SPAN = 2 * TS_PACKET;  // 3 sync bytes find the packets
const TS_SYNC_LIMIT = 64 * 1024;     // bytes without MPEG-TS, then 'not-ts'
// The bytes after a packet that are necessary to examine a lost sync, and the
// size of the buffer that connects 2 chunks
const TS_LOOK_AHEAD = TS_PACKET + TS_SYNC_SPAN;
const TS_JOIN_BUFFER = 4096;
// Times are in ticks of the 90 kHz clock of MPEG-TS
const TS_CLOCK = 90000;
const TS_WRAP = 2 ** 33;  // PTS and DTS have 33 bits
const TS_MIN_SEGMENT = TS_CLOCK;
const TS_MIN_FIRST = TS_CLOCK / 2;  // a short first segment starts faster
const TS_MIN_LAST = TS_CLOCK / 5;
const TS_AUDIO_SEGMENT = 2 * TS_CLOCK;
const TS_JUMP_BACK = TS_CLOCK;
const TS_JUMP_AHEAD = 10 * TS_CLOCK;
const TS_TAIL_WAIT = TS_CLOCK / 2;
const TS_KEY_WAIT = 15 * TS_CLOCK;
const TS_KEY_BYTES = 48 * 1024 * 1024;
// A relay can have a short time without its descrambler
const TS_SCRAMBLED_PACKETS = 1000;
const TS_H264 = 0x1b;
const TS_HEVC = 0x24;
// MPEG-1, MPEG-2, MPEG-4, auxiliary H.264 and HEVC, JPEG 2000, VVC, AVS,
// Dirac, encrypted H.264, and VC-1
const TS_OTHER_VIDEO = new Set([
  0x01, 0x02, 0x10, 0x1e, 0x1f, 0x20, 0x21, 0x33, 0x42, 0xd1, 0xd2, 0xd4, 0xdb,
  0xea
]);
// MPEG audio, AAC, LATM, AC-3, DTS, TrueHD, and E-AC-3. Not 0x82 and 0x86:
// these are usually subtitles and ad markers (SCTE).
const TS_AUDIO = new Set([
  0x03, 0x04, 0x0f, 0x11, 0x1c, 0x81, 0x83, 0x84, 0x85, 0x87, 0x88, 0x8a, 0xc1,
  0xc2, 0xcf
]);
// Stream type 6 (private data) is audio with one of these descriptors: AC-3,
// E-AC-3, DTS, and AAC
const TS_AUDIO_TAGS = new Set([0x6a, 0x7a, 0x7b, 0x7c]);
// The parameter sets of a key frame: bit 0 is SPS, bit 1 is PPS, bit 2 is VPS
const TS_SPS = 1;
const TS_PPS = 2;
const TS_VPS = 4;

/**
 * Calculates the CRC of a PSI section.
 * @param {!Uint8Array} data
 * @param {number} end The CRC is for the bytes before this index.
 * @return {number} 0 when `data` includes its correct CRC.
 */
function tsCrc(data, end) {
  let crc = -1;
  for (let i = 0; i < end; i++) {
    crc ^= data[i] << 24;
    for (let bit = 0; bit < 8; bit++)
      crc = crc < 0 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
  }
  return crc;
}

/**
 * Makes a packet that contains 1 PSI section.
 * @param {number} pid
 * @param {!Array<number>|!Uint8Array} section The section with its CRC, or an
 *     array without the CRC.
 * @return {!Uint8Array}
 */
function tsPsiPacket(pid, section) {
  const b = new Uint8Array(TS_PACKET).fill(0xff);
  b.set([0x47, 0x40 | pid >> 8, pid & 0xff, 0x10, 0]);
  b.set(section, 5);
  if (Array.isArray(section)) {
    const end = 5 + section.length;
    const size = section.length + 1;  // the bytes after the length field
    b[6] = 0xb0 | size >> 8;
    b[7] = size & 0xff;
    const crc = tsCrc(b.subarray(5), section.length);
    b.set([crc >>> 24, crc >> 16 & 0xff, crc >> 8 & 0xff, crc & 0xff], end);
  }
  return b;
}

/**
 * Cuts an MPEG-TS stream into segments. Each segment starts with a PAT, a PMT,
 * and a key frame that has its parameter sets, because the transmuxer of Shaka
 * Player refuses a segment without them.
 *
 * A segment keeps references to the chunks until `onSegment`. Thus, do not
 * change a chunk after `push`.
 *
 * `onSegment` gets `{data, start, duration, discontinuity}`, with the times in
 * seconds. `onError` gets 'not-ts', 'codec', 'scrambled', or 'no-keyframe'.
 */
class TsCutter {
  constructor({onSegment, onError}) {
    this.error = '';
    this._onSegment = onSegment;
    this._onError = onError;
    // The bytes that wait for the next chunk: _join[_joinFrom.._joinEnd]
    this._join = new Uint8Array(TS_JOIN_BUFFER);
    this._joinFrom = 0;
    this._joinEnd = 0;
    this._synced = false;
    this._junk = 0;
    // PSI
    /** The languages of the audio streams. */
    this.languages = new Set();
    /** True when the channel has DVB or teletext subtitles. */
    this.subtitles = false;
    this._pat = {data: new Uint8Array(4096), size: 0};
    this._pmt = {data: new Uint8Array(4096), size: 0};
    this._program = 0;
    this._pmtPid = -1;
    this._section = null;  // the last PMT section
    this._psi = null;      // the PAT packet and the PMT packet
    this._videoKey = '';
    this._audioKey = '';
    this._changed = false;  // the next key frame starts new codecs
    // The streams of the PMT. `_clock` is the video, or the first audio of a
    // channel without video.
    this._tracks = new Map();
    this._clock = null;
    this._audio = null;
    // Segments. Each access unit starts a candidate `_next`. A key frame makes
    // the candidate the open segment, else its packets go to the open segment.
    // `_closing` waits for the end of the PES units that started in it.
    this._open = null;
    this._next = null;
    this._closing = null;
    this._closingEnd = 0;
    this._count = 0;
    this._broken = false;  // the next segment has a discontinuity
    // Time
    this._time = 0;  // the DTS of the last frame, without the 33-bit wrap
    this._rawTime = -1;
    this._frame = TS_CLOCK / 25;
    this._waitFrom = -1;  // the first frame after which no key frame came
    this._closedTime = 0;
    this._bytes = 0;      // the bytes after the last cut
    this._scrambled = 0;  // the scrambled packets in sequence
    this._audioRaw = -1;
    this._audioTime = 0;  // the audio after the last video frame
    // The search for NAL units
    this._scanning = false;
    this._zeros = 0;
    this._nalStage = 0;  // 1: a NAL header is next. 2: a slice header is next.
    this._sets = 0;
  }

  /** @return {number} The seconds of media after the first key frame. */
  get mediaSecs() {
    const open = this._open ? this._time - this._open.start : 0;
    return (this._closedTime + open) / TS_CLOCK;
  }

  /**
   * Reads the next bytes of the stream.
   * @param {!Uint8Array} chunk
   */
  push(chunk) {
    let at = 0;
    // The packet at the end of the last chunk continues in this chunk. Only
    // these bytes get a copy.
    while (!this.error && at < chunk.length && this._joinEnd > this._joinFrom) {
      if (this._join.length - this._joinEnd < TS_LOOK_AHEAD) {
        // Segments can have references to the old buffer
        const old = this._join.subarray(this._joinFrom, this._joinEnd);
        this._join = new Uint8Array(TS_JOIN_BUFFER);
        this._join.set(old);
        this._joinFrom = 0;
        this._joinEnd = old.length;
      }
      const before = this._joinEnd;
      const size = Math.min(chunk.length - at, TS_LOOK_AHEAD);
      this._join.set(chunk.subarray(at, at + size), before);
      this._joinEnd += size;
      at += size;
      this._joinFrom = this._read(this._join, this._joinFrom, this._joinEnd);
      if (this._joinFrom >= before) {
        at -= this._joinEnd - this._joinFrom;
        this._joinEnd = this._joinFrom;
      }
    }
    if (this.error || at >= chunk.length) return;
    at = this._read(chunk, at, chunk.length);
    if (this.error) return;
    const rest = chunk.length - at;
    if (this._join.length - this._joinEnd < rest) {
      this._join = new Uint8Array(TS_JOIN_BUFFER);
      this._joinEnd = 0;
    }
    this._joinFrom = this._joinEnd;
    this._join.set(chunk.subarray(at), this._joinFrom);
    this._joinEnd += rest;
  }

  /** Ends the stream: sends the last segment if it is sufficiently long. */
  flush() {
    if (this.error) return;
    const received = this._joinEnd > this._joinFrom || this._junk > 0;
    while (this._synced && !this.error &&
           this._joinEnd - this._joinFrom >= TS_PACKET &&
           this._join[this._joinFrom] === 0x47) {
      this._packet(this._join, this._joinFrom);
      this._joinFrom += TS_PACKET;
    }
    if (this.error) return;
    if (received && this._pmtPid < 0 && !this._synced) {
      // For example an error page that is shorter than 64 KB
      this._fail('not-ts');
      return;
    }
    if (this._next) this._move(this._next, this._open);
    this._next = null;
    this._scanning = false;
    if (this._closing) this._emit();
    const end = this._time + this._frame;
    if (this._open && end - this._open.start >= TS_MIN_LAST) {
      this._close(end);
      if (this._closing) this._emit();
    }
    this._open = null;
    // Ignore the remaining packets of the PES units
    for (const track of this._tracks.values()) {
      track.out = null;
      track.size = track.need = 0;
    }
    this._broken = true;
    this._waitFrom = -1;
    this._synced = false;
    this._joinFrom = this._joinEnd = 0;
  }

  /**
   * Stops the cutter.
   * @param {string} reason
   */
  _fail(reason) {
    this.error = reason;
    this._open = this._next = this._closing = null;
    this._tracks.clear();
    this._onError(reason);
  }

  /**
   * Finds and reads the packets of a buffer. The result does not depend on the
   * size of the chunks, because each decision waits for the same bytes.
   * @param {!Uint8Array} b
   * @param {number} at
   * @param {number} end
   * @return {number} The index of the first byte that waits for more data.
   */
  _read(b, at, end) {
    while (!this.error) {
      if (this._pmtPid < 0 && this._junk + TS_SYNC_SPAN >= TS_SYNC_LIMIT) {
        this._fail('not-ts');
        return at;
      }
      if (!this._synced) {
        if (at + TS_SYNC_SPAN >= end) return at;
        if (!this._isSync(b, at)) {
          at++;
          this._junk++;
          continue;
        }
        this._synced = true;
      }
      if (at + TS_PACKET >= end) return at;
      if (b[at + TS_PACKET] !== 0x47) {
        if (at + TS_LOOK_AHEAD > end) return at;
        // Packets that start in this packet show that its end is missing
        let i = at + 1;
        while (i < at + TS_PACKET && !this._isSync(b, i)) i++;
        this._junk += TS_PACKET;
        if (i < at + TS_PACKET) {
          at = i;
          continue;
        }
        this._synced = false;
      }
      this._packet(b, at);
      at += TS_PACKET;
    }
    return at;
  }

  /**
   * @param {!Uint8Array} b
   * @param {number} i
   * @return {boolean} True when 3 packets start at the index.
   */
  _isSync(b, i) {
    return b[i] === 0x47 && b[i + TS_PACKET] === 0x47 &&
        b[i + TS_SYNC_SPAN] === 0x47;
  }

  /**
   * Reads 1 packet.
   * @param {!Uint8Array} b
   * @param {number} at
   */
  _packet(b, at) {
    const pid = (b[at + 1] & 0x1f) << 8 | b[at + 2];
    // A packet with the error indicator, and a null packet
    if (b[at + 1] & 0x80 || pid === 0x1fff) return;
    const end = at + TS_PACKET;
    const flags = b[at + 3];
    let from = at + 4;
    if (flags & 0x20) from += 1 + b[from];
    if (!(flags & 0x10) || from > end) from = end;  // no payload
    const starts = (b[at + 1] & 0x40) !== 0 && from < end;
    // The PMT of a new program can use the PID of an old stream
    const track = pid === this._pmtPid ? null : this._tracks.get(pid);
    if (!track) {
      if (pid === 0)
        this._readPsi(this._pat, b, from, end, starts);
      else if (pid === this._pmtPid)
        this._readPsi(this._pmt, b, from, end, starts);
      return;
    }
    this._bytes += TS_PACKET;
    if (this._bytes > TS_KEY_BYTES) {
      this._fail('no-keyframe');
      return;
    }
    if (track === this._clock && from < end) {
      if (flags & 0xc0) {
        if (++this._scrambled >= TS_SCRAMBLED_PACKETS) this._fail('scrambled');
        return;
      }
      this._scrambled = 0;
    }
    if (starts) this._startUnit(track);
    const out = track.out;
    if (out) {
      const runs = out.runs;
      const n = runs.length;
      if (n && runs[n - 1] === at && runs[n - 3] === b)
        runs[n - 1] = end;
      else
        runs.push(b, at, end);
      out.bytes += TS_PACKET;
    }
    if (from < end) this._payload(track, b, from, end);
  }

  // ----- PAT and PMT -----

  /**
   * Collects the sections of the PAT or the PMT. A section can be longer than
   * 1 packet.
   * @param {{data: !Uint8Array, size: number}} table The data of the section
   *     that is not complete.
   * @param {!Uint8Array} b
   * @param {number} from
   * @param {number} end
   * @param {boolean} starts True when a section starts in this packet.
   */
  _readPsi(table, b, from, end, starts) {
    if (starts) {
      // The pointer: the bytes before the next section are part of the last
      const next = Math.min(end, from + 1 + b[from]);
      from++;
      if (table.size && from < next) this._addPsi(table, b, from, next);
      table.size = 0;
      from = next;
    } else if (!table.size) {
      return;
    }
    while (from < end && (table.size || b[from] !== 0xff) && !this.error)
      from += this._addPsi(table, b, from, end);
  }

  /**
   * Adds bytes to a section, and reads the section when it is complete.
   * @param {{data: !Uint8Array, size: number}} table
   * @param {!Uint8Array} b
   * @param {number} from
   * @param {number} end
   * @return {number} The number of bytes that are part of the section.
   */
  _addPsi(table, b, from, end) {
    const before = table.size;
    const data = table.data;
    while (from < end && table.size < 3) data[table.size++] = b[from++];
    if (table.size < 3) return table.size - before;
    const need = Math.min(data.length, 3 + ((data[1] & 0x0f) << 8 | data[2]));
    while (from < end && table.size < need) data[table.size++] = b[from++];
    const added = table.size - before;
    if (table.size < need) return added;
    const section = data.slice(0, need);
    table.size = 0;
    // The current version with a correct CRC. An incorrect PMT could stop a
    // channel that plays.
    if (need >= 12 && section[5] & 1 && !tsCrc(section, need)) {
      if (table === this._pat)
        this._readPat(section);
      else
        this._readPmt(section);
    }
    return added;
  }

  /**
   * Finds the PMT of the first program.
   * @param {!Uint8Array} s
   */
  _readPat(s) {
    if (s[0] !== 0) return;
    for (let i = 8; i + 8 <= s.length; i += 4) {
      const program = s[i] << 8 | s[i + 1];
      if (!program) continue;  // the network table
      const pid = (s[i + 2] & 0x1f) << 8 | s[i + 3];
      if (program !== this._program || pid !== this._pmtPid) {
        this._program = program;
        this._pmtPid = pid;
        this._pmt.size = 0;
        this._section = null;
      }
      return;
    }
  }

  /**
   * Reads the streams of the program.
   * @param {!Uint8Array} s
   */
  _readPmt(s) {
    if (s[0] !== 2 || (s[3] << 8 | s[4]) !== this._program) return;
    const old = this._section;
    if (old && old.length === s.length && old.every((v, i) => v === s[i]))
      return;
    const streams = [];
    let otherVideo = false;
    const end = s.length - 4;
    for (let i = 12 + ((s[10] & 0x0f) << 8 | s[11]); i + 5 <= end;) {
      const pid = (s[i + 1] & 0x1f) << 8 | s[i + 2];
      const next = Math.min(end, i + 5 + ((s[i + 3] & 0x0f) << 8 | s[i + 4]));
      const stream = {pid, type: s[i], kind: 'data', from: i + 5, end: next};
      this._setKind(stream, s);
      if (stream.kind === 'other')
        otherVideo = true;
      else
        streams.push(stream);
      i = next;
    }
    this._readInfo(s, streams);
    const video = streams.find(x => x.kind === 'video');
    const audios = streams.filter(x => x.kind === 'audio');
    if (!video && (otherVideo || (!audios.length && !this._clock))) {
      this._fail('codec');
      return;
    }
    if (!video && !audios.length) return;  // a PMT between 2 programs
    this._section = s;
    this._psi = this._makePsi(s, streams);
    this._setTracks(
        streams.filter(x => x.kind !== 'video' || x === video), video, audios);
  }

  /**
   * Finds the languages of the audio, and the subtitles that are not in the
   * video (DVB and teletext). Shaka Player plays only the first audio, and it
   * does not read these subtitles.
   * @param {!Uint8Array} s The section.
   * @param {!Array<!Object>} streams
   */
  _readInfo(s, streams) {
    this.languages = new Set();
    this.subtitles = false;
    for (const x of streams) {
      for (let i = x.from; i + 2 <= x.end; i += 2 + s[i + 1]) {
        if (s[i] === 0x0a && x.kind === 'audio' && s[i + 1] >= 3) {
          const lang =
              String.fromCharCode(...s.subarray(i + 2, i + 5)).toLowerCase();
          // An audio description is not a language
          if (!(s[i + 1] > 3 && s[i + 5] === 3) && !/^(nar|qad)$/.test(lang))
            this.languages.add(lang);
        }
        if (s[i] === 0x56 || s[i] === 0x59) this.subtitles = true;
      }
    }
  }

  /**
   * Finds what a stream of the PMT contains.
   * @param {!Object} stream
   * @param {!Uint8Array} s The section.
   */
  _setKind(stream, s) {
    const type = stream.type;
    if (type === TS_H264 || type === TS_HEVC)
      stream.kind = 'video';
    else if (TS_OTHER_VIDEO.has(type))
      stream.kind = 'other';
    else if (TS_AUDIO.has(type))
      stream.kind = 'audio';
    if (type !== 6) return;
    for (let i = stream.from; i + 2 <= stream.end; i += 2 + s[i + 1]) {
      const name =
          s[i] === 5 ? String.fromCharCode(...s.subarray(i + 2, i + 6)) : '';
      if (name === 'AV01' || name === 'HEVC') stream.kind = 'other';
      if (TS_AUDIO_TAGS.has(s[i]) || /^(Opus|AC-3|EAC3)$/.test(name)) {
        stream.kind = 'audio';
        // A different codec is a different type
        stream.type = name || 0x600 | s[i];
      }
    }
  }

  /**
   * Makes the PAT packet and the PMT packet of the segments. Shaka Player uses
   * the first entry of the PAT, which can be the network table, and it cannot
   * read a PMT that is longer than 1 packet.
   * @param {!Uint8Array} s The PMT section.
   * @param {!Array<!Object>} streams
   * @return {!Uint8Array}
   */
  _makePsi(s, streams) {
    const pid = this._pmtPid;
    const pat = [0, 0, 0, 0, 1, 0xc1, 0, 0];
    pat.push(s[3], s[4], 0xe0 | pid >> 8, pid & 0xff);
    let pmt = s;
    const room = TS_PACKET - 5;
    if (s.length > room) {
      // Keep the video and the audio, then the data that fits
      pmt = [...s.subarray(0, 10), 0xf0, 0];
      for (const kind of ['video', 'audio', 'data']) {
        for (const x of streams) {
          if (x.kind !== kind) continue;
          const size = x.end - x.from + 5;
          const free = room - 4 - pmt.length;
          if (size <= free)
            pmt.push(...s.subarray(x.from - 5, x.end));
          else if (kind !== 'data' && s[x.from - 5] !== 6 && free >= 5)
            pmt.push(...s.subarray(x.from - 5, x.from - 2), 0xf0, 0);
        }
      }
    }
    const psi = new Uint8Array(2 * TS_PACKET);
    psi.set(tsPsiPacket(0, pat));
    psi.set(tsPsiPacket(pid, pmt), TS_PACKET);
    return psi;
  }

  /**
   * Uses the streams of a new PMT.
   * @param {!Array<!Object>} streams
   * @param {!Object|undefined} video
   * @param {!Array<!Object>} audios
   */
  _setTracks(streams, video, audios) {
    const videoKey = video ? `${video.pid}:${video.type}` : '-';
    const audioKey = audios.map(x => `${x.pid}:${x.type}`).join();
    const first = !this._clock;
    // Without video, the audio is the clock
    const newClock =
        videoKey !== this._videoKey || (!video && audioKey !== this._audioKey);
    const changed = newClock || audioKey !== this._audioKey;
    this._videoKey = videoKey;
    this._audioKey = audioKey;
    if (newClock && !first) {
      // No frame of the old stream comes after this PMT
      if (this._next) this._move(this._next, null);
      this._next = null;
      this._scanning = false;
      if (this._open) this._close(this._time + this._frame);
      if (this._closing) this._emit();
      this._waitFrom = -1;
    }
    if (changed && !first) this._changed = true;
    const old = this._tracks;
    this._tracks = new Map();
    for (const {pid, type, kind} of streams) {
      let track = old.get(pid);
      if (!track || track.type !== type || (newClock && !first)) {
        track = {
          pid,
          type,
          // The open segment has the old PMT. Audio of a different codec in it
          // stops Shaka Player. Thus, this audio waits for the next segment.
          hold: changed && !first && kind === 'audio',
          out: null,  // the segment in which the current PES unit started
          at: 0,      // the position of the PES unit in this segment
          left: 0,    // the bytes of the PES unit that did not come
          head: new Uint8Array(19),  // the PES header to the end of the DTS
          size: 0,
          need: 0,
          skip: 0
        };
      }
      this._tracks.set(pid, track);
    }
    this._clock = this._tracks.get((video || audios[0]).pid);
    this._audio =
        video && audios.length ? this._tracks.get(audios[0].pid) : null;
    this._audioRaw = -1;
    if (this._closing) this._settle();
  }

  // ----- PES units and NAL units -----

  /**
   * Starts a PES unit. The full PES unit goes to 1 segment.
   * @param {!Object} track
   */
  _startUnit(track) {
    if (track === this._clock) {
      // A candidate without a slice continues in the next PES unit
      if (!this._next) {
        this._next = this._newSegment();
        this._next.psi = this._psi;
        this._next.changed = this._changed;
      }
      track.out = this._next;
      this._audioTime = 0;
    } else if (!track.hold) {
      track.out = this._next || this._open;
    } else if (this._next && this._next.changed) {
      if (!this._next.held) this._next.held = this._newSegment();
      track.out = this._next.held;
    } else {
      track.out = null;
    }
    track.at = track.out ? track.out.bytes : 0;
    track.left = Infinity;
    track.size = 0;
    track.need = 9;
    track.skip = 0;
    if (this._closing) this._settle();
  }

  /**
   * Reads the payload of a packet.
   * @param {!Object} track
   * @param {!Uint8Array} b
   * @param {number} from
   * @param {number} end
   */
  _payload(track, b, from, end) {
    if (track.size < track.need) {
      const head = track.head;
      while (from < end && track.size < track.need) {
        head[track.size++] = b[from++];
        if (track.size === 9) track.need = 9 + Math.min(10, head[8]);
      }
      if (track.size < track.need) return;
      this._readHeader(track);
      if (this.error) return;
    }
    track.left -= end - from;
    if (track.left <= 0 && this._closing && track.out === this._closing)
      this._settle();
    if (!this._scanning || track !== this._clock) return;
    const skip = Math.min(track.skip, end - from);
    track.skip -= skip;
    this._scan(b, from + skip, end);
  }

  /**
   * Reads a PES header.
   * @param {!Object} track
   */
  _readHeader(track) {
    const head = track.head;
    let time = -1;
    if (head[0] || head[1] || head[2] !== 1) {
      // A section, for example an ad marker
      track.left = 0;
    } else {
      const length = head[4] << 8 | head[5];
      track.left = length ? 6 + length - track.size : Infinity;
      track.skip = head[8] - (track.size - 9);
      // The DTS, else the PTS
      let i = 0;
      if (head[7] & 0x80 && track.size >= 14) i = 9;
      if ((head[7] & 0xc0) === 0xc0 && track.size >= 19) i = 14;
      if (i) {
        time = (head[i] & 0x0e) * 2 ** 29 + head[i + 1] * 2 ** 22 +
            (head[i + 2] & 0xfe) * 2 ** 14 + head[i + 3] * 2 ** 7 +
            (head[i + 4] >> 1);
      }
    }
    if (track === this._clock) {
      this._readFrame(time);
    } else if (track === this._audio && time >= 0) {
      // A radio channel can have a video stream without data
      const step = this._step(this._audioRaw, time);
      this._audioRaw = time;
      if (step > 0 && step < TS_JUMP_AHEAD) this._audioTime += step;
      if (this._audioTime > TS_KEY_WAIT) this._fail('no-keyframe');
    }
  }

  /**
   * @param {number} from The time before, or -1.
   * @param {number} to
   * @return {number} The ticks between 2 times with 33 bits.
   */
  _step(from, to) {
    if (from < 0) return 0;
    const step = to - from;
    if (step > TS_WRAP / 2) return step - TS_WRAP;
    return step < -TS_WRAP / 2 ? step + TS_WRAP : step;
  }

  /**
   * Uses the time of a new frame of the clock, and decides if the cutter must
   * look for a key frame in it.
   * @param {number} time The DTS, or -1.
   */
  _readFrame(time) {
    const next = this._next;
    if (!this._scanning) this._sets = 0;
    this._zeros = this._nalStage = 0;
    if (time < 0) {
      // A segment cannot start without a time
      if (!this._scanning) this._reject();
      return;
    }
    const step = this._step(this._rawTime, time);
    const jump = step < -TS_JUMP_BACK || step > TS_JUMP_AHEAD;
    if (this._rawTime < 0) {
      this._time = time;
    } else if (jump) {
      const end = this._time + this._frame;
      this._time = time;
      if (this._open) this._close(end);
      this._broken = true;
      this._waitFrom = -1;
    } else {
      this._time += step;
      if (step > 0 && step <= TS_TAIL_WAIT) this._frame = step;
    }
    this._rawTime = time;
    if (this._closing && this._time >= this._closingEnd) this._emit();
    if (!this._scanning || jump) next.start = this._time;
    if (this._waitFrom < 0) this._waitFrom = this._time;
    const age = this._open ? this._time - this._open.start : Infinity;
    if (this._videoKey === '-') {
      if (age >= TS_AUDIO_SEGMENT || next.changed)
        this._accept();
      else
        this._reject();
      return;
    }
    const min = this._count ? TS_MIN_SEGMENT : TS_MIN_FIRST;
    if (age >= min || next.changed)
      this._scanning = true;
    else
      this._reject();
  }

  /**
   * Looks for the parameter sets and the first slice of the candidate. A start
   * code can continue in the next packet.
   * @param {!Uint8Array} b
   * @param {number} from
   * @param {number} end
   */
  _scan(b, from, end) {
    for (let i = from; i < end; i++) {
      const v = b[i];
      if (this._nalStage === 1) {
        this._nalStage = 0;
        this._readNal(v);
      } else if (this._nalStage === 2) {
        this._nalStage = 0;
        // first_mb_in_slice is 0 (1 bit), then slice_type is 2, 4, 7, or 9:
        // the slice types of an I picture. Shaka Player does the same test.
        this._decide(
            (v & 0xf0) === 0xb0 || (v & 0xfc) === 0x94 || v === 0x88 ||
            v === 0x8a);
      } else if (v === 0) {
        this._zeros++;
      } else {
        if (v === 1 && this._zeros >= 2) this._nalStage = 1;
        this._zeros = 0;
      }
      if (!this._scanning) return;
    }
  }

  /**
   * Reads the first byte of a NAL unit.
   * @param {number} v
   */
  _readNal(v) {
    if (this._clock.type === TS_HEVC) {
      const type = v >> 1 & 0x3f;
      if (type === 32) this._sets |= TS_VPS;
      if (type === 33) this._sets |= TS_SPS;
      if (type === 34) this._sets |= TS_PPS;
      if (type < 32) {
        this._decide(
            this._sets === (TS_VPS | TS_SPS | TS_PPS) && type >= 16 &&
            type <= 21);
      }
      return;
    }
    const type = v & 0x1f;
    if (type === 7) this._sets |= TS_SPS;
    if (type === 8) this._sets |= TS_PPS;
    if (type < 1 || type > 5) return;
    const complete = this._sets === (TS_SPS | TS_PPS);
    // Some channels have no IDR picture, only I pictures
    if (complete && type === 1)
      this._nalStage = 2;
    else
      this._decide(complete && type === 5);
  }

  /**
   * @param {boolean} isKey True when the candidate starts with a key frame.
   */
  _decide(isKey) {
    this._scanning = false;
    if (isKey)
      this._accept();
    else
      this._reject();
  }

  // ----- Segments -----

  /** @return {!Object} An empty segment. */
  _newSegment() {
    return {
      runs: [],  // chunk, from, to, chunk, from, to...
      bytes: 0,
      psi: null,
      index: 0,
      changed: false,
      held: null,  // the streams that only a segment with the new PMT can have
      start: 0,
      duration: 0,
      discontinuity: false
    };
  }

  /**
   * Moves the packets of a segment to the end of a different segment.
   * @param {!Object} from
   * @param {?Object} to Null removes the packets.
   */
  _move(from, to) {
    for (const track of this._tracks.values()) {
      if (track.out !== from) continue;
      track.out = to;
      if (to) track.at += to.bytes;
    }
    if (from.held) this._move(from.held, null);
    if (!to) return;
    const runs = from.runs, old = to.runs;
    const n = old.length;
    let i = 0;
    if (n && runs.length && old[n - 3] === runs[0] && old[n - 1] === runs[1]) {
      old[n - 1] = runs[2];
      i = 3;
    }
    for (; i < runs.length; i++) old.push(runs[i]);
    to.bytes += from.bytes;
  }

  /** Starts a segment with the candidate. */
  _accept() {
    const next = this._next;
    this._next = null;
    if (next.held) {
      const held = next.held;
      next.held = null;
      this._move(held, next);
    }
    if (this._open) this._close(next.start);
    next.discontinuity = this._count > 0 && (this._broken || next.changed);
    this._broken = false;
    if (next.changed) {
      this._changed = false;
      for (const track of this._tracks.values()) track.hold = false;
    }
    this._open = next;
    this._waitFrom = next.start;
    this._bytes = next.bytes;
  }

  /** Adds the candidate to the open segment, because it is no key frame. */
  _reject() {
    this._move(this._next, this._open);
    this._next = null;
    if (this._waitFrom >= 0 && this._time - this._waitFrom > TS_KEY_WAIT)
      this._fail('no-keyframe');
  }

  /**
   * Closes the open segment.
   * @param {number} end
   */
  _close(end) {
    if (this._closing) this._emit();
    const segment = this._open;
    this._open = null;
    segment.index = this._count++;
    // The DTS can go back a little before new codecs
    segment.duration = Math.max(this._frame, end - segment.start);
    this._closedTime += segment.duration;
    this._closing = segment;
    this._closingEnd = this._time + TS_TAIL_WAIT;
    this._settle();
  }

  /** Sends the closed segment when all its PES units are complete. */
  _settle() {
    for (const track of this._tracks.values())
      if (track.out === this._closing && track.left > 0) return;
    this._emit();
  }

  /** Sends the closed segment. */
  _emit() {
    const segment = this._closing;
    this._closing = null;
    const data = new Uint8Array(segment.psi.length + segment.bytes);
    data.set(segment.psi);
    // The continuity counters of the PAT and the PMT
    data[3] |= segment.index & 0x0f;
    data[TS_PACKET + 3] |= segment.index & 0x0f;
    let size = segment.psi.length;
    const runs = segment.runs;
    for (let i = 0; i < runs.length; i += 3) {
      data.set(runs[i].subarray(runs[i + 1], runs[i + 2]), size);
      size += runs[i + 2] - runs[i + 1];
    }
    for (const track of this._tracks.values()) {
      if (track.out !== segment) continue;
      track.out = null;
      // Shaka Player plays the bytes of a PES unit that is not complete as
      // audio. Change its packets to null packets.
      if (track.left <= 0 || track.left === Infinity) continue;
      for (let i = segment.psi.length + track.at; i < size; i += TS_PACKET) {
        if (((data[i + 1] & 0x1f) << 8 | data[i + 2]) !== track.pid) continue;
        data[i + 1] = 0x1f;
        data[i + 2] = 0xff;
      }
    }
    this._onSegment({
      data,
      start: segment.start / TS_CLOCK,
      duration: segment.duration / TS_CLOCK,
      discontinuity: segment.discontinuity
    });
  }
}

/**
 * Finds the closed captions (CEA-608 and CEA-708) in the video of a segment.
 * US channels put the caption data in each frame, also when nobody speaks.
 * @param {!Uint8Array} data
 * @param {!Set<string>} found Gets the INSTREAM-ID values of HLS, for example
 *     'CC1' and 'SERVICE1'.
 */
function tsFindCaptions(data, found) {
  // 'GA94', then type 3: cc_data of ATSC A/53
  for (let i = data.indexOf(0x47); i >= 0; i = data.indexOf(0x47, i + 1)) {
    if (data[i + 1] !== 0x41 || data[i + 2] !== 0x39 || data[i + 3] !== 0x34 ||
        data[i + 4] !== 3)
      continue;
    const end = Math.min(data.length, i + 7 + 3 * (data[i + 5] & 0x1f));
    for (let k = i + 7; k + 3 <= end; k += 3) {
      // 5 marker bits. Other data: the next TS packet started.
      if ((data[k] & 0xf8) !== 0xf8) break;
      if (!(data[k] & 4)) continue;  // not valid
      const type = data[k] & 3, code = data[k + 1] & 0x7f;
      const control = code >= 0x10 && code < 0x20;
      if (type === 0)
        found.add(control && code & 8 ? 'CC2' : 'CC1');
      else if (type === 1 && control)
        found.add(code & 8 ? 'CC4' : 'CC3');
      else if (type > 1)
        found.add('SERVICE1');
    }
  }
}

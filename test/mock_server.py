"""Mock Xtream Codes server + static host for the IPTV Ultra app.

Serves the app from ../IPTVUltra at / and a fake
player_api.php at /player_api.php on the same origin (no CORS issues).
Counts get_short_epg requests so lazy loading can be verified at /__stats.
Sends some live channels as 1 continuous MPEG-TS stream (see TS_CHANNELS), and
the archive of one channel as MPEG-TS only (see TS_ARCHIVE).
"""
import http.server, json, time, urllib.parse, os, re, select, socket, sys
import calendar, threading

APP_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..',
                       'IPTVUltra')
N_CHANNELS = int(sys.argv[1]) if len(sys.argv) > 1 else 3000
PORT = 8765
stats = {
    'epg_requests': 0,
    'epg_stream_ids': [],
    'live_streams': 0,
    # The continuous streams: the open connections of each stream ID, the
    # maximum of open connections at the same time (all IDs), and the requests
    # of each ID for the .ts URL and for the playlist
    'ts_open': {},
    'ts_max': 0,
    'ts_total': {},
    'ts_playlists': {},
    # The path of each catch-up request, in the sequence of the requests
    'timeshift_urls': []
}
lock = threading.Lock()

CATS = [{
    'category_id': str(i),
    'category_name': f'Group {i:02d}'
} for i in range(1, 31)]
STREAMS = [{
    'num': i,
    'name': f'Channel {i:05d}',
    'stream_type': 'live',
    'stream_id': i,
    'stream_icon': '',
    'epg_channel_id': f'ch{i}.test' if i % 7 else '',
    'category_id': str((i % 30) + 1),
    'tv_archive': 1 if i % 50 == 0 else 0,
    'tv_archive_duration': 3 if i % 50 == 0 else 0,
} for i in range(1, N_CHANNELS + 1)
          ]  # every 50th channel offers a 3-day catch-up archive


def simple_data_table(stream_id):
    # Full table: 48 h of history plus the same future as the short EPG, half-hour slots, has_archive on past items
    import base64
    now = int(time.time())
    first = now - (now % 1800) - 48 * 3600
    out = []
    k = 0
    for s in range(first, now + 6 * 3600, 1800):
        out.append({
            'id':
                f'{stream_id}-full-{k}',
            'epg_id':
                '1',
            'lang':
                '',
            'title':
                base64.b64encode(f'Show {stream_id}-{k}'.encode()).decode(),
            'description':
                base64.b64encode(
                    f'Description for show {k} on channel {stream_id}'.encode()
                ).decode(),
            'start':
                time.strftime('%Y-%m-%d %H:%M:%S', time.gmtime(s)),
            'end':
                time.strftime('%Y-%m-%d %H:%M:%S', time.gmtime(s + 1800)),
            'channel_id':
                f'ch{stream_id}.test',
            'start_timestamp':
                str(s),
            'stop_timestamp':
                str(s + 1800),
            'now_playing':
                1 if s <= now < s + 1800 else 0,
            'has_archive':
                1 if s + 1800 <= now else 0,
        })
        k += 1
    return {'epg_listings': out}


def short_epg(stream_id, limit):
    now = int(time.time())
    start = now - (now % 1800) - 1800  # one slot of history
    out = []
    for k in range(limit):
        s = start + k * 1800
        out.append({
            'id': f'{stream_id}-{k}',
            'epg_id': '1',
            'title': '',
            'lang': '',
            'start': time.strftime('%Y-%m-%d %H:%M:%S', time.gmtime(s)),
            'end': time.strftime('%Y-%m-%d %H:%M:%S', time.gmtime(s + 1800)),
            'description': '',
            'channel_id': f'ch{stream_id}.test',
            'start_timestamp': str(s),
            'stop_timestamp': str(s + 1800),
        })
        import base64
        out[-1]['title'] = base64.b64encode(
            f'Show {stream_id}-{k}'.encode()).decode()
        out[-1]['description'] = base64.b64encode(
            f'Description for show {k} on channel {stream_id}'.encode()).decode(
            )
    return {'epg_listings': out}


def xmltv_text(provider=False):
    """An XMLTV file for the Xtream playlist, with the current times.

    Channel ch3.test is found by its id (other case), stream 7 (no EPG id) and
    stream 8 (EPG id ch8.test, not in the file) by a display name. The file
    also has a placeholder channel, a channel that is not in the playlist,
    programs out of the time range, and 1 program that stops before it
    starts.

    The provider file (xmltv.php) has times in +0100, as the provider. It has
    ch3.test with other titles (the first source is more important), ch4.test, and
    stream 14 (no EPG id) by name.
    """
    now = int(time.time())
    slot = now - (now % 1800)
    off = 3600 if provider else 0

    def ts(t):
        return time.strftime('%Y%m%d%H%M%S', time.gmtime(t + off)) + (
            ' +0100' if provider else ' +0000')

    def prog(ch, a, b, title, desc=''):
        d = f'<desc lang="en">{desc}</desc>' if desc else ''
        return (f'<programme start="{ts(a)}" stop="{ts(b)}" channel="{ch}">'
                f'<title lang="en">{title}</title>{d}</programme>')

    if provider:
        chans = [
            ('ch3.test', ['Three']),
            ('ch4.test', ['Four']),
            ('p14.xml', ['Channel 00014']),
        ]
        progs = [
            prog('ch3.test', slot, slot + 1800, 'Provider Three'),
            prog('ch4.test', slot, slot + 1800, 'Provider Four'),
            prog('p14.xml', slot, slot + 1800, 'Provider Fourteen'),
        ]
    else:
        chans = [
            ('dummy-1', ['Channel 00003']),
            ('CH3.TEST', ['Three']),
            ('seven.xml', ['Seven', 'Channel 00007']),
            ('ch8.other', ['Channel 00008']),
            ('elsewhere.xml', ['Somewhere Else']),
        ]
        progs = [
            prog('dummy-1', slot, slot + 7200, 'PLACEHOLDER'),
            prog('CH3.TEST', now - 6 * 3600, now - 5 * 3600, 'Too old'),
            prog('CH3.TEST', slot - 1800, slot, 'Before 3'),
            prog('CH3.TEST', slot, slot + 1800, 'Tom &amp; Jerry', 'D' * 300),
            prog('CH3.TEST', slot + 1800, slot + 3600, 'After 3'),
            prog('CH3.TEST', slot + 3600, slot + 3000,
                 'Stops before it starts'),
            prog('CH3.TEST', now + 30 * 3600, now + 31 * 3600, 'Too far'),
            prog('seven.xml', slot, slot + 1800, 'Seven Now'),
            prog('ch8.other', slot, slot + 1800, 'Eight Now'),
            prog('elsewhere.xml', slot, slot + 1800, 'Not in the playlist'),
        ]
    out = ['<?xml version="1.0" encoding="UTF-8"?><tv>']
    for cid, names in chans:
        dn = ''.join(f'<display-name>{n}</display-name>' for n in names)
        out.append(f'<channel id="{cid}">{dn}</channel>')
    out += progs
    out.append('</tv>')
    return ''.join(out).encode()


# ---- VOD / series fixtures ----
VOD_CATS = [{
    'category_id': str(100 + i),
    'category_name': n
} for i, n in enumerate(
    ['Action', 'Comedy', 'Drama', 'Kids', '4K Movies', 'Adult XXX'])]
VOD = []
for _ci, _c in enumerate(VOD_CATS):
    for _j in range(60):
        VOD.append({
            'num': _j,
            'name': f"{_c['category_name']} Movie {_j + 1:02d}",
            'stream_type': 'movie',
            'stream_id': 5000 + _ci * 100 + _j,
            'stream_icon': '',
            'rating': f"{5 + (_j % 5)}.{_j % 10}",
            'rating_5based': 3,
            'added': str(1700000000 + _ci * 86400 + _j * 3600),
            'category_id': _c['category_id'],
            'container_extension': 'mp4',
            'genre': 'Thriller, Crime' if _j % 3 == 0 else 'Family',
            'year': str(1990 + _j % 30)
        })
SERIES_CATS = [{
    'category_id': str(200 + i),
    'category_name': n
} for i, n in enumerate(['Drama Series', 'Comedy Series', 'Adult Series'])]
SERIES = []
for _ci, _c in enumerate(SERIES_CATS):
    for _j in range(20):
        SERIES.append({
            'num': _j,
            'name': f"{_c['category_name']} Show {_j + 1:02d}",
            'series_id': 7000 + _ci * 100 + _j,
            'cover': '',
            'plot': f'Plot of show {_j + 1}.',
            'cast': 'A. Actor, B. Actor',
            'director': 'D. Director',
            'genre': 'Drama',
            'releaseDate': '2021-03-01',
            'last_modified': str(1700000000 + _ci * 86400 + _j * 3600),
            'rating': '8.1',
            'rating_5based': 4,
            'backdrop_path': [],
            'youtube_trailer': '',
            'episode_run_time': '45',
            'category_id': _c['category_id']
        })
CLIP = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'fixtures',
                    'clip.mp4')


def series_info(sid):
    eps = {}
    for season in (1, 2):
        eps[str(season)] = [{
            'id': str(80000 + sid * 10 + season * 3 + e),
            'episode_num': e,
            'title': f'S{season} E{e} Title',
            'container_extension': 'mp4',
            'info': {
                'duration': '00:00:20',
                'duration_secs': 20,
                'plot': f'Episode {e} of season {season}.',
                'movie_image': ''
            },
            'season': season
        } for e in range(1, 4 if season == 1 else 3)]
    return {
        'seasons': [],
        'info': {
            'name': f'Show {sid}',
            'plot': 'Series plot.',
            'cast': 'A. Actor',
            'director': 'D. Director',
            'genre': 'Drama',
            'releaseDate': '2021-03-01',
            'rating': '8.1',
            'backdrop_path': [],
            'cover': ''
        },
        'episodes': eps
    }


# ---- Continuous MPEG-TS live channels ----
# /live/<user>/<pass>/<id>.ts is 1 endless stream, as from an Xtream provider.
# /live/<user>/<pass>/<id>.m3u8 is the same channel as an HLS live playlist.
# All channels have the same timeline, which continues after a reconnect.
#   9001  a fast burst of the last 6 to 8 s, then real time
#   9002  the .ts URL answers HTTP 403
#   9003  the .ts URL answers HTTP 200 with a playlist text
#   9004  the server closes each connection after 4 s. The next connection
#         sends the last seconds again, as all providers do.
#   9005  no burst: real time from the start
# The other IDs have no stream: HTTP 404.
TS_CHANNELS = ('9001', '9002', '9003', '9004', '9005')
TS_URL = re.compile(r'/live/[^/]+/[^/]+/(\d+)\.(ts|m3u8)$')
TS_EPOCH = time.time() - 600  # the time of frame 0 of the timeline
TS_BURST_S = 6
TS_CUT_S = 4
TS_SEG_S = 2  # a key frame each 2 s, as in the fixture
FPS = 50
AUDIO_PER_PES = 8

# ---- .ts channels of an M3U playlist ----
# /raw/9001.ts  the same endless stream as the live channel 9001. Its ID in
#               the stats is raw9001.
# /raw/file.ts  a file of 6 s with a Content-Length
RAW_URL = re.compile(r'/raw/(9001|file)\.ts$')

# ---- A catch-up archive that is only MPEG-TS ----
# /timeshift/<user>/<pass>/<minutes>/<YYYY-MM-DD:HH-MM>/9050.ts is the media
# from that minute (UTC). The .m3u8 URL of this stream ID answers HTTP 404.
# The frame number comes from the time of day, thus 2 requests have the same
# time stamps for the same time. The first 60 s come immediately, and then the
# media comes at 10 times real time. Thus, a position far ahead is not in the
# data that the app has.
TS_ARCHIVE = '9050'
TS_ARCHIVE_URL = re.compile(
    r'/timeshift/[^/]+/[^/]+/(\d+)/(\d{4}-\d\d-\d\d:\d\d-\d\d)/' + TS_ARCHIVE +
    r'\.(ts|m3u8)$')
# The time of frame 0: a full minute, 6 h before the start of the server. Then
# the 33-bit time stamps do not start again at 0 during the tests.
TS_ARCHIVE_EPOCH = int(TS_EPOCH) // 60 * 60 - 6 * 3600
TS_ARCHIVE_BURST_S = 60
TS_ARCHIVE_SPEED = 10


class TsLoop:
    """The hls50 segments as an endless stream with a continuous timeline.

    A loop of the segments is not continuous: the audio of the 3 segments is
    3360 ticks (1.75 frames) longer than the video. Thus, this class puts the
    frames into new packets and does not copy the packets. Each video frame is
    1800 ticks and each audio frame is 1920 ticks after the frame before it.
    4 loops of the video have the length of 1125 audio frames, thus the audio
    does not move away from the video.
    """
    VIDEO, AUDIO = 0x100, 0x101
    V_TICKS, A_TICKS = 1800, 1920

    def __init__(self):
        data = b''
        for i in range(3):
            path = os.path.join(os.path.dirname(CLIP), 'hls50', f'seg{i}.ts')
            with open(path, 'rb') as f:
                data += f.read()
        pes = {self.VIDEO: [], self.AUDIO: []}
        self.tables = {}  # PID -> the PAT or the PMT packet
        for o in range(0, len(data), 188):
            p = data[o:o + 188]
            pid = (p[1] & 0x1f) << 8 | p[2]
            if pid not in pes:
                if p[1] & 0x40 and pid in (0, 0x1000):
                    self.tables.setdefault(pid, p)
                continue
            payload = p[5 + p[4]:] if p[3] & 0x20 else p[4:]
            if p[1] & 0x40:
                pes[pid].append(bytearray())
            pes[pid][-1] += payload
        self.v0 = self.pts(pes[self.VIDEO][0])
        self.a0 = self.pts(pes[self.AUDIO][0])
        self.video = [bytes(u[9 + u[8]:]) for u in pes[self.VIDEO]]
        adts = b''.join(bytes(u[9 + u[8]:]) for u in pes[self.AUDIO])
        self.audio = []
        while adts:
            n = (adts[3] & 3) << 11 | adts[4] << 3 | adts[5] >> 5
            self.audio.append(adts[:n])
            adts = adts[n:]

    @staticmethod
    def pts(u):
        return ((u[9] >> 1 & 7) << 30 | u[10] << 22 | u[11] >> 1 << 15 |
                u[12] << 7 | u[13] >> 1)

    @staticmethod
    def packets(pid, pes, cc, pcr=None, key=False):
        """The TS packets of 1 PES unit. cc keeps the counter of each PID."""
        out = []
        pos = 0
        while pos < len(pes):
            body = b''  # the adaptation field without its length
            if pos == 0 and pcr is not None:
                body = bytes([0x50 if key else 0x10]) + (
                    (pcr % 2**33) << 15 | 0x3f << 9).to_bytes(6, 'big')
            room = 184 - (len(body) + 1 if body else 0)
            pad = room - (len(pes) - pos)
            if pad > 1 and not body:
                body = b'\0' + b'\xff' * (pad - 2)
            elif pad > 0 and body:
                body += b'\xff' * pad
            # A field with the length 0 fills 1 byte
            af = bytes([len(body)]) + body if body or pad == 1 else b''
            n = 184 - len(af)
            cc[pid] = (cc.get(pid, -1) + 1) & 15
            out.append(
                bytes([
                    0x47, (0x40 if pos == 0 else 0) | pid >> 8, pid & 0xff,
                    (0x30 if af else 0x10) | cc[pid]
                ]) + af + pes[pos:pos + n])
            pos += n
        return b''.join(out)

    @staticmethod
    def pes(stream_id, pts, data):
        """A PES unit with a PTS. The video has the length 0, as in the file."""
        pts %= 2**33
        size = 0 if stream_id == 0xe0 else len(data) + 8
        return bytes([
            0, 0, 1, stream_id, size >> 8, size & 0xff, 0x80, 0x80, 5,
            0x21 | pts >> 30 << 1, pts >> 22 & 0xff, pts >> 14 & 0xfe | 1,
            pts >> 7 & 0xff, pts << 1 & 0xfe | 1
        ]) + data

    def table(self, pid, cc):
        cc[pid] = (cc.get(pid, -1) + 1) & 15
        p = self.tables[pid]
        return p[:3] + bytes([p[3] & 0xf0 | cc[pid]]) + p[4:]

    def frames(self, first, last, cc):
        """The stream from video frame `first` to `last - 1` of the timeline.

        Args:
          first, last: the numbers of video frames since frame 0.
          cc: a dict with the continuity counters. The caller keeps it for the
            next part of the stream.
        """
        out = []
        for f in range(first, last):
            dts = self.v0 + f * self.V_TICKS
            key = f % (FPS * TS_SEG_S) == 0
            if key or f % 25 == 0:
                out += [self.table(0, cc), self.table(0x1000, cc)]
            out.append(
                self.packets(self.VIDEO,
                             self.pes(0xe0, dts,
                                      self.video[f % len(self.video)]), cc,
                             dts - 63000, key))
            # The audio PES units that start before the next video frame
            a = -((self.a0 - dts) // self.A_TICKS)
            while self.a0 + a * self.A_TICKS < dts + self.V_TICKS:
                if a % AUDIO_PER_PES == 0:
                    data = b''.join(
                        self.audio_frame(a + i) for i in range(AUDIO_PER_PES))
                    out.append(
                        self.packets(
                            self.AUDIO,
                            self.pes(0xc0, self.a0 + a * self.A_TICKS, data),
                            cc))
                a += 1
        return b''.join(out)

    def audio_frame(self, a):
        """Audio frame `a` of the timeline: the sound of its video loop."""
        loop_ticks = len(self.video) * self.V_TICKS
        loop = a * self.A_TICKS // loop_ticks
        start = -(-loop * loop_ticks // self.A_TICKS)
        return self.audio[a - start]


_ts_loop = None
_ts_conns = {}  # the socket of each open stream -> its stream ID


def ts_loop():
    global _ts_loop
    with lock:
        if _ts_loop is None:
            _ts_loop = TsLoop()
        return _ts_loop


def ts_live_frame():
    """The video frame that is live at this time."""
    return int((time.time() - TS_EPOCH) * FPS)


def ts_close(conn):
    """Removes a stream from the count. The caller holds the lock."""
    sid = _ts_conns.pop(conn, None)
    if sid is not None:
        stats['ts_open'][sid] -= 1


def ts_open(conn, sid):
    """Counts a new stream.

    The server sees a closed connection only at its next write. Thus, this
    function first removes the streams whose client closed the connection. An
    app that stops 1 stream and then starts the next one has a maximum of 1. On
    the same computer, the close can come some ms after the new request.
    """
    end = time.time() + 0.2
    while True:
        with lock:
            for c in list(_ts_conns):
                try:
                    if (select.select([c], [], [], 0)[0] and
                            not c.recv(1, socket.MSG_PEEK)):
                        ts_close(c)
                except (OSError, ValueError):
                    ts_close(c)
            if not _ts_conns or time.time() > end:
                break
        time.sleep(0.01)
    with lock:
        _ts_conns[conn] = sid
        stats['ts_open'][sid] = stats['ts_open'].get(sid, 0) + 1
        stats['ts_max'] = max(stats['ts_max'], len(_ts_conns))


def ts_playlist():
    """The HLS live playlist: the last 5 segments of the timeline."""
    n = ts_live_frame() // (FPS * TS_SEG_S)
    return ('#EXTM3U\n#EXT-X-VERSION:3\n'
            f'#EXT-X-TARGETDURATION:{TS_SEG_S}\n'
            f'#EXT-X-MEDIA-SEQUENCE:{n - 5}\n' +
            ''.join(f'#EXTINF:{TS_SEG_S}.000000,\n/hlslive/{i}.ts\n'
                    for i in range(n - 5, n))).encode()


class H(http.server.SimpleHTTPRequestHandler):

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=APP_DIR, **kw)

    def log_message(self, *a):
        pass

    def send_json(self, obj):
        body = json.dumps(obj).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def send_clip(self, path=CLIP, ctype='video/mp4'):
        data = open(path, 'rb').read()
        rng = self.headers.get('Range')
        start, end = 0, len(data) - 1
        if rng and rng.startswith('bytes='):
            a, _, b = rng[6:].partition('-')
            if a:
                start = int(a)
            if b:
                end = min(int(b), len(data) - 1)
            self.send_response(206)
            self.send_header('Content-Range',
                             f'bytes {start}-{end}/{len(data)}')
        else:
            self.send_response(200)
        self.send_header('Accept-Ranges', 'bytes')
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(end - start + 1))
        self.end_headers()
        self.wfile.write(data[start:end + 1])

    def send_body(self, body, ctype):
        self.send_response(200)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def send_ts(self, sid):
        """Sends the endless stream of a channel until the client stops."""
        loop = ts_loop()
        ts_open(self.connection, sid)
        try:
            self.send_response(200)
            self.send_header('Content-Type', 'video/mp2t')
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            live = ts_live_frame()
            burst = 0 if sid == '9005' else TS_BURST_S * FPS
            # Start at a key frame
            f = (live - burst) // (FPS * TS_SEG_S) * FPS * TS_SEG_S
            # The stream is never more than `ahead` frames after the clock. For
            # 9005, the first frame goes now and not with the burst.
            ahead = live - f if sid == '9005' else 0
            end = time.time() + TS_CUT_S if sid == '9004' else None
            cc = {}
            while end is None or time.time() < end:
                to = ts_live_frame() - ahead + 1
                # Parts of 0.5 s or less: the client can stop the burst
                to = min(to, f + FPS // 2)
                if to > f:
                    self.wfile.write(loop.frames(f, to, cc))
                    f = to
                if f > ts_live_frame() - ahead:
                    time.sleep(0.04)
        except OSError:
            pass  # the client closed the connection
        finally:
            with lock:
                ts_close(self.connection)

    def send_ts_archive(self, mins, start):
        """Sends the media of `mins` minutes of the .ts archive.

        Args:
          mins: the length in minutes.
          start: the start minute (UTC), as in the URL.
        """
        t = calendar.timegm(time.strptime(start, '%Y-%m-%d:%H-%M'))
        # The archive has no media of the future
        stop = min(t + mins * 60, int(time.time()))
        first = f = (t - TS_ARCHIVE_EPOCH) * FPS
        last = (stop - TS_ARCHIVE_EPOCH) * FPS
        loop = ts_loop()
        ts_open(self.connection, TS_ARCHIVE)
        try:
            self.send_response(200)
            self.send_header('Content-Type', 'video/mp2t')
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            begin = time.time()
            cc = {}
            while f < last:
                secs = TS_ARCHIVE_BURST_S + (time.time() -
                                             begin) * TS_ARCHIVE_SPEED
                # Parts of 1 s or less: the client can stop the download
                to = min(last, first + int(secs * FPS), f + FPS)
                if to > f:
                    self.wfile.write(loop.frames(f, to, cc))
                    f = to
                else:
                    time.sleep(0.04)
        except OSError:
            pass  # the client closed the connection
        finally:
            with lock:
                ts_close(self.connection)

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        q = urllib.parse.parse_qs(u.query)
        m = TS_URL.match(u.path)
        if m and m[1] in TS_CHANNELS:
            sid, ext = m.groups()
            key = 'ts_total' if ext == 'ts' else 'ts_playlists'
            with lock:
                stats[key][sid] = stats[key].get(sid, 0) + 1
            if ext == 'm3u8' or sid == '9003':
                return self.send_body(ts_playlist(),
                                      'application/vnd.apple.mpegurl')
            if sid == '9002':
                return self.send_error(403)
            return self.send_ts(sid)
        m = RAW_URL.match(u.path)
        if m:
            sid = 'raw' + m[1]
            with lock:
                stats['ts_total'][sid] = stats['ts_total'].get(sid, 0) + 1
            if m[1] == 'file':
                data = b''
                for i in range(3):
                    path = os.path.join(os.path.dirname(CLIP), 'hls50',
                                        f'seg{i}.ts')
                    with open(path, 'rb') as f:
                        data += f.read()
                return self.send_body(data, 'video/mp2t')
            return self.send_ts(sid)
        m = re.match(r'/hlslive/(\d+)\.ts$', u.path)
        if m:
            f = int(m[1]) * FPS * TS_SEG_S
            return self.send_body(ts_loop().frames(f, f + FPS * TS_SEG_S, {}),
                                  'video/mp2t')
        if u.path.startswith('/timeshift/'):
            with lock:
                stats['timeshift_requests'] = stats.get('timeshift_requests',
                                                        0) + 1
                stats['last_timeshift'] = u.path
                stats['timeshift_urls'].append(u.path)
            m = TS_ARCHIVE_URL.match(u.path)
            if m:
                if m[3] == 'm3u8':
                    return self.send_error(404)
                with lock:
                    stats['ts_total'][TS_ARCHIVE] = stats['ts_total'].get(
                        TS_ARCHIVE, 0) + 1
                return self.send_ts_archive(int(m[1]), m[2])
            if u.path.endswith('.m3u8'):
                # The archive as HLS: a VOD playlist of the hls50 segments.
                # The stream ID 404 has no HLS archive.
                if u.path.endswith('/404.m3u8'):
                    self.send_error(404)
                    return
                body = (b'#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n'
                        b'#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n' +
                        b''.join(b'#EXTINF:2.000000,\n/hls50/seg%d.ts\n' % i
                                 for i in range(3)) + b'#EXT-X-ENDLIST\n')
                self.send_response(200)
                self.send_header('Content-Type',
                                 'application/vnd.apple.mpegurl')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            return self.send_clip()
        if u.path == '/hlsrestart/index.m3u8':
            # A provider relay that restarts: the first playlist has segment 0,
            # each later playlist starts again at MEDIA-SEQUENCE 0 with a
            # different segment. Each value of ?r= is a different relay.
            with lock:
                relays = stats.setdefault('relay_playlists', {})
                key = q.get('r', [''])[0]
                n = relays[key] = relays.get(key, 0) + 1
            segs = ['seg0.ts'] if n == 1 else ['seg1.ts', 'seg2.ts']
            body = ('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n'
                    '#EXT-X-MEDIA-SEQUENCE:0\n' +
                    ''.join('#EXTINF:2.000000,\n/hls50/%s\n' % s
                            for s in segs)).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/vnd.apple.mpegurl')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if u.path == '/hlsdead/index.m3u8':
            # A provider relay that restarts and whose first URL dies: the
            # first playlist has segment 0, the next 6 answers are HTTP 509,
            # then the playlist comes with new segments. Each value of ?r= is
            # a different relay.
            with lock:
                relays = stats.setdefault('dead_playlists', {})
                key = q.get('r', [''])[0]
                n = relays[key] = relays.get(key, 0) + 1
            if 2 <= n <= 7:
                self.send_response(509)
                self.send_header('Content-Length', '0')
                self.end_headers()
                return
            segs = ['seg0.ts'] if n == 1 else ['seg1.ts', 'seg2.ts']
            body = ('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n'
                    '#EXT-X-MEDIA-SEQUENCE:0\n' +
                    ''.join('#EXTINF:2.000000,\n/hls50/%s\n' % s
                            for s in segs)).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/vnd.apple.mpegurl')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if u.path == '/hlscold/index.m3u8':
            # A provider relay that is not ready: the first 2 answers are a
            # text, then the playlist comes. Each value of ?r= is a relay.
            # With ?fail=1, the second answer is HTTP 509 (a rejected request).
            # With ?never=1, each answer is the text (the relay does not start).
            with lock:
                relays = stats.setdefault('cold_playlists', {})
                key = q.get('r', [''])[0]
                n = relays[key] = relays.get(key, 0) + 1
            if n == 2 and q.get('fail', [''])[0] == '1':
                self.send_response(509)
                self.send_header('Content-Length', '0')
                self.end_headers()
                return
            if n <= 2 or q.get('never', [''])[0] == '1':
                body = b'Cannot read /home/nxt/storage/streams/1_.m3u8'
                ctype = 'text/plain'
            else:
                body = ('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n'
                        '#EXT-X-MEDIA-SEQUENCE:0\n' +
                        ''.join('#EXTINF:2.000000,\n/hls50/seg%d.ts\n' % i
                                for i in range(3))).encode()
                ctype = 'application/vnd.apple.mpegurl'
            self.send_response(200)
            self.send_header('Content-Type', ctype)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if u.path.startswith('/hlsblack/'):
            # An event that is finished: only a black placeholder segment
            if u.path.endswith('.m3u8'):
                body = (b'#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n'
                        b'#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:2.000000,\n'
                        b'/hlsblack/video/black.ts\n#EXT-X-ENDLIST\n')
                ctype = 'application/vnd.apple.mpegurl'
            else:
                body = open(
                    os.path.join(os.path.dirname(CLIP), 'hls50', 'seg0.ts'),
                    'rb').read()
                ctype = 'video/mp2t'
            self.send_response(200)
            self.send_header('Content-Type', ctype)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if u.path == '/hlsflap/index.m3u8':
            # A provider relay that answers "Cannot read" between 2 good
            # playlists. Each value of ?r= is a relay.
            with lock:
                relays = stats.setdefault('flap_playlists', {})
                key = q.get('r', [''])[0]
                n = relays[key] = relays.get(key, 0) + 1
            if 2 <= n <= 4:
                body = b'Cannot read /home/nxt/storage/streams/1_.m3u8'
                ctype = 'text/plain'
            else:
                body = ('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n'
                        '#EXT-X-MEDIA-SEQUENCE:0\n' +
                        ''.join('#EXTINF:2.000000,\n/hls50/seg%d.ts\n' % i
                                for i in range(2 if n == 1 else 3))).encode()
                ctype = 'application/vnd.apple.mpegurl'
            self.send_response(200)
            self.send_header('Content-Type', ctype)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        parts = u.path.split('/')
        # hls50: a 6 s HLS clip, 50 fps, no FRAME-RATE in the playlist (like the
        # provider's). hls50noidr: the same clip with no IDR slice, thus the
        # browser buffers no video frame from the transmuxed segments.
        if len(parts) == 3 and parts[1] in ('hls50', 'hls50noidr'):
            name = parts[2]
            path = os.path.join(os.path.dirname(CLIP), parts[1], name)
            if not os.path.isfile(path):
                self.send_response(404)
                self.end_headers()
                return
            data = open(path, 'rb').read()
            self.send_response(200)
            self.send_header(
                'Content-Type', 'application/vnd.apple.mpegurl'
                if name.endswith('.m3u8') else 'video/mp2t')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        if u.path.startswith('/movie/') or u.path.startswith('/series/'):
            with lock:
                stats['media_requests'] = stats.get('media_requests', 0) + 1
                stats['last_media'] = u.path
            if u.path.endswith('.webm'):
                # The ID 901 has audio data only in the first second, as
                # provider files with audio tracks and no sound
                name = 'noaudio.webm' if u.path.endswith(
                    '/901.webm') else 'audio.webm'
                return self.send_clip(os.path.join(os.path.dirname(CLIP), name),
                                      'video/webm')
            return self.send_clip()
        if u.path == '/xmltv.php':
            # The provider sends its file with Content-Encoding gzip
            import gzip
            body = gzip.compress(xmltv_text(provider=True))
            with lock:
                stats['provider_xmltv_requests'] = stats.get(
                    'provider_xmltv_requests', 0) + 1
            self.send_response(200)
            self.send_header('Content-Type', 'application/xml; charset=utf-8')
            self.send_header('Content-Encoding', 'gzip')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if u.path in ('/xmltv.xml', '/xmltv.xml.gz'):
            # The .gz file comes as a file (no Content-Encoding), as from a
            # download shop
            import gzip
            body = xmltv_text()
            gz = u.path.endswith('.gz')
            if gz:
                body = gzip.compress(body)
            with lock:
                stats['xmltv_requests'] = stats.get('xmltv_requests', 0) + 1
            self.send_response(200)
            self.send_header('Content-Type',
                             'application/x-gzip' if gz else 'application/xml')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if u.path == '/__stats':
            with lock:
                return self.send_json(stats)
        if u.path == '/__cons':
            with lock:
                stats['cons'] = {
                    'active': int(q.get('active', ['0'])[0]),
                    'max': int(q.get('max', ['1'])[0])
                }
            return self.send_json({'ok': True})
        if u.path == '/__reset':
            with lock:
                stats['epg_requests'] = 0
                stats['epg_stream_ids'] = []
                stats['vod_requests'] = 0
                stats['vod_actions'] = []
                stats['media_requests'] = 0
                stats['timeshift_requests'] = 0
                stats['timeshift_urls'] = []
                stats['full_epg_requests'] = 0
                stats['ts_max'] = len(_ts_conns)
                stats['ts_total'] = {}
                stats['ts_playlists'] = {}
            return self.send_json({'ok': True})
        if u.path == '/player_api.php':
            if q.get('username', [''])[0] != 'user' or q.get('password',
                                                             [''])[0] != 'pass':
                return self.send_json({'user_info': {'auth': 0}})
            action = q.get('action', [''])[0]
            if action == '':
                with lock:
                    cons = dict(stats.get('cons', {'active': 0, 'max': 1}))
                return self.send_json({
                    'user_info': {
                        'auth': 1,
                        'username': 'user',
                        'status': 'Active',
                        'active_cons': str(cons['active']),
                        'max_connections': str(cons['max'])
                    },
                    'server_info': {
                        'timezone': 'Europe/Amsterdam'
                    }
                })
            if action == 'get_live_categories':
                return self.send_json(CATS)
            if action == 'get_live_streams':
                with lock:
                    stats['live_streams'] += 1
                return self.send_json(STREAMS)
            if action in ('get_vod_categories', 'get_vod_streams',
                          'get_vod_info', 'get_series_categories', 'get_series',
                          'get_series_info'):
                with lock:
                    stats['vod_requests'] = stats.get('vod_requests', 0) + 1
                    stats.setdefault('vod_actions', []).append(action + (
                        '@' +
                        q['category_id'][0] if 'category_id' in q else ''))
                cid = q.get('category_id', [None])[0]
                if action == 'get_vod_categories':
                    return self.send_json(VOD_CATS)
                if action == 'get_series_categories':
                    return self.send_json(SERIES_CATS)
                if action == 'get_vod_streams':
                    return self.send_json([
                        v for v in VOD if cid is None or v['category_id'] == cid
                    ])
                if action == 'get_series':
                    return self.send_json([
                        v for v in SERIES
                        if cid is None or v['category_id'] == cid
                    ])
                if action == 'get_vod_info':
                    vid = int(q.get('vod_id', ['0'])[0])
                    v = next((x for x in VOD if x['stream_id'] == vid), None)
                    if not v:
                        return self.send_json({})
                    return self.send_json({
                        'info': {
                            'movie_image': '',
                            'plot': f"Plot of {v['name']}.",
                            'cast': 'A. Actor, B. Actor',
                            'director': 'D. Director',
                            'genre': 'Action',
                            'releasedate': '2023-05-01',
                            'duration': '00:00:20',
                            'duration_secs': 20,
                            'rating': v['rating'],
                            'backdrop_path': [],
                            'tmdb_id': '123',
                            'age': 'PG-13',
                            'country': 'USA',
                            'youtube_trailer': 'abc123',
                            'bitrate': 5000000,
                            'video': {
                                'width': 1920,
                                'height': 1080,
                                'codec_name': 'h264',
                                'r_frame_rate': '24000/1001'
                            },
                            'audio': {
                                'codec_name': 'aac',
                                'channels': 6
                            }
                        },
                        'movie_data': {
                            'stream_id': vid,
                            'name': v['name'],
                            'container_extension': 'mp4',
                            'category_id': v['category_id']
                        }
                    })
                if action == 'get_series_info':
                    return self.send_json(
                        series_info(int(q.get('series_id', ['0'])[0])))
            if action == 'get_simple_data_table':
                sid = int(q.get('stream_id', ['0'])[0])
                with lock:
                    stats['full_epg_requests'] = stats.get(
                        'full_epg_requests', 0) + 1
                return self.send_json(simple_data_table(sid))
            if action == 'get_short_epg':
                sid = int(q.get('stream_id', ['0'])[0])
                limit = int(q.get('limit', ['4'])[0])
                with lock:
                    stats['epg_requests'] += 1
                    stats['epg_stream_ids'].append(sid)
                if sid % 5 == 0 and sid % 50 != 0:
                    return self.send_json({
                        'epg_listings': []
                    })  # some channels have no EPG (archive channels always do)
                return self.send_json(short_epg(sid, limit))
            return self.send_json({})
        return super().do_GET()


class Server(http.server.ThreadingHTTPServer):
    # Linux drops a new connection when the queue is full, and the client then
    # waits 1 s or more. The default of 5 is less than the 6 connections of
    # Chrome.
    request_queue_size = 64


if __name__ == '__main__':
    print(f'mock xtream on http://localhost:{PORT} with {N_CHANNELS} channels',
          flush=True)
    Server(('127.0.0.1', PORT), H).serve_forever()

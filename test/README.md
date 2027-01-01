# End-to-end tests

The tests operate the app in Chrome without a window, with a mock Xtream Codes
server. Thus, a TV is not necessary. You must have Node.js, Python 3, and
Google Chrome. The tests operate on Windows, Linux, and macOS.

Use these commands:

```powershell
cd test
npm install
python mock_server.py 3000      # terminal 1: mock provider (user/pass) + app at http://localhost:8765
node e2e.js                     # terminal 2: the checks, exit code 1 on a failure
node load_order.js              # no server necessary: the load order of IPTVUltra/js/
node unit/run.js                # no server or browser necessary: the unit tests
```

The argument of `mock_server.py` is the number of live channels.

On Linux and macOS, use `python3` and not `python`.

`e2e.js` finds Google Chrome in its usual directory. To use a different file,
set `CHROME_PATH` to its full path:

```bash
CHROME_PATH=/opt/chrome-beta/chrome node e2e.js
```

The browser must play H.264 and AAC. Some versions of Chromium cannot do
this, and then many checks fail.

As the `root` user, or when the variable `CI` is set, the suite starts Chrome
with `--no-sandbox`. Chrome does not start as `root` with its sandbox.

The suite does not start in the last 2 minutes of a half hour. It waits for
the next half hour, because the current program of the mock guide changes at
that time.

## Tests on GitHub

`.github/workflows/tests.yml` runs all the tests on GitHub for each push and
for each pull request. A pull request from a branch of this repository does
not run the tests again, because the push already did. The workflow has 2
jobs:

- **Unit tests**: `unit/run.js` and `load_order.js`.
- **End-to-end tests**: the mock server with 3000 channels, and `e2e.js` with
  the Google Chrome of the GitHub computer (Linux).

When a check fails, its name and its data show as an error on the page of the
run. Thus, it is not necessary to read the log. When a test stops before its
end, the error has the last 20 lines. The summary of the run has the number
of good checks, the time, and the full text.

To run the tests of a commit again, select **Re-run jobs** on the page of the
run.

## Time of the suite

A full run of the suite is approximately 140 s. The tests wait for the timers
of the app. Thus, the suite sets shorter times after each page load
(`fastTimers` in `e2e.js`) for these timers:

- The retry after a stream error (`ERROR_RETRY_MS`)
- The audio data test of a movie (`AUDIO_CHECK_DELAY_MS`)
- The start of the XMLTV download (`XMLTV_START_DELAY_MS`)
- The retry of a relay that is not prepared (`HLS_RELAY_WAIT_MS`)

Some tests also set a short interval of the stall watchdog (`watchdogMs`) or a
short banner time (`OSD_HIDE_MS`). These timers are `let` in the app code, not
`const`.

To find the slow tests, set `E2E_TIMES`. Then each line starts with the
seconds since the last check:

```powershell
$env:E2E_TIMES = '1'; node e2e.js
```

## Load order of the app scripts

`load_order.js` examines the scripts in the `index.html` list. The code that
operates at load time must use only functions from the same file or from a
previous file in the list. A function from a subsequent file is not available
at that time, and the app stops at start-up.

## Unit tests

`node unit/run.js` runs each file `unit/*.test.js`. These tests need only
Node.js. They load the app scripts with a stub of the page. Thus, they examine
the functions of the app, but not the layout or the video. To run the tests
with a different copy of the app, set `APP_DIR` to its directory.

## Mock server

`mock_server.py` sends the files of `../IPTVUltra` at `/`, and a mock
`player_api.php` from the same server. `/__stats` shows the number of
`get_short_epg` requests that the app sent. The tests use this number to
examine the EPG loader, which must get EPG data only for the rows on the
screen.

### Continuous MPEG-TS streams

Some channels also have 1 endless MPEG-TS stream, as an Xtream provider sends
it: `/live/user/pass/<ID>.ts`. The server makes it from the frames of
`fixtures/hls50`. The time stamps are continuous. The same channel as an HLS
live playlist is `/live/user/pass/<ID>.m3u8`.

| ID   | The `.ts` URL                                                       |
| ---- | ------------------------------------------------------------------- |
| 9001 | Sends the last 6 to 8 s immediately, then continues in real time    |
| 9002 | Answers HTTP 403                                                    |
| 9003 | Answers HTTP 200 with the text of a playlist (`#EXTM3U`)            |
| 9004 | Closes after 4 s. The next request gets the last seconds again       |
| 9005 | Sends no data in advance: real time from the start                  |

All other IDs answer HTTP 404. These channels are not in the channel list of
the mock provider.

Two URLs are for the `.ts` channels of an M3U playlist:

- `/raw/9001.ts`: the same endless stream as the channel 9001. Its ID in
  `/__stats` is `raw9001`.
- `/raw/file.ts`: a file of 6 s with a `Content-Length`.

The stream ID 9050 has a catch-up archive that is only MPEG-TS:
`/timeshift/user/pass/<minutes>/<YYYY-MM-DD:HH-MM>/9050.ts`. The `.m3u8` URL
answers HTTP 404. The first 60 s come immediately, then the media comes at 10
times real time. Two requests have the same time stamps for the same time of
day. For all other IDs, the `.ts` archive is the file `clip.mp4`.

`/__stats` shows these values:

- `ts_open`: the number of open `.ts` connections for each ID.
- `ts_max`: the maximum number of open `.ts` connections at the same time, for
  all IDs together. `/__reset` sets it to the number of connections that are
  open.
- `timeshift_urls`: the path of each catch-up request, in sequence.
- `ts_total`: the number of `.ts` requests for each ID.
- `ts_playlists`: the number of `.m3u8` requests for each ID.

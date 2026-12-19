# karaoke

Karaoke app. Backend is an [Effect](https://effect.website) v4 `HttpApi` running on Node;
frontend is one web app built with [Effect UI](https://github.com/Effect-TS/ui) with two faces:

- **TV** (`/tv`): full-screen view for a browser on the machine attached to the TV.
  Shows who's singing, who's up next, a QR code to join, and the lyrics.
- **Phone** (`/`, opened from the QR code): pick a name, search songs, get in line,
  and see your place in the queue.

The queue is live on both: the server pushes it over server-sent events.

## Getting started

Requires Node 24+ (runs TypeScript directly) and pnpm.

```sh
pnpm install
pnpm dev          # API on :3000 (PORT to override) + web app on :5173
pnpm check        # typecheck + Biome lint/format + Vitest, every package
pnpm build        # build the web app into apps/web/dist
pnpm start        # API + built web app, all on :3000
pnpm lint:fix     # apply formatting and safe lint fixes
```

### Development

`pnpm dev` starts the API server and the Vite dev server together. Open the
Vite URL it prints (http://localhost:5173 unless that port is taken):

- TV: http://localhost:5173/tv (and mic setup at http://localhost:5173/tv/mics)
- Phone: http://localhost:5173/, or scan the QR code on the TV page

Vite listens on the LAN, so phones on the same network can open it. It
proxies the API paths (every path in the `Api` contract, plus `/audio`,
`/docs` and `/openapi.json`) to the API server.

### On the TV

`pnpm build && pnpm start` serves the built web app and the API from one port.
Open `/tv` full screen on the TV machine, e.g.
`chromium --kiosk http://localhost:3000/tv`.

The QR code points phones at the TV page's own origin. When the TV loads the
page from `localhost`, phones can't reach that, so pass the machine's LAN
address: `/tv?join=http://192.168.1.20:3000` (the page warns until you do).

For a dedicated Linux box plugged into the TV with USB microphones, see
[scripts/tv/README.md](scripts/tv/README.md) for the kiosk installer.

The TV plays the song of whoever is at the head of the queue and takes the
entry out of the queue when the song ends. It plays the backing track from
`/karaoke/:videoId/instrumental.m4a` when the server has one, else the
original from `/audio/:videoId`, at the gain from `/audio/:videoId/loudness`.
The lyrics wipe follows the audio clock, word by word as the song's chart
times them once the server has one, else spread over each LRCLIB line. The
chart finds each word where it is sung in the separated vocals ([Lyrics
alignment](#lyrics-alignment)), so it doesn't inherit LRCLIB's timing, which
usually runs a few tenths of a second early or late. If they run ahead of or behind the
sound (TV speakers often add 40–150 ms), press `]` or `[` on the TV's keyboard
to move them 10 ms (`}` / `{` for 50 ms); the TV remembers the offset. If the
browser holds the sound back until someone interacts with the page, the TV
says so: press any key or click. The kiosk installer pre-approves autoplay.

### Scoring

While a song is sung, the TV scores each mic against the song's melody chart
(in the key it plays in): it shows the notes of the line being sung, each
singer's pitch over them and a running score out of 10,000. Pitch is followed
in an AudioWorklet per mic, from the mic's signal after its high-pass filter
and before the reverb, and placed on the song by the audio clock. Octaves
don't matter, within a semitone of a note counts (within two, a little),
and the timing of the singing is fitted (up to 0.7 s late), less the mic
round trip: the one the loopback latency test measured, else what the browser
reports plus the A/V offset. With two mics, both are scored against the same melody. Songs without
a chart, and TVs without a mic, play on unscored.

When the song ends the TV shows each mic's score and sends it to the server
once (`POST /scores`, only while that take's results are on stage). The server
keeps every take in SQLite; the TV's results show the singer's best before
and the song's high scores, and phones show the top scores, live.

### Mic monitoring and latency test

Open `/tv/mics` directly (http://localhost:3000/tv/mics with `pnpm start`, or
http://localhost:5173/tv/mics with `pnpm dev`) or click **Mic settings** on the
TV page.

- **Secure origins only:** browsers only expose `getUserMedia` (microphones) on
  `http://localhost`, `http://127.0.0.1`, `https://`, or a LAN origin passed to
  Chromium with `--unsafely-treat-insecure-origin-as-secure=<origin>` (which
  [scripts/tv/install.sh](scripts/tv/install.sh) sets automatically for plain
  HTTP LAN servers).
- **Avoid feedback:** live monitoring always starts **OFF**. Put on headphones
  (or keep cardioid mics behind the speakers) before turning **Live
  monitoring** on. Click **Detect microphones** first to grant permission and
  watch the live level meters while speakers stay muted.
- **Two mics:** switch to **2-ch interface** for a single 2-channel USB audio
  interface (`channelCount: 2` split with `ChannelSplitterNode` — shared clock,
  zero inter-mic drift). **Separate mics** supports two independent USB
  microphones; PipeWire's adaptive resampler absorbs minor crystal skew, though
  two separate USB clocks can still drift over long sessions.
- **Loopback latency test:** click **Run latency test** with Mic 1 near the
  speakers (or a line-out → line-in cable with gain low). The page emits five
  short MLS pulses and cross-correlates the recording to report true round-trip
  latency alongside `AudioContext.baseLatency` and `outputLatency`. Target
  **≤ 20 ms**; if it stays above 20 ms, avoid TV HDMI speakers (use analog
  line-out or a USB DAC), check PipeWire tuning in
  [scripts/tv/README.md](scripts/tv/README.md), or use the PipeWire
  `filter-chain` fallback described in issue #9.

- API docs (Scalar): http://localhost:3000/docs
- OpenAPI spec: http://localhost:3000/openapi.json
- Set `KARAOKE_CATALOG=memory` to run against the built-in seed catalog with no network access (defaults to `youtube`, backed by YouTube Music via `youtubei.js`).

## Layout

pnpm workspace:

```
packages/api/     @karaoke/api: the HttpApi contract, schemas and errors,
                  shared by the server and every client
apps/server/      @karaoke/server: Effect services (Catalog, Queue, Session), HTTP handlers,
                  Node entrypoint (src/main.ts) and tests (test/).
                  Serves apps/web/dist too once it's built.
  src/analysis/   EBU R128 loudness measurement via ffmpeg (`ebur128`) and gain calculation
  src/catalog/    YouTube Music catalog search, suggestions, videoId lookup,
                  and karaoke version filtering
  src/audio/      YouTube audio: yt-dlp resolution, the download cache,
                  queue prefetching, GET /audio/:videoId and GET /audio/:videoId/loudness
  src/lyrics/     Synced lyrics: LRC parser, LRCLIB lookup and SQLite cache
  src/session/    Karaoke session: the pure state machine (model.ts) and the
                  service that runs it against the queue (Session.ts)
  src/scores/     The score book: every take's score in SQLite, high scores,
                  and the /scores routes
  src/party/      The party code gate (KARAOKE_PARTY_CODE): session cookies,
                  /join, GET /party and the guests' limits
  src/karaoke/    Vocal separation: HT-Demucs (ONNX) on the GPU or CPU in a child
                  process (runner.ts), STFT, chunk blending, the track cache,
                  per-song prep status and GET /karaoke/:videoId/*.m4a;
                  the melody chart (swiftF0.ts: the vocals' pitch; chart.ts:
                  notes from it, fitted to the words; charts.ts: kept as
                  chart.json);
                  lyrics alignment (letters.ts: what wav2vec 2.0 hears in the
                  vocals; align.ts: CTC forced alignment of LRCLIB's lines)
  src/show/       Each song's show: stems and beats in a child process
                  (runner.ts, beats.ts), their energy and hits (features.ts),
                  sections and moments (sections.ts), GET /karaoke/:videoId/show
apps/web/         @karaoke/web: Effect UI + Vite + Tailwind web app.
                  src/phone/ phone remote, src/tv/ TV view and /tv/mics setup
                  (each its own lazy chunk), src/tv/visuals/ the TV's WebGL 2
                  light show (press V on the TV to turn it off), cued by
                  src/tv/show/ (the song's show read against its clock),
                  src/audio/ MicInput Web Audio DSP chain, AudioWorklets, and
                  loopback latency estimator,
                  src/tv/audio/ the TV's AudioEngine (Web Audio playback, the
                  song clock that drives the lyrics, playback Commands),
                  src/tv/scoring/ live scoring: the pitch worklets' readings
                  scored against the chart, the note lanes and results,
                  src/queries/ data (LiveQueue follows the SSE stream),
                  src/services/KaraokeApi.ts typed client over the Api contract.
                  Tests (*.test.ts) run headless in Node with Effect UI's
                  Story/HtmlScene/HtmlPlay; App.play.test.ts drives the whole
                  app against the real server handlers in process.
scripts/systemd/  user units for this server's helpers (PO token server)
scripts/tv/       TV kiosk installer, uninstaller, templates and setup guide
```

Effect UI is a preview and isn't on npm: `@effect/ui`, `@effect/ui-kit` and
`@effect/ui-devtools` come from `pkg.pr.new` snapshots, all pinned to the same
commit. Bump them together.

## Endpoints

| Method | Path                                 | Description                                                                        |
| ------ | ------------------------------------ | ---------------------------------------------------------------------------------- |
| GET    | `/health`                            | Health check                                                                       |
| GET    | `/songs`                             | Search catalog songs (`?search=`)                                                  |
| GET    | `/songs/suggestions`                 | Type-ahead search suggestions (`?q=`)                                              |
| GET    | `/songs/:id`                         | Get a song by YouTube video ID                                                     |
| GET    | `/queue`                             | Current singer queue                                                               |
| GET    | `/queue/events`                      | Queue and session as server-sent events (on connect and on every change)           |
| POST   | `/queue`                             | Queue a singer + song                                                              |
| POST   | `/queue/next`                        | Pop the next singer                                                                |
| DELETE | `/queue/:id`                         | Remove a queue entry                                                               |
| POST   | `/queue/:id/move`                    | Reorder: move an entry before another (`{ before }`, null = last)                  |
| PUT    | `/queue/:id/key`                     | Sing a queued song in another key (`{ keyShift }`, -6 to 6 semitones)              |
| GET    | `/session`                           | Who's on stage: idle, count-in, singing or results                                 |
| POST   | `/session/pause`                     | Host: pause the song (`/session/resume` to go on)                                  |
| POST   | `/session/skip`                      | Host: end this turn and call the next singer                                       |
| POST   | `/session/restart`                   | Host: count the singer in again from the top                                       |
| POST   | `/session/player`                    | TV: report the song started, its position, ended or failed                         |
| POST   | `/scores`                            | TV: keep a take's score, once, while its results are on stage                      |
| GET    | `/scores`                            | High scores and recent takes (`?videoId=` for one song)                            |
| GET    | `/scores/events`                     | High scores as server-sent events (on connect and on every new score)              |
| GET    | `/lyrics`                            | Synced lyrics (`?title=&artist=&durationSeconds=`)                                 |
| GET    | `/lyrics/:videoId`                   | Synced lyrics for a catalog song by YouTube video ID                               |
| GET    | `/audio/:videoId`                    | A song's audio (AAC in MP4), with byte ranges                                      |
| GET    | `/audio/:videoId/loudness`           | A song's EBU R128 loudness and playback gain (`Loudness`)                          |
| GET    | `/karaoke/:videoId/instrumental.m4a` | A queued song without its vocals, with byte ranges (404 until ready)               |
| GET    | `/karaoke/:videoId/vocals.m4a`       | The song's vocals alone, with byte ranges (404 until ready)                        |
| GET    | `/karaoke/:videoId/chart`            | The song's melody notes and word timing (`?keyShift=` −6..6 semitones)             |
| GET    | `/karaoke/:videoId/show`             | What the TV's visuals are cued from: beats, stems, sections (404 until worked out) |
| GET    | `/karaoke/:videoId/video`            | The song's music video and where it lines up with the song (404 until found)       |
| GET    | `/karaoke/:videoId/keys/:n/*.m4a`    | The instrumental (or original) moved `n` semitones (404 until rendered)            |
| GET    | `/video/:musicVideoId`               | A music video's picture alone (H.264 in MP4), with byte ranges (404 until saved)   |
| GET    | `/party`                             | The party code and join URL for the TV's QR code (`code` null when off)            |
| GET    | `/join`                              | Party code form; `?code=` checks it and sets the session cookie                    |
| POST   | `/join`                              | Check the form's party code (`code`, `next`) and set the session cookie            |

`/audio/:videoId` and `/video/:musicVideoId` are plain router routes, not part of the `HttpApi` contract
(so it isn't in `/openapi.json`): it streams raw bytes and answers 206/416 for
Range requests, which HttpApi's schema-typed responses don't model. Clients
use them as `<audio>` and `<video>` source URLs.

The session runs on the server (`apps/server/src/session/`): the queue's first
entry is counted in (8 seconds), the TV starts the song when the count-in
ends and reports its position, and when the song ends the TV shows results
for 10 seconds before the next singer is called. The entry on stage stays in
the queue until its turn is over. Phones show "you're up next" and the host
controls; any phone can pause, skip, restart and reorder.

The song catalog searches YouTube Music and filters out karaoke/backing-track/cover uploads so the server derives its own backing tracks from original recordings. The queue, its singers, and recently sung songs are kept in SQLite (`<data>/karaoke.sqlite`), so a restart keeps the night going.

## Server setup

The server downloads each queued song's audio from YouTube Music with
[yt-dlp](https://github.com/yt-dlp/yt-dlp), caches it on disk and serves it to
the TV at `/audio/:videoId`. Downloaded songs, their backing tracks, charts
and lyrics are kept for good, so a song is only ever downloaded and prepared
once; set `AUDIO_CACHE_MAX_BYTES` and `KARAOKE_CACHE_MAX_BYTES` to cap the
disk they use ([Environment](#environment)). It is for **private home use**: keep it on your
home network, and don't expose it to the internet without a party code
([Hosting a party](#hosting-a-party)).

Without yt-dlp the server still starts; audio requests then answer 502 with
the reason.

### Run it as a service

`scripts/deploy.sh` installs the server as a systemd user service that starts
at boot, and updates it to the latest `main` when you run it again. It builds
each release beside the live one, won't restart during someone's turn (unless
you pass `--force`), and goes back to the release before if the new one
doesn't answer. Each run also updates the server's own copy of yt-dlp (when
[uv](https://docs.astral.sh/uv/) is there): when songs or videos start failing
with "403 Forbidden", run it again. Settings go in `~/.config/karaoke/server.env`, data (songs,
scores and `models/`) in `~/.local/share/karaoke/data`.

```sh
printf 'PORT=3000\nKARAOKE_CUDA_DIR=/path/to/cuda-libs\n' > ~/.config/karaoke/server.env
scripts/deploy.sh
loginctl enable-linger "$USER"             # keep it running while logged out
journalctl --user -u karaoke.service -f    # its log
```

Browsers only give a page the microphones over HTTPS or on `localhost`. A TV
that isn't the server box needs an HTTPS address, such as
`tailscale serve --bg --https=8443 http://127.0.0.1:3000`, or the kiosk
installer in [scripts/tv](scripts/tv/README.md). Pass the home network
address for the QR code, so guests' phones can join:
`https://<host>.ts.net:8443/tv?join=http://<address>:3000`.

### yt-dlp with the PO token plugin

YouTube wants a proof-of-origin (PO) token. yt-dlp gets one from the
[bgutil](https://github.com/Brainicism/bgutil-ytdlp-pot-provider) plugin,
which asks a small token server on `127.0.0.1:4416`.

```sh
# yt-dlp plus the plugin, user-level (uv: https://docs.astral.sh/uv/).
# Set UV_TOOL_DIR to put the tool's environment on another disk.
uv tool install 'yt-dlp[default]' --with bgutil-ytdlp-pot-provider

# The token server, built from the release that matches the plugin version
# (`uv tool list --show-with`). It needs Node >= 22.
git clone --depth 1 --branch <version> \
  https://github.com/Brainicism/bgutil-ytdlp-pot-provider.git <dir>
(cd <dir>/server && npm ci && npx tsc)

# Run it as a user service (no root).
mkdir -p ~/.config/karaoke ~/.config/systemd/user
printf 'BGUTIL_SERVER_DIR=%s\nNODE=%s\n' "<dir>/server" "$(command -v node)" > ~/.config/karaoke/pot.env
cp scripts/systemd/karaoke-pot.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now karaoke-pot.service
loginctl enable-linger "$USER"   # optional: keep it running while logged out

# Check: should print a googlevideo.com URL.
yt-dlp --js-runtimes node --format '140/bestaudio[ext=m4a]' --dump-json \
  'https://music.youtube.com/watch?v=dQw4w9WgXcQ' | node -pe 'JSON.parse(require("fs").readFileSync(0)).url'
```

The unit (`scripts/systemd/karaoke-pot.service`) binds to loopback only; the
token server is unauthenticated, so keep it that way.

### Environment

| Variable                   | Default                                                      | Meaning                                                                                                                                            |
| -------------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                     | `3000`                                                       | HTTP port                                                                                                                                          |
| `HOST`                     | every address                                                | Address to listen on; `0.0.0.0` for IPv4 only                                                                                                      |
| `KARAOKE_CATALOG`          | `youtube`                                                    | Catalog backend: `youtube` (YouTube Music) or `memory` (offline seed)                                                                              |
| `YTDLP_PATH`               | `yt-dlp`                                                     | yt-dlp executable                                                                                                                                  |
| `YTDLP_JS_RUNTIME`         | `node`                                                       | JS runtime yt-dlp uses for YouTube's challenges (`--js-runtimes`)                                                                                  |
| `FFMPEG_PATH`              | `ffmpeg`                                                     | ffmpeg executable, for EBU R128 loudness measurement and for decoding and encoding karaoke tracks                                                  |
| `KARAOKE_DATA_DIR`         | `./data`                                                     | Server data; audio in `<data>/audio`, queue in `<data>/karaoke.sqlite`, lyrics cache in `<data>/lyrics.sqlite`, karaoke tracks in `<data>/karaoke` |
| `AUDIO_CACHE_MAX_BYTES`    | unlimited                                                    | Audio cache size cap; unset, every downloaded song is kept for good. Set, least recently used songs go first, queued songs never                   |
| `KARAOKE_MODEL_PATH`       | `<data>/models/htdemucs-ft-vocals.onnx`                      | The vocal separation model ([Vocal separation](#vocal-separation))                                                                                 |
| `KARAOKE_ALIGN_MODEL_PATH` | `<data>/models/wav2vec2-large-960h-letters.onnx` (else base) | The lyrics alignment model ([Lyrics alignment](#lyrics-alignment))                                                                                 |
| `KARAOKE_PITCH_MODEL_PATH` | `<data>/models/swift-f0.onnx`                                | The pitch model, downloaded there by itself ([Melody chart](#melody-chart))                                                                        |
| `KARAOKE_STEMS_MODEL_PATH` | `<data>/models/htdemucs-stems.onnx`                          | HT-Demucs with all four stems, for the TV's shows ([Song shows](#song-shows))                                                                      |
| `KARAOKE_BEATS_MODEL_PATH` | `<data>/models/beat-this-final0.onnx`                        | The beat tracker, for the TV's shows ([Song shows](#song-shows))                                                                                   |
| `KARAOKE_DEVICE`           | `auto`                                                       | Where separation runs: `auto` (the GPU with the most memory, if 4 GB or more), `cpu`, `cuda` or `cuda:<n>` (as `nvidia-smi` numbers them)          |
| `KARAOKE_CUDA_DIR`         | unset                                                        | CUDA libraries from `scripts/install-karaoke-cuda.sh`; unset, the system's are used                                                                |
| `KARAOKE_CACHE_MAX_BYTES`  | unlimited                                                    | Karaoke track cache size cap; unset, every made track is kept for good. Set, least recently used go first, queued songs never                      |
| `KARAOKE_MIN_FREE_BYTES`   | 3 GiB                                                        | Memory the box must have free (available plus half the free swap) before a separation starts                                                       |
| `KARAOKE_THREADS`          | `4`                                                          | CPU threads for the model when it runs on the CPU                                                                                                  |
| `KARAOKE_KEYS_MAX_BYTES`   | 512 MiB                                                      | Key change cache size (`<data>/karaoke/keys`); least recently used go first, keys the queue wants never                                            |
| `LRCLIB_URL`               | `https://lrclib.net`                                         | LRCLIB base URL for synced lyrics lookup                                                                                                           |
| `HAND_CHARTS_URL`          | allkaraoke's `public/songs/` on GitHub                       | Where hand-made UltraStar charts and their `index.json` are fetched from ([Melody chart](#melody-chart)); empty turns them off                     |
| `KARAOKE_PARTY_CODE`       | unset                                                        | Party code guests must enter ([Hosting a party](#hosting-a-party)); unset, everyone who reaches the server gets in                                 |
| `KARAOKE_MUSIC_VIDEOS`     | `true`                                                       | Find, line up and download each queued song's music video ([Music videos](#music-videos)); `false` turns it off                                    |
| `MUSIC_VIDEO_HEIGHT`       | `720`                                                        | The tallest music video picture downloaded, in lines (`1080` for sharper, heavier videos)                                                          |
| `MUSIC_VIDEO_CACHE_GB`     | `10`                                                         | Music videos kept on disk (`<data>/videos`); past it the least recently played go first, the queue's never                                         |

Every song in the queue is downloaded ahead of its turn (two at a time,
front of the queue first). Prefetching runs yt-dlp at most 400 times a day
and pauses for 15 minutes after three failures in a row.

### Vocal separation

Once a queued song is downloaded, the server takes its vocals out with
HT-Demucs (the fine-tuned vocals model, as ONNX), one song at a time, front
of the queue first, and keeps an instrumental backing track and the vocals
in `<data>/karaoke/<videoId>/`. Each queue entry on `GET /queue` and
`GET /queue/events` carries its song's `prep` status: `Downloading`,
`Queued`, `Separating` (with `progress` from 0 to 1), `Ready`, `Failed` or
`Unavailable` (no model; the song plays with its vocals). The phone and the
TV show it as "Preparing… 40%". A singer's turn waits until their song is
`Ready`, or will never be (`Failed`, `Unavailable`: it plays with its
original vocals); the TV falls back to the original audio if the backing
track can't be fetched.

Separation runs in a child process at the lowest CPU priority, on an NVIDIA
GPU through ONNX Runtime's CUDA execution provider when there is one, else
on the CPU. A GPU that can't run it (missing libraries, too little memory)
falls back to the CPU by itself. A four-minute song takes about 45 s on a
GPU (P104-100, 8 GB; the model needs about 3.2 GB of GPU memory) and about
2 min 40 s on 4 CPU threads (Xeon E5-2660 v3), peaking at 1.5 GB and 3 GB
of main memory.

1. **Export the model** (once; PyTorch is only needed for this):

   ```sh
   KARAOKE_EXPORT_WORK_DIR=/path/to/scratch KARAOKE_MODEL_DIR=<data>/models \
     scripts/export-karaoke-model.sh
   ```

   See [scripts/karaoke/README.md](scripts/karaoke/README.md). Without the
   model the server still runs; every song reads `Unavailable`.

2. **GPU (optional)**: needs an NVIDIA driver for CUDA 12 (525 or newer).
   `pnpm install` downloads onnxruntime-node's CUDA execution provider on
   Linux x64 (set `ONNXRUNTIME_NODE_INSTALL=skip` to leave it out, as CI
   does). pnpm can restore onnxruntime-node from its cache without the
   provider, so the install checks for it afterwards and downloads it when
   it's missing; `node apps/server/scripts/onnxruntime-cuda.ts` does the same
   by hand. Install the CUDA 12 runtime and cuDNN 9 libraries it loads,
   user-level, as NVIDIA's pip wheels:

   ```sh
   scripts/install-karaoke-cuda.sh /path/to/cuda-libs   # about 2.5 GB, needs uv
   KARAOKE_CUDA_DIR=/path/to/cuda-libs pnpm start
   ```

   `pnpm start` runs the server in `apps/server`, so relative paths in
   `KARAOKE_DATA_DIR`, `KARAOKE_MODEL_PATH` and `KARAOKE_CUDA_DIR` start
   there; absolute paths are simplest.

   The server logs the device it picked (`Vocal separation runs on cuda:1
   (…)`) and the device that made each track (`Separated the vocals in 60 s
   on cuda:1`). It warns at startup when the CUDA provider is missing, and
   on the first song when the GPU can't load the model (`Vocal separation
   fell back to the CPU`, usually missing CUDA or cuDNN libraries); either
   way songs are separated on the CPU. Set `KARAOKE_DEVICE=cpu` to keep the
   GPU free.

### Melody chart

A song with a hand-made chart is played from it. [allkaraoke](https://github.com/Asvarox/allkaraoke)
keeps about 8,000 UltraStar charts that people made by hand, each timed to a
YouTube video. When a song is charted, the server looks it up in their index:
first the song's very video, then the same title by the same artist. It
fetches the chart and lines it up with our copy of the song from the vocals'
pitch (`ultrastar.ts`: its offset, a slow drift, its key and octave, and any
section one copy has and the other lacks). It plays the chart only when the
vocals sing its notes at least 40% of the time and most of the song agrees
with it; on the bench, charts score 47–90% on their own songs and at most 33%
on others. Its notes and words are then the person's, and the TV credits them
("Chart by …"). The charts carry their songs' lyrics and no licence, so they
are fetched, never kept in the repository. `HAND_CHARTS_URL` points at another
copy, or turns them off.

Every other song is charted from the separated vocals. The separation runner
tracks their pitch with [SwiftF0](https://github.com/lars76/swift-f0) (MIT,
135 kB, about 3 s a song on the CPU) and keeps it as `pitch.json`. The
server downloads the model into `<data>/models/swift-f0.onnx` the first time
it needs it, from the commit it was tested at, and checks its SHA-256.
Without it (offline, say) the pitch is tracked with YIN, as before. A small
note model of ours (`apps/server/models/notes-1.onnx`, 524 kB, trained on 72
hand-made charts by `scripts/notes/`) then reads the notes off the pitch and
the letters the alignment model heard, in a process of its own (about 1.5 s
a song); when it can't, rules cut the notes from the pitch and fit them to
the sung syllables. Songs separated before SwiftF0 have their kept vocals
tracked again (a few seconds) the next time they are charted.

Against hand-made UltraStar charts of sixteen songs, the note model finds
75–77% of their notes at the right time and pitch (onset+pitch F1; the rules
71%, YIN about 55%). Two hand-made charts of the same song agree on about
86%. The `sync-review` skill (`.agents/skills/sync-review/`) has the
yardstick.

### Lyrics alignment

LRCLIB's timed lyrics are close, not exact: on the songs measured, a song's
copy ran 0.3 to 0.9 s early or late, and single lines up to a second more.
So once the vocals are out, the separation runner also runs them through
wav2vec 2.0 "large" (fine-tuned for English speech recognition; Meta's
fairseq weights, MIT), which says how likely each letter is every 20 ms. It
keeps that beside the track as `letters.json`, with the model that heard it. When the song is charted, the
server lines each LRCLIB line up with it (CTC forced alignment, in
`align.ts`): it looks for the line from 1.5 s before its time to 1 s after the
next line's, works out how far the whole song runs from LRCLIB, and looks
again around the corrected times. A line the model isn't sure of keeps the
old timing, moved by that offset. On five songs, checked against Meta's MMS
aligner, words went from a median of 0.49 s off (10% within 0.1 s) to 0.02 s
(87% within 0.1 s). "large" hears words through held notes better than
"base", which came first: against hand-made charts, 88–94% of the words
start within 150 ms of theirs (base: 79–93%). It adds about 40 s a song on
the CPU and less on a GPU.

```sh
KARAOKE_EXPORT_WORK_DIR=/path/to/scratch KARAOKE_MODEL_DIR=<data>/models \
  scripts/export-align-model.sh   # 1.3 GB, once
```

A box with only "base" (`wav2vec2-base-960h-letters.onnx`, from before) keeps
aligning with it until "large" is exported. Then each queued song "base"
heard (or that has no letters) is heard again from its kept vocals in the
background, in queue order after the separations, and charted again; it stays
singable throughout.

Without it the server still runs, logs that the lyrics are timed from LRCLIB
alone, and charts as before. Tracks made before it (track version 1) are
separated again the next time their song is queued, so they get letters too.
English letters only: words without any (`12:30`, other scripts) take their
time from the words around them, and a line with none keeps the old timing.

### Song shows

Behind the lyrics the TV plays a light show made for each song. Once a
song's backing track is made, the server works out its show (one song at a
time, after the queue's separations, at the lowest CPU priority, on the GPU
when there is one; about a minute a song on a GTX 1060-class card) and
keeps it as `<data>/karaoke/<videoId>/show.json`:

- **Stems**: HT-Demucs splits the song into drums, bass, other and vocals.
  Their energy is kept 50 times a second, with the drums' low, middle and
  high bands (kick, snare, hats), their hits, the mix's brightness, and the
  harmony (chroma, 10 times a second).
- **Beats**: Beat This! (CPJKU's beat tracker, MIT) finds every beat and
  downbeat.
- **Sections and moments**: the bars are grouped into intro, verse, build,
  chorus, bridge, break, instrumental and outro, from how the song changes
  and from its lyrics. The chorus is the repeated lines that sing the song's
  title, else the loudest repeated lines. Drops are kept where a chorus
  lands, the finale at the last chorus, and stops where the band cuts out.

`GET /karaoke/:videoId/show` answers it with the sections worked out
afresh from the chart's lyrics (404 `ShowNotReady` until then). The TV
reads it against its audio clock, so seeking and pausing just work. The
scenes follow the song: calm ones through the intro and verses, stars
rushing in through each build, a hero scene (a neon tunnel, lasers, or a
grid under a striped sun) for the choruses and another for the last, the
cover as a kaleidoscope while the band plays alone. A chorus that drops
cuts in on its downbeat with a flash, a shockwave and sparks. Kicks punch
the picture, snares light it, the bass moves it, and the lyrics panel glows
with the singer. Flashes come at most three a second and never full white,
the lyrics panel's patch is kept darker and flash-free, and a TV set to
reduce motion gets no flashes, shockwaves or sparks. It is drawn in WebGL 2
with trails, bloom and tone mapping, at up to 1920 × 1080 and 60 frames a
second, smaller when the GPU can't keep up. Until a song's show is there
(or without the models), the visuals follow the backing track's live
spectrum.

```sh
KARAOKE_EXPORT_WORK_DIR=/path/to/scratch KARAOKE_MODEL_DIR=<data>/models \
  scripts/export-show-models.sh   # 174 MB + 85 MB, once
```

Without the models the server logs so once and the TV's visuals follow the
music live.

### Music videos

The TV can play each song's official music video, muted, behind the
lyrics, while the backing track plays. For each queued song (front of the
queue first, one at a time) the server:

- **Finds the video**: YouTube Music's videos for the song's artist and
  title, keeping one by the song's artist, with the song's title, about as
  long as the song, and not a lyric video, visualizer, live take, cover,
  remix or audio upload ("(Official Audio)"). Titles that say they're the
  video are tried first, plain titles exactly as long as the song last. A
  music video the catalog swapped for its audio track is tried too.
- **Lines it up**: downloads the video's sound and hears both it and the
  song as a dozen bands' onsets and levels, 100 times a second. Windows of
  the song are slid along the video (FFT cross-correlation) and an offset
  chosen across the song together, so a repeated chorus can't pull it to
  the wrong place, and the video never plays backwards. A video with its own
  intro, a skit in the middle or a cut verse lines up in segments
  (`MusicVideo.segments`: song seconds to video seconds); one that lines up
  with less than half the song isn't used. It runs in its own process at
  the lowest priority, a few seconds to half a minute a song.
- **Downloads its picture** with yt-dlp: the video alone, H.264 in MP4, at
  most `MUSIC_VIDEO_HEIGHT` lines tall, and **checks it moves**: two frames
  half a second apart at 12 places across it. An upload that is the song
  over its cover (or a slideshow of stills) moves at fewer than 40% of them
  and is passed over for the next video; up to three are tried.

What it found is kept as `<data>/videos/matches/<videoId>.json`, so each
song is looked at once; a song without a video is looked at again after a
week. `GET /karaoke/:videoId/video` answers it (404 `MusicVideoNotReady`
while it's working, `NoMusicVideo` with the reason when there is none), and
`GET /video/:musicVideoId` the picture.

### Key change

A singer can move their song up to six semitones up or down, tempo
unchanged (`keyShift` on a queue entry, set when queueing or with
`PUT /queue/:id/key` until it's on stage). The server renders the backing
track in that key with ffmpeg's `rubberband` filter, the instrumental once it
is separated or the original song when it won't be, and keeps it in
`<data>/karaoke/keys/<videoId>/<n>.<instrumental|original>.m4a`. Renders
follow the queue, one at a time, taking turns with vocal separation; the
entry's prep status reads `ChangingKey` meanwhile (about 15 seconds for a
four-minute song), and its turn waits for it. The TV scores the singing
against the chart moved by the key the song really plays in.

It needs an ffmpeg built with librubberband (Debian's and Ubuntu's are;
`ffmpeg -filters | grep rubberband`). Without it the server logs a warning,
asking for another key answers 409 `KeyChangeUnavailable`, and songs play in
their own key.

## Hosting a party

To let guests who aren't on your tailnet join from their phones, put the
app on the internet with [Tailscale Funnel](https://tailscale.com/kb/1223/funnel)
behind a **party code**. Without one, anyone who finds the URL could run
the queue and the stage and make the server download songs, and `ts.net`
names show up in certificate-transparency logs, which bots read.

1. Pick a code that's hard to guess (at least 4 characters; 6 or more is
   better) and start the server with it:

   ```sh
   KARAOKE_PARTY_CODE=pizza-42 pnpm start
   ```

   Guests may type it in any case, with or without spaces and dashes.

2. Allow Funnel for the server's device in the tailnet policy file, with a
   `nodeAttrs` entry that has the `funnel` attribute:

   ```json
   "nodeAttrs": [{ "target": ["autogroup:member"], "attr": ["funnel"] }]
   ```

3. Open it to the internet: `sudo tailscale funnel --bg 3000`. The app is
   now at `https://<host>.ts.net`.

4. Put the TV on `/tv`. A kiosk on the server box itself needs no code; point
   its QR code at the public address:
   `http://localhost:3000/tv?join=https://<host>.ts.net/`. A TV anywhere
   else opens `https://<host>.ts.net/join?code=pizza-42` first, then `/tv`
   (or `/join?code=pizza-42&next=/tv` in one go).

5. Guests scan the TV's QR code, which carries the code, and are in. The code
   also shows under the QR code for anyone who types the address.

6. After the party, close it again with `sudo tailscale funnel --https=443 off`,
   and use a new code next time.

Who gets in while a code is set:

| Who                                                        | How                                                               |
| ---------------------------------------------------------- | ----------------------------------------------------------------- |
| This box itself (local development, a kiosk TV on the box) | A loopback connection with no proxy headers                       |
| Tailnet users, through `tailscale serve`                   | The `Tailscale-User-Login` header Serve adds (not tagged devices) |
| Guests                                                     | The session cookie `/join` sets after the right code (12 hours)   |
| Anyone else (Funnel, the LAN)                              | 401: the "Enter party code" page for pages, JSON for the API      |

`/health` and `/join` stay open. Phones whose session runs out go back to the
code page by themselves.

How it decides, and why it's safe to:

- Serve and Funnel both proxy to `http://127.0.0.1:3000` and always add
  `X-Forwarded-Host`, plus `X-Forwarded-For` (the client's address) and
  `X-Forwarded-Proto`, to what they pass on. So a loopback connection only
  counts as "this box" when it has none of `Forwarded`, `X-Forwarded-*`,
  `X-Real-IP`, `Via` or `Tailscale-*`; a request from Funnel always has some.
- Tailscale [documents](https://tailscale.com/kb/1312/serve#identity-headers)
  that Serve sets `Tailscale-User-Login` only for tailnet traffic, never for
  Funnel traffic, and removes copies a client sends. The server trusts it only
  on a proxied loopback connection, since a client on the LAN could send it to
  the port directly, and never with `Tailscale-Funnel-Request`.
- Failed joins are counted per client address, which is the last
  `X-Forwarded-For` entry only on a proxied loopback connection (a direct
  client can't choose its own), and the code is compared in constant time.
- The session cookie is `HttpOnly`, `SameSite=Lax`, `Secure` over HTTPS, and
  signed with a key made from a random per-process secret and the code, so it
  can't be forged, and changing the code or restarting the server ends every
  session.
- Don't put another proxy on the box in front of the server unless it adds
  `X-Forwarded-For`, or its requests would count as the box's own. The Vite
  dev server's proxy does add it, so with a code set, `pnpm dev` asks for it
  too.

Limits: 10 wrong codes a minute per address (and 100 a minute in all); each
guest may have 3 songs waiting, 40 searches and 10 songs added a minute.

Risks to know about:

- Anyone with the code has what a phone has: they can pause, skip, restart,
  reorder and remove any song. Share it only at the party.
- A guest who joins again gets a new session, and with it new limits.
- Turning Funnel off closes the door, but sessions last 12 hours: change the
  code (and restart) if it got out.

## Contributing

`main` is protected: every change goes through a pull request, and the
`CI passed` check must succeed before it merges. No review is required, so turn
on auto-merge and it lands by itself once CI is green:

```sh
git switch -c my-change
# ...commit...
git push -u origin HEAD
gh pr create --fill
gh pr merge --auto --squash
```

CI (`.github/workflows/ci.yml`) runs Biome, `tsc`, Vitest, the web build, and a smoke test
that boots the real server (`.github/scripts/smoke.sh`). Its final `CI passed`
job is the only check the ruleset requires, so jobs can be added or renamed
without touching repo settings.

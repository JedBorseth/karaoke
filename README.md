# karaoke

Karaoke app. Backend is an [Effect](https://effect.website) v4 `HttpApi` running on Node.

## Getting started

Requires Node 24+ (runs TypeScript directly) and pnpm.

```sh
pnpm install
pnpm dev          # http://localhost:3000 (PORT env var to override)
pnpm check        # typecheck + Biome lint/format + Vitest
pnpm lint:fix     # apply formatting and safe lint fixes
```

- API docs (Scalar): http://localhost:3000/docs
- OpenAPI spec: http://localhost:3000/openapi.json

## Layout

pnpm workspace:

```
packages/api/   @karaoke/api: the HttpApi contract, schemas and errors,
                shared by the server and every client
apps/server/    @karaoke/server: Effect services (Songs, Queue), HTTP handlers,
                Node entrypoint (src/main.ts) and HttpApi tests (test/)
  src/audio/    YouTube audio: yt-dlp resolution, the download cache,
                queue prefetching and GET /audio/:videoId
scripts/systemd/  user units for this server's helpers (PO token server)
```

## Endpoints

| Method | Path              | Description                                   |
| ------ | ----------------- | --------------------------------------------- |
| GET    | `/health`         | Health check                                  |
| GET    | `/songs`          | List songs (`?search=`)                       |
| GET    | `/songs/:id`      | Get a song                                    |
| POST   | `/songs`          | Add a song                                    |
| GET    | `/queue`          | Current singer queue                          |
| POST   | `/queue`          | Queue a singer + song                         |
| POST   | `/queue/next`     | Pop the next singer                           |
| DELETE | `/queue/:id`      | Remove a queue entry                          |
| GET    | `/audio/:videoId` | A song's audio (AAC in MP4), with byte ranges |

`/audio/:videoId` is a plain router route, not part of the `HttpApi` contract
(so it isn't in `/openapi.json`): it streams raw bytes and answers 206/416 for
Range requests, which HttpApi's schema-typed responses don't model. Clients
use it as an `<audio>` source URL.

Storage is in-memory for now (seeded with a few songs). The `Songs` / `Queue`
services are the seam for swapping in a real database.

## Server setup

The server downloads each queued song's audio from YouTube Music with
[yt-dlp](https://github.com/yt-dlp/yt-dlp), caches it on disk and serves it to
the TV at `/audio/:videoId`. It is for **private home use**: keep it on your
home network and don't expose it to the internet.

Without yt-dlp the server still starts; audio requests then answer 502 with
the reason.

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

| Variable                | Default  | Meaning                                                                  |
| ----------------------- | -------- | ------------------------------------------------------------------------ |
| `PORT`                  | `3000`   | HTTP port                                                                |
| `YTDLP_PATH`            | `yt-dlp` | yt-dlp executable                                                        |
| `YTDLP_JS_RUNTIME`      | `node`   | JS runtime yt-dlp uses for YouTube's challenges (`--js-runtimes`)        |
| `KARAOKE_DATA_DIR`      | `./data` | Server data; audio is cached in `<data>/audio` (git-ignored)             |
| `AUDIO_CACHE_MAX_BYTES` | 1 GiB    | Audio cache size; least recently used songs go first, queued songs never |

Every song in the queue is downloaded ahead of its turn (two at a time,
front of the queue first). Prefetching runs yt-dlp at most 400 times a day
and pauses for 15 minutes after three failures in a row.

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

CI (`.github/workflows/ci.yml`) runs Biome, `tsc`, Vitest, and a smoke test
that boots the real server (`.github/scripts/smoke.sh`). Its final `CI passed`
job is the only check the ruleset requires, so jobs can be added or renamed
without touching repo settings.

#!/usr/bin/env bash
# Starts the real server and checks that it answers. Usage: smoke.sh [port]
set -euo pipefail

port="${1:-3999}"
base="http://127.0.0.1:${port}"
log="$(mktemp)"
data="$(mktemp -d)"

# Offline smoke run: in-memory catalog and no yt-dlp. The server must still
# start, catalog routes answer from seed data, and audio requests fail with
# a clear 502 instead of crashing the server.
KARAOKE_CATALOG=memory PORT="$port" KARAOKE_DATA_DIR="$data" YTDLP_PATH=/nonexistent/yt-dlp node apps/server/src/main.ts >"$log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; rm -rf "$data"' EXIT

fail() {
  echo "::error::$1"
  echo "--- server log"
  cat "$log"
  exit 1
}

# Wait up to 30s for the server to listen.
for _ in $(seq 1 60); do
  curl -fs -o /dev/null "$base/health" && break
  kill -0 "$pid" 2>/dev/null || fail "server exited during startup"
  sleep 0.5
done

expect() {
  local method="$1" path="$2" want="$3"
  local got
  got="$(curl -s -o /dev/null -w '%{http_code}' -X "$method" "$base$path")"
  [[ "$got" == "$want" ]] || fail "$method $path returned $got, expected $want"
  echo "ok  $method $path -> $got"
}

expect GET /health 204
expect GET /songs 200
expect GET '/songs?search=queen' 200
expect GET '/songs/suggestions?q=boh' 200
expect GET /songs/missing 404
expect GET /queue 200
expect POST /queue/next 409
expect GET /openapi.json 200
expect GET /docs 200
expect GET /lyrics 400
expect GET /audio/bad 400
expect GET /audio/dQw4w9WgXcQ 502
expect GET /audio/bad/loudness 400
expect GET /audio/dQw4w9WgXcQ/loudness 502
# No separation model here: no karaoke tracks, and the queue still works.
expect GET /karaoke/dQw4w9WgXcQ/instrumental.m4a 404
expect GET /karaoke/bad/vocals.m4a 400

expect GET /session 200
expect POST /session/skip 409
expect POST /session/pause 409

# The score book is empty, and takes are kept only from the stage's results.
expect GET /scores 200
expect GET '/scores?videoId=bad' 400
got="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' \
  -d '{"entryId":"e1","take":1,"parts":[{"mic":1,"score":5000,"perfectLines":1,"lines":4}]}' "$base/scores")"
[[ "$got" == "409" ]] || fail "POST /scores with nothing on stage returned $got, expected 409"
echo "ok  POST /scores -> $got"

# The queue's server-sent events: the current (empty) queue and the idle
# session arrive at once.
events="$(curl -s -N --max-time 2 -H 'accept: text/event-stream' "$base/queue/events" || true)"
grep -q '^data: {"entries":\[\],"session":{"revision":0,"stage":{"_tag":"Idle"}}' <<<"$events" ||
  fail "GET /queue/events sent no initial queue event: $events"
echo "ok  GET /queue/events -> initial queue event"

# Once the web app is built (`pnpm build`), the server serves it too.
if [[ -f apps/web/dist/index.html ]]; then
  for page in / /tv /tv/mics; do
    body="$(curl -fs -H 'accept: text/html' "$base$page")" || fail "GET $page failed"
    grep -q '<div id="app">' <<<"$body" || fail "GET $page did not return the web app"
    echo "ok  GET $page -> web app"
  done
  expect GET /songs 200
else
  echo "skip web app pages (apps/web/dist not built)"
fi

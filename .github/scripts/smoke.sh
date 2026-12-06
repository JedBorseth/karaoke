#!/usr/bin/env bash
# Starts the real server and checks that it answers. Usage: smoke.sh [port]
set -euo pipefail

port="${1:-3999}"
base="http://127.0.0.1:${port}"
log="$(mktemp)"
data="$(mktemp -d)"

# No yt-dlp here: the server must still start, and audio requests must fail
# with a clear error instead of crashing it.
PORT="$port" KARAOKE_DATA_DIR="$data" YTDLP_PATH=/nonexistent/yt-dlp node apps/server/src/main.ts >"$log" 2>&1 &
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
expect GET /songs/missing 404
expect GET /queue 200
expect POST /queue/next 409
expect GET /openapi.json 200
expect GET /docs 200
expect GET /audio/bad 400
expect GET /audio/dQw4w9WgXcQ 502

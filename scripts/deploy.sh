#!/usr/bin/env bash
#
# Installs the karaoke server as a systemd user service, or updates it to the
# latest main. Run it again after every merge you want to sing with:
#
#   scripts/deploy.sh [--force] [--ref <branch or tag>]
#
# Each release is built in its own directory, then `current` is switched to
# it and the service restarted. A release that doesn't answer is switched
# back to the one before. It won't restart in the middle of someone's turn
# unless you pass --force.
#
#   ~/.local/share/karaoke/releases/<commit>   the last two releases
#   ~/.local/share/karaoke/current             the live one
#   ~/.local/share/karaoke/bin/yt-dlp          its own yt-dlp, updated here too
#   ~/.local/share/karaoke/data                songs, charts, scores, models
#   ~/.config/karaoke/server.env               settings (README "Environment")
#
# KARAOKE_REPO overrides where the code comes from (this checkout's origin).
set -euo pipefail

force=0
ref=main
while [[ $# -gt 0 ]]; do
  case "$1" in
    --force) force=1 ;;
    --ref) ref="${2:?--ref needs a branch or tag}"; shift ;;
    -h | --help) sed -n '3,21s/^# \{0,1\}//p' "$0"; exit 0 ;;
    *) echo "$0: unknown option $1" >&2; exit 2 ;;
  esac
  shift
done

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
repo="${KARAOKE_REPO:-$(git -C "$here" remote get-url origin)}"
root="$HOME/.local/share/karaoke"
config="$HOME/.config/karaoke/server.env"
unit="$HOME/.config/systemd/user/karaoke.service"
mkdir -p "$root/releases" "$root/data" "$(dirname "$config")" "$(dirname "$unit")"

exec 9>"$root/.deploy.lock"
flock -n 9 || { echo "Another deploy is running." >&2; exit 1; }

if [[ ! -f "$config" ]]; then
  echo "# Settings for the karaoke server; see \"Environment\" in the README." >"$config"
fi
port="$(sed -n 's/^PORT=//p' "$config" | tail -1)"
base="http://127.0.0.1:${port:-3000}"

# Nobody's song is cut off: anything but an idle stage holds the deploy back.
check_idle() {
  [[ "$force" == 1 ]] && return
  local session
  session="$(curl -fs --max-time 5 "$base/session" 2>/dev/null)" || return 0
  if [[ "$session" != *'"_tag":"Idle"'* ]]; then
    echo "Someone is on stage. Try again after the song, or pass --force." >&2
    exit 1
  fi
}

healthy() {
  for _ in $(seq 1 60); do
    curl -fs -o /dev/null --max-time 2 "$base/health" && return
    sleep 0.5
  done
  return 1
}

# YouTube changes often, and only a recent yt-dlp keeps up (an old one's
# downloads fail with "403 Forbidden"), so the server has its own copy,
# brought up to date here. Its PO token plugin has to match the token server.
update_ytdlp() {
  if ! command -v uv >/dev/null; then
    echo "uv isn't installed, so the server uses the yt-dlp on its PATH; keep that one up to date." >&2
    return
  fi
  local pot
  pot="$(curl -fs --max-time 3 http://127.0.0.1:4416/ping 2>/dev/null | sed -n 's/.*"version":"\([0-9.]*\)".*/\1/p')"
  UV_TOOL_DIR="$root/tools" UV_TOOL_BIN_DIR="$root/bin" uv tool install --quiet --force --upgrade 'yt-dlp[default]' \
    --with "bgutil-ytdlp-pot-provider${pot:+==$pot}" ||
    { echo "Updating yt-dlp failed; the server keeps the one it has." >&2; return; }
  echo "yt-dlp $("$root/bin/yt-dlp" --version)"
}

# Switches atomically: `current` always points at a whole release.
switch_to() {
  ln -sfn "$1" "$root/current.next"
  mv -T "$root/current.next" "$root/current"
  # Each release brings its own unit.
  cp "$1/scripts/systemd/karaoke.service" "$unit"
  systemctl --user daemon-reload
  systemctl --user enable --quiet karaoke.service
  systemctl --user restart karaoke.service
}

check_idle
update_ytdlp

commit="$(git ls-remote "$repo" "refs/heads/$ref" "refs/tags/$ref" | head -1 | cut -f1)"
[[ -n "$commit" ]] || { echo "No branch or tag $ref in $repo." >&2; exit 1; }
release="$root/releases/${commit:0:12}"
previous="$(readlink -f "$root/current" 2>/dev/null || true)"

if [[ ! -f "$release/.built" ]]; then
  echo "Building ${commit:0:12} ($ref)"
  rm -rf "$release"
  git clone --quiet --depth 1 --branch "$ref" "$repo" "$release"
  (cd "$release" && pnpm install --frozen-lockfile && pnpm build)
  touch "$release/.built"
fi

check_idle
switch_to "$release"
if ! healthy; then
  echo "The new release doesn't answer at $base:" >&2
  journalctl --user -u karaoke.service -n 30 --no-pager >&2 || true
  if [[ -n "$previous" && "$previous" != "$release" && -f "$previous/.built" ]]; then
    echo "Going back to $(basename "$previous")." >&2
    switch_to "$previous"
    healthy || echo "That one doesn't answer either." >&2
  fi
  exit 1
fi

# Keep the live release and the one before it.
for old in "$root"/releases/*; do
  [[ "$old" == "$release" || "$old" == "$previous" ]] || rm -rf "$old"
done
echo "Karaoke ${commit:0:12} is live at $base"

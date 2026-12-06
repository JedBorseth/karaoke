#!/usr/bin/env bash
# Helpers shared by install.sh and uninstall.sh. Not a program of its own:
#
#   dry_run=false        # set by the script that sources this file
#   assume_yes=false
#   script_dir=...
#   source "$script_dir/lib.sh"
#
# Every change to the box goes through run, install_file, install_root_file,
# remove_file or remove_root_file, so a dry run prints the same actions a real
# run performs.

# The variables below are set here and read by the script that sources this
# file (SC2034), and dry_run, assume_yes and script_dir are set by that script
# (SC2154).
# shellcheck disable=SC2034,SC2154

# Disable Bash 5.2+ patsub_replacement so '&' in template values is never
# expanded as the matched placeholder.
shopt -u patsub_replacement 2>/dev/null || true

# Paths of everything the installer owns. The policy file lives under one of
# policy_dirs, depending on which Chromium package the box has.
policy_name="karaoke-tv.json"
policy_dirs=("/etc/chromium/policies/managed" "/etc/chromium-browser/policies/managed")
pipewire_dropin="$HOME/.config/pipewire/pipewire.conf.d/10-karaoke-lowlatency.conf"
pipewire_pulse_dropin="$HOME/.config/pipewire/pipewire-pulse.conf.d/10-karaoke-pulse.conf"
wireplumber_dropin="$HOME/.config/wireplumber/wireplumber.conf.d/50-karaoke-no-suspend.conf"
unit_name="karaoke-tv.service"
unit_file="$HOME/.config/systemd/user/$unit_name"
config_dir="$HOME/.config/karaoke-tv"
profile_dir="$HOME/.local/share/karaoke-tv"

# Set by install_*/remove_* to indicate whether the last call made (or would
# make) a change. Always returning 0 keeps callers safe under `set -e`.
last_changed=false

# Rendered templates are staged here before being copied into place.
rendered=""
rendered="$(mktemp)"
trap 'rm -f -- "$rendered"' EXIT

# die MESSAGE: prints MESSAGE to stderr and exits with status 1.
die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

# log HEADING: starts a section of the output.
log() {
  printf '\n==> %s\n' "$*"
}

# note TEXT: prints one indented line of detail.
note() {
  printf '    %s\n' "$*"
}

# run COMMAND...: prints COMMAND in dry-run mode, or executes it otherwise.
run() {
  if "$dry_run"; then
    note "[dry-run] $*"
  elif ! "$@"; then
    die "command failed: $*"
  fi
}

# confirm: asks a yes/no question. Always succeeds with --yes.
confirm() {
  local reply
  if "$assume_yes"; then
    return 0
  fi
  read -r -p "Continue? [y/N] " reply || return 1
  [[ "$reply" == [yY] || "$reply" == [yY][eE][sS] ]]
}

# render TEMPLATE [NAME=VALUE...]: writes scripts/tv/TEMPLATE to $rendered with
# every "@NAME@" placeholder replaced by VALUE.
render() {
  local template="$1" content name value
  shift
  content="$(cat -- "$script_dir/$template")"
  while (($#)); do
    name="${1%%=*}"
    value="${1#*=}"
    content="${content//"@$name@"/$value}"
    shift
  done
  if [[ "$content" =~ @[A-Z_]+@ ]]; then
    die "$template has a placeholder left unfilled: ${BASH_REMATCH[0]}"
  fi
  printf '%s\n' "$content" >"$rendered"
}

# install_file FILE MODE: copies $rendered to FILE with MODE when FILE is
# missing or differs. Sets last_changed=true (and changed=true) on change.
install_file() {
  local file="$1" mode="$2"
  if [[ -f "$file" ]] && cmp -s -- "$rendered" "$file"; then
    last_changed=false
    note "unchanged: $file"
    return 0
  fi
  last_changed=true
  changed=true
  if "$dry_run"; then
    note "write ($mode): $file"
    return 0
  fi
  mkdir -p -- "$(dirname -- "$file")"
  install -m "$mode" -- "$rendered" "$file"
  note "wrote ($mode): $file"
}

# install_root_file FILE: like install_file, but FILE is owned by root, so the
# copy runs through sudo. Sets last_changed=true (and changed=true) on change.
install_root_file() {
  local file="$1"
  if [[ -f "$file" ]] && cmp -s -- "$rendered" "$file"; then
    last_changed=false
    note "unchanged: $file"
    return 0
  fi
  last_changed=true
  changed=true
  if "$dry_run"; then
    note "write as root (0644): $file"
    return 0
  fi
  run sudo install -D -o root -m 0644 -- "$rendered" "$file"
  note "wrote as root: $file"
}

# remove_file FILE: deletes FILE if it exists. Sets last_changed=true (and
# changed=true) when FILE existed.
remove_file() {
  local file="$1"
  if [[ ! -e "$file" ]]; then
    last_changed=false
    note "already absent: $file"
    return 0
  fi
  last_changed=true
  changed=true
  if "$dry_run"; then
    note "remove: $file"
    return 0
  fi
  rm -f -- "$file"
  note "removed: $file"
}

# remove_root_file FILE DIR: like remove_file, but through sudo, and removes
# DIR too if it is empty afterwards. Sets last_changed=true when FILE existed.
remove_root_file() {
  local file="$1" dir="$2"
  if [[ ! -e "$file" ]]; then
    last_changed=false
    note "already absent: $file"
    return 0
  fi
  last_changed=true
  changed=true
  if "$dry_run"; then
    note "remove as root: $file"
    return 0
  fi
  run sudo rm -f -- "$file"
  run sudo rmdir --ignore-fail-on-non-empty -- "$dir"
  note "removed as root: $file"
}

# restart_audio: restarts the user's PipeWire and WirePlumber services so that
# new or removed drop-ins take effect. Only running services are restarted.
restart_audio() {
  local unit units=()
  for unit in pipewire.service pipewire-pulse.service wireplumber.service; do
    if systemctl --user is-active --quiet "$unit" 2>/dev/null; then
      units+=("$unit")
    fi
  done
  if ((${#units[@]})); then
    run systemctl --user restart "${units[@]}"
  else
    note "no PipeWire or WirePlumber user service is running; nothing to restart"
  fi
}

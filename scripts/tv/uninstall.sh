#!/usr/bin/env bash
# Reverses scripts/tv/install.sh on this box: stops and removes the kiosk
# systemd user service, the Chromium managed policy, and the PipeWire and
# WirePlumber drop-ins.
#
# Chromium, cage and other packages stay installed by default because the
# installer cannot know whether they were installed beforehand. Pass
# --purge-packages to remove them too.
#
# Run as the user the TV logs in as, not as root. It calls sudo itself for
# steps that need root.
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
dry_run=false
assume_yes=false
purge_packages=false
# shellcheck source-path=SCRIPTDIR
# shellcheck source=lib.sh
source "$script_dir/lib.sh"

usage() {
  cat <<EOF
Usage: ${0##*/} [options]

Removes the karaoke TV kiosk that install.sh set up on this box.

Options:
  --purge-packages   Also uninstall the Chromium and cage packages that
                     install.sh may have installed.
  --yes, -y          Do not ask for confirmation.
  --dry-run, -n      Print every change without making it.
  -h, --help         Show this help.
EOF
}

while (($#)); do
  case "$1" in
    --purge-packages)
      purge_packages=true
      shift
      ;;
    --yes | -y)
      assume_yes=true
      shift
      ;;
    --dry-run | -n)
      dry_run=true
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      die "unknown option: $1"
      ;;
  esac
done

((EUID != 0)) || die "run this as the user the TV logs in as, not as root; it calls sudo itself"

# ---- Remove changes ---------------------------------------------------------

# Removes everything install.sh created. With dry_run=true it only prints.
remove() {
  local changed=false audio_changed=false unit_existed=false
  local dir dropin package
  local packages=()

  log "Kiosk service"
  if systemctl --user cat "$unit_name" >/dev/null 2>&1; then
    unit_existed=true
    changed=true
    if systemctl --user is-active --quiet "$unit_name" 2>/dev/null; then
      run systemctl --user stop "$unit_name"
    fi
    if systemctl --user is-enabled --quiet "$unit_name" 2>/dev/null; then
      run systemctl --user disable "$unit_name"
    fi
  else
    note "not loaded: $unit_name"
  fi
  remove_file "$unit_file"
  if "$last_changed"; then
    unit_existed=true
  fi
  if "$unit_existed"; then
    run systemctl --user daemon-reload
    if "$dry_run"; then
      note "[dry-run] systemctl --user reset-failed $unit_name"
    else
      systemctl --user reset-failed "$unit_name" 2>/dev/null || true
    fi
  fi

  log "Chromium policy"
  for dir in "${policy_dirs[@]}"; do
    remove_root_file "$dir/$policy_name" "$dir"
  done

  log "PipeWire and WirePlumber drop-ins"
  for dropin in "$pipewire_dropin" "$pipewire_pulse_dropin" "$wireplumber_dropin"; do
    remove_file "$dropin"
    if "$last_changed"; then
      audio_changed=true
      if ! "$dry_run"; then
        rmdir --ignore-fail-on-non-empty -- "$(dirname -- "$dropin")"
      fi
    fi
  done
  if "$audio_changed"; then
    restart_audio
  fi

  log "Kiosk files"
  for dir in "$config_dir" "$profile_dir"; do
    if [[ -e "$dir" ]]; then
      changed=true
      if "$dry_run"; then
        note "remove directory: $dir"
      else
        rm -rf -- "$dir"
        note "removed directory: $dir"
      fi
    else
      note "already absent: $dir"
    fi
  done

  if "$purge_packages"; then
    log "Packages"
    if command -v dpkg-query >/dev/null 2>&1; then
      for package in chromium chromium-browser cage; do
        if dpkg-query -W -f='${Status}' "$package" 2>/dev/null | grep -q 'install ok installed'; then
          packages+=("$package")
        fi
      done
    fi
    if ((${#packages[@]})); then
      changed=true
      run sudo env DEBIAN_FRONTEND=noninteractive apt-get remove -y "${packages[@]}"
    else
      note "nothing to remove"
    fi
  fi

  if ! "$changed"; then
    note "The kiosk was not installed; nothing was changed."
  elif "$dry_run"; then
    note "Dry run: nothing was changed."
  else
    note "The kiosk is removed."
  fi
}

if "$dry_run"; then
  echo "Dry run: nothing on this box will be changed."
  remove
  exit 0
fi

if ! "$assume_yes"; then
  echo "The following changes will be made to this box:"
  dry_run=true
  remove
  dry_run=false
  echo
  confirm || die "cancelled; nothing was changed"
fi
remove

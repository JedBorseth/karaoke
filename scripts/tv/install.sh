#!/usr/bin/env bash
# Sets up the karaoke TV kiosk on a Linux box plugged into a TV: Chromium full
# screen on the TV page, with microphone and autoplay pre-approved via managed
# policy and PipeWire/WirePlumber tuned for low latency.
#
# Run as the user the TV logs in as, not as root. It calls sudo itself for
# steps that need root. Re-running is safe: only missing or changed pieces are
# updated.
#
# See scripts/tv/README.md for requirements, latency checks, and uninstall.
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
dry_run=false
assume_yes=false
# shellcheck source-path=SCRIPTDIR
# shellcheck source=lib.sh
source "$script_dir/lib.sh"

usage() {
  cat <<EOF
Usage: ${0##*/} --server URL [options]

Sets up this box as the karaoke TV kiosk.

Options:
  --server URL    Where the karaoke server runs, e.g. http://karaoke.local:3000.
                  The kiosk opens URL/tv?join=URL/ so the TV's QR code points
                  phones at the server.
  --mode MODE     auto (default): cage when available, else x11.
                  cage: Chromium owns the display through the cage Wayland
                    kiosk compositor (no desktop session needed).
                  x11: Chromium runs inside an existing X11 session (:0) with
                    DPMS and screen blanking disabled via xset.
  --yes, -y       Do not ask for confirmation.
  --dry-run, -n   Print every change without making it.
  -h, --help      Show this help.
EOF
}

server_url=""
mode="auto"
while (($#)); do
  case "$1" in
    --server)
      (($# >= 2)) || die "--server needs a value"
      server_url="$2"
      shift 2
      ;;
    --server=*)
      server_url="${1#*=}"
      shift
      ;;
    --mode)
      (($# >= 2)) || die "--mode needs a value"
      mode="$2"
      shift 2
      ;;
    --mode=*)
      mode="${1#*=}"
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

[[ "$server_url" =~ ^https?://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]+)?/?$ ]] ||
  die "--server must look like http://host:port or https://host:port, without a path (got: '${server_url:-none}')"
server_url="${server_url%/}"
tv_url="${server_url}/tv?join=${server_url}/"

case "$mode" in
  auto | cage | x11) ;;
  *) die "--mode must be auto, cage or x11 (got: $mode)" ;;
esac

((EUID != 0)) || die "run this as the user the TV logs in as, not as root; it calls sudo itself"

# http://localhost and http://127.0.0.1 are secure contexts already. Any other
# plain http origin is not, so Chromium must be told to treat it as one (for
# navigator.mediaDevices / getUserMedia). See README.md for the HTTPS alternative.
insecure_origin_flag=""
if [[ "$server_url" == http://* ]]; then
  server_host="${server_url#http://}"
  server_host="${server_host%:*}"
  case "$server_host" in
    localhost | 127.0.0.1) ;;
    *) insecure_origin_flag="--unsafely-treat-insecure-origin-as-secure=$server_url" ;;
  esac
fi

# ---- Inspect this box -------------------------------------------------------

has_apt=false
if command -v apt-get >/dev/null 2>&1; then
  has_apt=true
elif "$dry_run"; then
  note "apt-get is not available here, so the dry run assumes Debian package names"
else
  die "this installer uses apt; install Chromium and cage by hand and see scripts/tv/README.md"
fi

# Debian ships the browser as "chromium", Ubuntu as "chromium-browser". Each
# reads managed policies from a different directory. Prefer an already-installed
# binary before querying apt-cache.
chromium_pkg=""
for candidate in chromium chromium-browser; do
  if command -v "$candidate" >/dev/null 2>&1; then
    chromium_pkg="$candidate"
    break
  fi
done
if [[ -z "$chromium_pkg" ]] && command -v apt-cache >/dev/null 2>&1; then
  for candidate in chromium chromium-browser; do
    if apt-cache show --no-all-versions "$candidate" >/dev/null 2>&1; then
      chromium_pkg="$candidate"
      break
    fi
  done
fi
if [[ -z "$chromium_pkg" ]]; then
  if "$dry_run"; then
    chromium_pkg="chromium"
    note "neither chromium nor chromium-browser is installed or in apt-cache; dry run assumes 'chromium'"
  else
    die "apt has no chromium or chromium-browser package; enable the universe repository (Ubuntu) or install Chromium by hand"
  fi
fi

case "$chromium_pkg" in
  chromium) policy_dir="/etc/chromium/policies/managed" ;;
  *) policy_dir="/etc/chromium-browser/policies/managed" ;;
esac

if [[ "$mode" == auto ]]; then
  if command -v cage >/dev/null 2>&1 ||
    { command -v apt-cache >/dev/null 2>&1 && apt-cache show --no-all-versions cage >/dev/null 2>&1; }; then
    mode="cage"
  else
    mode="x11"
  fi
fi

# Packages missing on this box.
packages=()
command -v "$chromium_pkg" >/dev/null 2>&1 || packages+=("$chromium_pkg")
case "$mode" in
  cage)
    command -v cage >/dev/null 2>&1 || packages+=(cage)
    ;;
  x11)
    if ! command -v xset >/dev/null 2>&1 &&
      command -v apt-cache >/dev/null 2>&1 &&
      apt-cache show --no-all-versions x11-xserver-utils >/dev/null 2>&1; then
      packages+=(x11-xserver-utils)
    fi
    ;;
esac

cat <<EOF

Karaoke TV kiosk setup
  Server:          $server_url
  TV page:         $tv_url
  Display mode:    $mode
  Chromium:        package '$chromium_pkg'
  Policy file:     $policy_dir/$policy_name
  Secure context:  ${insecure_origin_flag:-not needed ($server_url is already a secure context)}
EOF

# ---- Apply changes ----------------------------------------------------------

# Applies every change. With dry_run=true it only prints what would happen.
apply() {
  local changed=false audio_changed=false unit_changed=false
  local systemd_inhibit_bin cage_bin chromium_bin xset_bin
  local exec_start extra_config="" dir
  local flags=()

  log "Packages"
  if ((${#packages[@]})); then
    changed=true
    if "$has_apt"; then
      run sudo apt-get update
      run sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y "${packages[@]}"
    else
      note "[dry-run] install packages: ${packages[*]}"
    fi
  else
    note "nothing to install"
  fi

  systemd_inhibit_bin="$(command -v systemd-inhibit || true)"
  systemd_inhibit_bin="${systemd_inhibit_bin:-/usr/bin/systemd-inhibit}"
  chromium_bin="$(command -v "$chromium_pkg" || true)"
  chromium_bin="${chromium_bin:-/usr/bin/$chromium_pkg}"
  cage_bin="$(command -v cage || true)"
  cage_bin="${cage_bin:-/usr/bin/cage}"
  xset_bin="$(command -v xset || true)"
  xset_bin="${xset_bin:-/usr/bin/xset}"

  log "Chromium policy: grant microphone and autoplay to $server_url without prompts"
  render chromium-policy.json.tmpl "SERVER_URL=$server_url"
  install_root_file "$policy_dir/$policy_name"
  # Clean up any stale policy from the other Chromium package path.
  for dir in "${policy_dirs[@]}"; do
    if [[ "$dir" != "$policy_dir" ]]; then
      remove_root_file "$dir/$policy_name" "$dir"
    fi
  done

  log "PipeWire: 128-sample quantum at 48 kHz (min 64, max 256)"
  render pipewire-lowlatency.conf.tmpl
  install_file "$pipewire_dropin" 0644
  if "$last_changed"; then audio_changed=true; fi

  render pipewire-pulse-lowlatency.conf.tmpl
  install_file "$pipewire_pulse_dropin" 0644
  if "$last_changed"; then audio_changed=true; fi

  log "WirePlumber: disable ALSA idle suspend"
  render wireplumber-no-suspend.conf.tmpl
  install_file "$wireplumber_dropin" 0644
  if "$last_changed"; then audio_changed=true; fi

  if "$audio_changed"; then
    restart_audio
  fi

  log "Kiosk service: $unit_file"
  flags=(
    --kiosk
    --noerrdialogs
    --disable-infobars
    --no-first-run
    --no-default-browser-check
    --password-store=basic
    --autoplay-policy=no-user-gesture-required
    --audio-buffer-size=128
    "--user-data-dir=%h/.local/share/karaoke-tv/chromium"
  )
  case "$mode" in
    cage)
      flags+=(--ozone-platform=wayland)
      ;;
    x11)
      flags+=(--ozone-platform=x11)
      extra_config=$'Environment=DISPLAY=:0\nExecStartPre=-'"$xset_bin"' s noblank s off -dpms'
      ;;
  esac
  if [[ -n "$insecure_origin_flag" ]]; then
    flags+=("$insecure_origin_flag")
  fi

  # ${CHROMIUM_EXTRA_FLAGS} is expanded by systemd from karaoke-tv.env.
  exec_start="$systemd_inhibit_bin --what=idle:sleep:handle-lid-switch --who=karaoke-tv --why=\"Karaoke kiosk is running\""
  if [[ "$mode" == cage ]]; then
    exec_start+=" $cage_bin -s --"
  fi
  exec_start+=" $chromium_bin ${flags[*]} \${CHROMIUM_EXTRA_FLAGS} $tv_url"

  render karaoke-tv.service.tmpl "EXEC_START=$exec_start" "EXTRA_UNIT_CONFIG=$extra_config"
  install_file "$unit_file" 0644
  if "$last_changed"; then unit_changed=true; fi

  # Leave flags the user has edited alone.
  if [[ -e "$config_dir/karaoke-tv.env" ]]; then
    note "unchanged: $config_dir/karaoke-tv.env"
  else
    render karaoke-tv.env.tmpl
    install_file "$config_dir/karaoke-tv.env" 0644
  fi

  if "$unit_changed"; then
    run systemctl --user daemon-reload
  fi
  if ! systemctl --user is-enabled --quiet "$unit_name" 2>/dev/null; then
    changed=true
    run systemctl --user enable "$unit_name"
  fi
  if "$unit_changed" || ! systemctl --user is-active --quiet "$unit_name" 2>/dev/null; then
    changed=true
    run systemctl --user restart "$unit_name"
  fi

  if "$changed"; then
    if "$dry_run"; then
      note "Dry run: nothing was changed."
    else
      note "All changes are applied."
    fi
  else
    note "Everything was already in place; nothing was changed."
  fi
}

if "$dry_run"; then
  echo "Dry run: nothing on this box will be changed."
  apply
  exit 0
fi

if ! "$assume_yes"; then
  echo "The following changes will be made to this box:"
  dry_run=true
  apply
  dry_run=false
  echo
  confirm || die "cancelled; nothing was changed"
  echo "Applying the changes."
fi
apply

cat <<EOF

Done. Next:

1. Configure tty1 autologin as $USER so the kiosk starts at boot:

     sudo systemctl edit getty@tty1.service

   Add:

     [Service]
     ExecStart=
     ExecStart=-/sbin/agetty --autologin $USER --noclear %I \$TERM

   If a display manager (gdm3, lightdm, sddm) is enabled, disable it so cage
   owns the display:

     sudo systemctl disable --now gdm3   # or lightdm / sddm

2. Verify the kiosk:
   - Open chrome://policy and confirm AudioCaptureAllowedUrls and
     AutoplayAllowlist contain $server_url (Ctrl+Alt+F2 switches to a text
     console in cage mode).
   - Confirm microphones and output device:  wpctl status

3. Check microphone latency and troubleshooting steps in scripts/tv/README.md.

To undo: scripts/tv/uninstall.sh
EOF

# Karaoke TV Kiosk Setup

Scripts and templates for turning a dedicated Linux box plugged into a TV (with USB microphones or a USB audio interface) into a full-screen karaoke kiosk.

The kiosk boots straight into Chromium at:

```text
http://<server>:<port>/tv?join=http://<server>:<port>/
```

Passing `?join=http://<server>:<port>/` ensures the TV's QR code points phones at the karaoke server on your LAN instead of `localhost`.

## Requirements

- **OS:** Debian 12/13 or Ubuntu 24.04+ (uses `apt` for packages and `systemd --user` for the kiosk service).
- **Audio stack:** PipeWire with `pipewire-pulse` and WirePlumber 0.5+ (default on Debian 13 and Ubuntu 24.04+; WirePlumber 0.5+ is required for `wireplumber.conf.d/*.conf` drop-ins).
- **Microphones:** One 2-channel USB audio interface (recommended — shared clock, supports cardioid dynamic mics) or 1–2 USB microphones.
- **Speakers:** Powered speakers or an AUX soundbar on analog line-out or a USB DAC. Avoid monitoring mics through TV HDMI speakers (see [HDMI audio latency](#hdmi-audio)).
- **User account:** Run `install.sh` as the regular user that the TV logs in as (not `root`). It calls `sudo` only for package installation and the Chromium managed policy file.

## Install

Preview every change first without touching the machine:

```sh
scripts/tv/install.sh --server http://<server>:<port> --dry-run
```

Then install (asks for confirmation before applying; pass `--yes` to skip the prompt):

```sh
scripts/tv/install.sh --server http://<server>:<port>
```

Re-running `install.sh` is idempotent: unchanged files are left alone, and `~/.config/karaoke-tv/karaoke-tv.env` is preserved once created.

### Options

| Flag                     | Description                                                                                         |
| ------------------------ | --------------------------------------------------------------------------------------------------- |
| `--server URL`           | Required. Karaoke server origin, e.g. `http://karaoke.local:3000` or `https://karaoke.local`.       |
| `--mode auto\|cage\|x11` | Display mode. `auto` (default) uses `cage` if installed or in `apt`, otherwise falls back to `x11`. |
| `--yes`, `-y`            | Apply without asking for confirmation.                                                              |
| `--dry-run`, `-n`        | Print every planned change without modifying the system.                                            |

### What gets installed

| Path                                                                                                           | Purpose                                                                                                                                                      |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/etc/chromium/policies/managed/karaoke-tv.json` (or `/etc/chromium-browser/policies/managed/karaoke-tv.json`) | Chromium managed policy granting `AudioCaptureAllowedUrls` and `AutoplayAllowlist` only to your server origin (never uses `--use-fake-ui-for-media-stream`). |
| `~/.config/pipewire/pipewire.conf.d/10-karaoke-lowlatency.conf`                                                | Sets PipeWire clock to 48 kHz, quantum `128` (2.7 ms), min `64` (1.3 ms), max `256`.                                                                         |
| `~/.config/pipewire/pipewire-pulse.conf.d/10-karaoke-pulse.conf`                                               | Aligns `pipewire-pulse` client buffer requests (`128/48000`) for Chromium.                                                                                   |
| `~/.config/wireplumber/wireplumber.conf.d/50-karaoke-no-suspend.conf`                                          | Sets `session.suspend-timeout-seconds = 0` on ALSA nodes to prevent idle sleep pops.                                                                         |
| `~/.config/systemd/user/karaoke-tv.service`                                                                    | Starts Chromium full-screen under `systemd-inhibit` (prevents idle/sleep/lid suspend) and `cage` (or X11).                                                   |
| `~/.config/karaoke-tv/karaoke-tv.env`                                                                          | Optional `CHROMIUM_EXTRA_FLAGS` overrides (e.g. `--disable-gpu`, `--audio-buffer-size=256`).                                                                 |

## Display modes and screen blanking

- **`cage` (default, recommended):** Runs Chromium inside the single-window `cage` Wayland kiosk compositor (`cage -s -- ...`). No desktop environment or idle daemon (`swayidle`) runs, and `systemd-inhibit --what=idle:sleep:handle-lid-switch` keeps logind from suspending or blanking the display.
- **`x11` (fallback):** Use `--mode x11` if `cage` is unavailable or you already run a minimal X11 session on `:0`. The service sets `DISPLAY=:0` and runs `xset s noblank s off -dpms` before launching Chromium.

If the Linux virtual console blanks underneath `cage`, add `consoleblank=0` to `GRUB_CMDLINE_LINUX_DEFAULT` in `/etc/default/grub` and run `sudo update-grub`.

## Autologin at boot

Configure `getty@tty1.service` to log in automatically as your kiosk user so `systemd --user` starts `karaoke-tv.service` on boot:

```sh
sudo systemctl edit getty@tty1.service
```

Add (replacing `<user>` with your kiosk username):

```ini
[Service]
ExecStart=
ExecStart=-/sbin/agetty --autologin <user> --noclear %I $TERM
```

If a display manager is installed, disable it so `cage` owns the display:

```sh
sudo systemctl disable --now gdm3   # or lightdm / sddm
```

Press `Ctrl+Alt+F2` to switch to a text console while `cage` is running.

## Secure context and the HTTPS alternative

Chromium only exposes `navigator.mediaDevices.getUserMedia` (microphones) on **secure contexts**: `https://`, `http://localhost`, or `http://127.0.0.1`.

For a plain `http://<server>:<port>` LAN server, `install.sh` passes:

```text
--unsafely-treat-insecure-origin-as-secure=http://<server>:<port>
```

For a cleaner setup without that flag, terminate HTTPS in front of the karaoke server using a reverse proxy (such as Caddy or nginx) with a local CA certificate (for example via `mkcert` or Caddy's internal CA), trust the root CA on the TV box (`/usr/local/share/ca-certificates/` + `sudo update-ca-certificates`), and re-run:

```sh
scripts/tv/install.sh --server https://<server>
```

When `--server` uses `https://` (or `http://localhost` / `http://127.0.0.1`), `install.sh` automatically omits `--unsafely-treat-insecure-origin-as-secure`.

## Checking the mic latency

1. **Verify PipeWire quantum and xruns live** while the TV page is open:

   ```sh
   pw-top
   ```

   Look for `QUANT` around `128` (or `64`–`256`), `RATE` at `48000`, and `ERR` staying at `0`. If `ERR` climbs or you hear crackling, add `--audio-buffer-size=256` to `~/.config/karaoke-tv/karaoke-tv.env` and restart the service:

   ```sh
   systemctl --user restart karaoke-tv.service
   ```

2. **Test a lower quantum temporarily** without editing files:

   ```sh
   pw-metadata -n settings 0 clock.force-quantum 64
   pw-metadata -n settings 0 clock.force-rate 48000
   ```

   Reset back to config defaults with `pw-metadata -n settings 0 clock.force-quantum 0`.

3. **Measure true round-trip latency (loopback test):**
   - For electrical RTL (pure software + interface), patch line-out to line-in with gain low; for total acoustic RTL, hold the mic ~30 cm from the speakers.
   - Aim for **< 22 ms** for comfortable live vocal monitoring in a living room (anything above ~30–35 ms feels like an echo).
   - You can also inspect Chromium's internal audio buffering via `chrome://tracing` (categories `audio`, `audio.latency`).

## Troubleshooting

### HDMI audio

TVs commonly add **40–150 ms** of audio processing latency over HDMI, which makes live microphone monitoring feel delayed even when PipeWire is tuned to 2.7 ms.

- **Recommended:** Connect powered speakers or a soundbar to the box's analog 3.5 mm line-out or a USB DAC/interface, and set that as the default PipeWire sink (see [`wpctl` default devices](#default-audio-devices-with-wpctl)).
- **If you must use HDMI:** Enable **Game Mode** / **PCM** / **Direct** audio on the TV to cut processing delay, and verify the HDMI output is not muted or set to a surround profile in `wpctl status`.

### Mic detection

1. Confirm the kernel sees the USB microphone or interface:

   ```sh
   lsusb
   arecord -l
   ```

2. Confirm PipeWire/WirePlumber sees it as an audio source:

   ```sh
   wpctl status
   ```

3. Confirm Chromium loaded the managed policy (open `chrome://policy` or inspect `/etc/chromium/policies/managed/karaoke-tv.json` / `/etc/chromium-browser/policies/managed/karaoke-tv.json`):
   - `AudioCaptureAllowedUrls` must include your exact `--server` origin.
   - `AutoplayAllowlist` must include your exact `--server` origin.
   - If the policy does not appear in `chrome://policy`, verify you have the matching policy directory for your Chromium package (`chromium` uses `/etc/chromium/policies/managed`, `chromium-browser` uses `/etc/chromium-browser/policies/managed`).

4. If a 2-channel USB interface only exposes 1 channel or has extra mixer latency, switch the device to PipeWire's **Pro Audio** profile (see below).

### Default audio devices with `wpctl`

List all sinks (outputs), sources (microphones), and devices:

```sh
wpctl status
```

Set the default output sink and default microphone source by their numeric IDs from `wpctl status`:

```sh
wpctl set-default <sink-id>
wpctl set-default <source-id>
```

Unmute and set volume (e.g. 100%):

```sh
wpctl set-mute <sink-id> 0
wpctl set-volume <sink-id> 1.0
wpctl set-mute <source-id> 0
```

Inspect a device's available profiles (such as `Pro Audio`) and switch to one:

```sh
wpctl inspect <device-id>
wpctl set-profile <device-id> <profile-index>
```

### Extra Chromium flags

Edit `~/.config/karaoke-tv/karaoke-tv.env` and restart the service:

```sh
systemctl --user restart karaoke-tv.service
journalctl --user -u karaoke-tv.service -n 50 --no-pager
```

## Uninstall

Preview removal:

```sh
scripts/tv/uninstall.sh --dry-run
```

Remove the kiosk service, Chromium policy, PipeWire/WirePlumber drop-ins, and kiosk profile/config directories:

```sh
scripts/tv/uninstall.sh
```

Packages (`chromium` / `chromium-browser`, `cage`) are kept by default; pass `--purge-packages` to remove them as well. If you configured `getty@tty1.service` autologin, revert it with `sudo systemctl revert getty@tty1.service`.

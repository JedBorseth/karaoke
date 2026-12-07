# Usage: python process.py <outDir> <output.mp4> [<songDir>]
# Muxes record.mjs's frames and audio into a 30 fps mp4, and writes
# <outDir>/video.json with the wall-clock time of the video's first frame
# (for review.py).
#
# The frames start at the white flash record.mjs fires. The audio is lined
# up by the song itself when <songDir> (the server's karaoke/<videoId>/) is
# given: the song's start is found in the recording by cross-correlating it
# with the backing and vocals, near where the page's clock (take.json) says
# it started. Don't trust the 1 kHz beep fired with the flash for this: it
# is made in the recording's own AudioContext, while the song reaches that
# context through a MediaStream from the TV's, which buffers it (about a
# second under a software-rendered TV's load). Lined up by the beep, the
# sound runs that far behind the picture. The beep is the fallback.
import json
import subprocess
import sys
from pathlib import Path

import numpy as np

out = Path(sys.argv[1])
dest = Path(sys.argv[2])
fps = 30

wav = out / "audio.wav"
subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", str(out / "audio.webm"), "-ac", "2", "-ar", "48000", str(wav)], check=True)
raw = subprocess.run(["ffmpeg", "-loglevel", "error", "-i", str(wav), "-f", "f32le", "-ac", "1", "-"], capture_output=True, check=True).stdout
audio = np.frombuffer(raw, dtype=np.float32)
# The beep: first stretch where a 1 kHz tone dominates.
win = 480
best = None
for i in range(0, min(len(audio), 48000 * 10) - win, win // 4):
    seg = audio[i : i + win]
    if np.abs(seg).max() < 0.2:
        continue
    spec = np.abs(np.fft.rfft(seg * np.hanning(win)))
    k = int(round(1000 * win / 48000))
    if spec[k] > 0.5 * spec.sum() / 4:
        best = i
        break
assert best is not None, "no beep found"
beep = best / 48000
print(f"beep at {beep:.3f}s in the audio")

RATE = 8000


def pcm(src, start=None, seconds=None):
    cut = ([] if start is None else ["-ss", f"{start:.3f}"]) + ([] if seconds is None else ["-t", f"{seconds:.3f}"])
    raw = subprocess.run(
        ["ffmpeg", "-loglevel", "error", *cut, "-i", str(src), "-vn", "-ac", "1", "-ar", str(RATE), "-f", "f32le", "-"],
        capture_output=True, check=True,
    ).stdout
    return np.frombuffer(raw, dtype=np.float32)


def find(needle, haystack):
    size = 1 << (len(needle) + len(haystack) - 1).bit_length()
    corr = np.fft.irfft(np.fft.rfft(haystack, size) * np.conj(np.fft.rfft(needle, size)), size)[: len(haystack) - len(needle)]
    return int(np.argmax(corr))


frames = json.loads((out / "frames.json").read_text())
lum = []
flash = None
for idx, f in enumerate(frames[:400]):
    y = subprocess.run(
        ["ffmpeg", "-loglevel", "error", "-i", str(out / "frames" / f["file"]), "-vf", "scale=32:18,format=gray", "-f", "rawvideo", "-"],
        capture_output=True,
        check=True,
    ).stdout
    m = np.frombuffer(y, dtype=np.uint8).mean()
    if m > 235:
        flash = idx
        break
assert flash is not None, "no flash found"
t_flash = frames[flash]["t"]
print(f"flash at frame {flash}, wall {t_flash:.3f}")

# Start once the flash is gone.
lead = 0.6
t0 = t_flash + lead
a0 = beep + lead
take_file = out / "take.json"
if len(sys.argv) > 3 and take_file.exists() and json.loads(take_file.read_text()).get("songZero"):
    song_dir = Path(sys.argv[3])
    zero = json.loads(take_file.read_text())["songZero"]
    # Song time 0 in the video, by the page's clock, and in the recording, by the beep: the guess.
    page_zero = (zero["timeOrigin"] + zero["perf"]) / 1000 - t0
    guess = a0 + page_zero
    # The song's first 25 s, found within 3 s after the guess (the recording only runs late) and 0.5 s before.
    probe = pcm(song_dir / "instrumental.m4a", 0, 25) + pcm(song_dir / "vocals.m4a", 0, 25)
    search_from = max(0.0, guess - 0.5)
    heard_zero = search_from + find(probe, pcm(wav, search_from, 25 + 3.5)) / RATE
    print(f"song starts {heard_zero - guess:+.3f}s from where the beep puts it: lined up by the song")
    a0 = heard_zero - page_zero
kept = [f for f in frames if f["t"] >= t0 - 1.0]
# Use the last frame shown at t0 as the first frame.
first = max(i for i, f in enumerate(kept) if f["t"] <= t0) if any(f["t"] <= t0 for f in kept) else 0
kept = kept[first:]
end = kept[-1]["t"] + 0.5
lines = []
for i, f in enumerate(kept):
    start = max(f["t"], t0)
    stop = kept[i + 1]["t"] if i + 1 < len(kept) else end
    if stop <= start:
        continue
    lines.append(f"file '{(out / 'frames' / f['file']).as_posix()}'\nduration {stop - start:.4f}\n")
lines.append(f"file '{(out / 'frames' / kept[-1]['file']).as_posix()}'\n")
(out / "concat.txt").write_text("".join(lines))
duration = end - t0
print(f"video {duration:.1f}s from {len(kept)} frames ({len(kept) / duration:.1f} fps captured)")
(out / "video.json").write_text(json.dumps({"t0": t0, "fps": len(kept) / duration, "seconds": duration}))

subprocess.run(
    [
        "ffmpeg", "-loglevel", "error", "-y",
        "-f", "concat", "-safe", "0", "-i", str(out / "concat.txt"),
        "-ss", f"{a0:.3f}", "-i", str(wav),
        "-map", "0:v", "-map", "1:a",
        "-vf", f"fps={fps},format=yuv420p",
        "-c:v", "libx264", "-preset", "medium", "-crf", "20",
        "-c:a", "aac", "-b:a", "192k",
        "-t", f"{duration:.3f}",
        "-movflags", "+faststart",
        str(dest),
    ],
    check=True,
)
print(f"wrote {dest}")

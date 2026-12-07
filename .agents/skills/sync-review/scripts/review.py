# Usage: python review.py <takeDir> <chart.json> <video.mp4> <songDir> [lines per sheet]
#
# Watches a take recorded by record.mjs and muxed by process.py:
#
# 1. Display sync: each lyric word's light-up on the TV (take.json) against
#    when the chart says it starts, on the TV's own audio clock (what the
#    room hears). The TV lights a word at its start, so the gap should sit
#    near 0 with a spread of a frame or two (50 ms at 20 fps); a steady gap
#    is a clock bug, a wide one slow frames. Also printed: where the page
#    thought the song started against where the video's sound has it (found
#    by cross-correlating it with the backing and vocals), and whether the
#    TV's audio clock kept up with real time (if it lost time, the machine
#    was too busy and the take is no good).
# 2. Contact sheets: a still of every lyric line, 0.3 s into its first word,
#    captioned with the line and its chart time, written to
#    <takeDir>/sheet-NN.jpg. Read them to see the wipe against the line.
#
# <chart.json> is what the TV sang from: GET /karaoke/<videoId>/chart.
import json
import subprocess
import sys
from pathlib import Path

import numpy as np

RATE = 8000


def pcm(src, start=None, seconds=None):
    """Mono audio at RATE Hz, from `start` for `seconds`."""
    cut = ([] if start is None else ["-ss", f"{start:.3f}"]) + ([] if seconds is None else ["-t", f"{seconds:.3f}"])
    raw = subprocess.run(
        ["ffmpeg", "-loglevel", "error", *cut, "-i", src, "-vn", "-ac", "1", "-ar", str(RATE), "-f", "f32le", "-"],
        capture_output=True, check=True,
    ).stdout
    return np.frombuffer(raw, dtype=np.float32)


def find(needle, haystack):
    """Where `needle` best lines up in `haystack`, in samples (FFT cross-correlation)."""
    n = len(needle) + len(haystack)
    size = 1 << (n - 1).bit_length()
    corr = np.fft.irfft(np.fft.rfft(haystack, size) * np.conj(np.fft.rfft(needle, size)), size)[: len(haystack) - len(needle)]
    return int(np.argmax(corr))

take_dir = Path(sys.argv[1])
chart = json.loads(Path(sys.argv[2]).read_text())
video = sys.argv[3]
song_dir = Path(sys.argv[4])
per_sheet = int(sys.argv[5]) if len(sys.argv) > 5 else 12
take = json.loads((take_dir / "take.json").read_text())
meta = json.loads((take_dir / "video.json").read_text())
words = [w for line in chart["lines"] for w in line["words"]]
zero = take.get("songZero")
if zero is None:
    sys.exit("take.json has no song start: the song never played while recording")

# Where the page's clock puts song time 0, in video time.
page_zero = (zero["timeOrigin"] + zero["perf"]) / 1000 - meta["t0"]
# Where the soundtrack has it: the song's first 25 s, backing and vocals as the TV plays them
# (`<songDir>` is the server's `karaoke/<videoId>/`), found in the video's audio within 3 s of
# where the page put it. Backing tracks loop, so a probe from mid-song, or a wider search,
# can land a bar or a chorus off.
probe_at, probe_len, reach = 0.0, 25.0, 3.0
probe = pcm(str(song_dir / "instrumental.m4a"), probe_at, probe_len) + pcm(str(song_dir / "vocals.m4a"), probe_at, probe_len)
search_from = max(0.0, page_zero + probe_at - reach)
heard = pcm(video, search_from, probe_len + 2 * reach)
sound_zero = search_from + find(probe, heard) / RATE - probe_at
print(f"song starts at {sound_zero:.3f}s in the video's sound; the page's clock says {page_zero:.3f}s "
      f"({1000 * (page_zero - sound_zero):+.0f} ms)")

# The TV's audio clock against the page's: under too much CPU load the audio
# thread falls behind (underruns), the backing slows, the simulated singer
# (on its own clock) runs ahead, and the take is no good.
clock = take.get("clock") or []
if len(clock) >= 2:
    first, last = clock[1], clock[-1]
    lost = (last["perf"] - first["perf"]) - 1000 * (last["currentTime"] - first["currentTime"])
    print(f"audio clock lost {lost:.0f} ms over {(last['perf'] - first['perf']) / 1000:.0f} s"
          + ("  <-- the machine was too busy: underruns. Retake when it's quieter." if lost > 100 else ""))

# 1. Display sync: on the TV's own audio clock when it was logged (as the TV
# reads it, getOutputTimestamp), else on the soundtrack's.
perf_to_video = lambda perf: (zero["timeOrigin"] + perf) / 1000 - meta["t0"]
if len(clock) >= 2 and "contextTime" in zero:
    stamp_perf = np.array([c["stampPerf"] for c in clock])
    stamp_ctx = np.array([c["stampContext"] for c in clock])
    song_at = lambda perf: float(np.interp(perf, stamp_perf, stamp_ctx)) - zero["contextTime"]
    print("display sync on the TV's audio clock")
else:
    song_at = lambda perf: perf_to_video(perf) - sound_zero
    print("display sync on the video's sound")
gaps = []
for event in take["words"]:
    i = event["index"]
    if 0 <= i < len(words):
        shown = song_at(event["perf"])
        gaps.append((shown - words[i]["startSeconds"], i, shown))
gaps.sort()
if gaps:
    values = [g for g, _, _ in gaps]
    pick = lambda q: values[min(len(values) - 1, int(q * len(values)))]
    print(f"display sync over {len(values)} of {len(words)} words: median {1000 * pick(0.5):+.0f} ms, "
          f"p10 {1000 * pick(0.1):+.0f} ms, p90 {1000 * pick(0.9):+.0f} ms")
    worst = sorted(gaps, key=lambda g: -abs(g[0]))[:5]
    for gap, i, shown in worst:
        print(f"  {words[i]['text']!r}: chart {words[i]['startSeconds']:.2f}s, lit at {shown:.2f}s ({1000 * gap:+.0f} ms)")
    missing = len(words) - len({i for _, i, _ in gaps})
    if missing:
        print(f"  {missing} words never lit up as 'now' (too short to see a frame of, or skipped)")
else:
    print("display sync: no words lit up while recording")

# 2. Contact sheets. Song time s is at video time sound_zero + s.
offset = sound_zero
stills = []
for n, line in enumerate(chart["lines"]):
    at = line["words"][0]["startSeconds"] + 0.3
    t = at + offset
    if not 0 <= t < meta["seconds"]:
        continue
    out = take_dir / f"still-{n:03d}.jpg"
    text = " ".join(w["text"] for w in line["words"])[:70].replace("'", "’").replace(":", "\\:")
    subprocess.run(
        ["ffmpeg", "-loglevel", "error", "-y", "-ss", f"{t:.3f}", "-i", video, "-frames:v", "1",
         "-vf", f"scale=640:-2,drawbox=y=ih-34:w=iw:h=34:color=black@0.75:t=fill,"
                f"drawtext=text='{at - 0.3:.2f}s  {text}':x=8:y=h-26:fontsize=16:fontcolor=white",
         str(out)],
        check=True,
    )
    stills.append(out)
for k in range(0, len(stills), per_sheet):
    group = stills[k : k + per_sheet]
    sheet = take_dir / f"sheet-{k // per_sheet:02d}.jpg"
    inputs = sum((["-i", str(p)] for p in group), [])
    cols = 3
    layout = "|".join(f"{(i % cols) * 640}_{(i // cols) * 360}" for i in range(len(group)))
    subprocess.run(
        ["ffmpeg", "-loglevel", "error", "-y", *inputs, "-filter_complex",
         "".join(f"[{i}:v]scale=640:360[s{i}];" for i in range(len(group)))
         + "".join(f"[s{i}]" for i in range(len(group)))
         + f"xstack=inputs={len(group)}:layout={layout}:fill=black" if len(group) > 1 else "[0:v]scale=640:360",
         "-frames:v", "1", str(sheet)],
        check=True,
    )
    print(f"sheet {sheet}")
for p in stills:
    p.unlink()

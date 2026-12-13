"""SwiftF0's voicing confidence and its pitch for every frame, for songs already prepared.

The server keeps only the frames SwiftF0 is at least half sure of
(`swiftF0.ts`). This hears a song's kept vocals again, exactly as the server
does, and keeps what it throws away beside them, as `confidence.npz`
(`confidence`, and `midi` for every frame), for the feature ablation.

    python scripts/notes/swiftf0_confidence.py <models>/swift-f0.onnx <data>/karaoke [<id>…]
"""

import json
import os
import subprocess
import sys

import numpy as np
import onnxruntime as ort

HOP, WINDOW, LEFT, AHEAD = 256, 1875, 11, 10


def hear(session, vocals):
    raw = subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-t", "900", "-i", vocals, "-f", "f32le", "-ac", "2",
                          "-ar", "16000", "-"], check=True, capture_output=True).stdout
    stereo = np.frombuffer(raw[:len(raw) // 8 * 8], dtype=np.float32).reshape(-1, 2)
    audio = (0.5 * (stereo[:, 0] + stereo[:, 1])).astype(np.float32)
    frames = max(1, len(audio) // HOP)
    hz = np.zeros(frames, dtype=np.float64)
    confidence = np.zeros(frames, dtype=np.float32)
    for start in range(0, frames, WINDOW):
        end = min(start + WINDOW, frames)
        left = max(0, start - LEFT)
        to = min(len(audio), (end + AHEAD) * HOP) if end < frames else len(audio)
        pitch, conf = session.run(["pitch", "confidence"], {
            "audio": audio[None, left * HOP:to], "fmin": np.array(65, dtype=np.float32), "fmax": np.array(1100, dtype=np.float32)})
        pitch, conf = np.ravel(pitch), np.ravel(conf)
        count = min(end - start, len(pitch) - (start - left))
        hz[start:start + count] = pitch[start - left:start - left + count]
        confidence[start:start + count] = conf[start - left:start - left + count]
    midi = np.where(hz > 0, 69 + 12 * np.log2(np.maximum(hz, 1e-6) / 440), np.nan).astype(np.float32)
    return midi, confidence


def main():
    model, root, *only = sys.argv[1:]
    options = ort.SessionOptions()
    options.intra_op_num_threads = 4
    session = ort.InferenceSession(model, options, providers=["CPUExecutionProvider"])
    for song in only or sorted(os.listdir(root)):
        song_dir = os.path.join(root, song)
        out = os.path.join(song_dir, "confidence.npz")
        if not os.path.exists(os.path.join(song_dir, "pitch.json")) or (not only and os.path.exists(out)):
            continue
        midi, confidence = hear(session, os.path.join(song_dir, "vocals.m4a"))
        kept = json.load(open(os.path.join(song_dir, "pitch.json")))["cents"]
        n = min(len(kept), len(midi))
        was = np.array([np.nan if c is None else c / 100 for c in kept[:n]])
        voiced = ~np.isnan(was)
        same = np.abs(was[voiced] - midi[:n][voiced]) < 0.02
        agree = (confidence[:n] >= 0.5) == voiced
        print(f"{song}: {len(midi)} frames ({len(kept)} kept), pitch the same on {same.mean():.3f} of the kept frames, "
              f"voicing on {agree.mean():.3f}", flush=True)
        np.savez_compressed(out, midi=midi, confidence=confidence)


if __name__ == "__main__":
    main()

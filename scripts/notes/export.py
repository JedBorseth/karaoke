"""Exports a trained note model (`train.py`'s `model.pt`) to ONNX, and checks it.

    python scripts/notes/export.py <run>/model.pt apps/server/models/notes-1.onnx \
        [--fixture apps/server/test/fixtures/noteModel.json]

- **Input**: `features`, `[1, frames, F]` (`float32`): each pitch frame's
  features, as `notes_data.song_features` and `noteModel.ts` compute them.
- **Output**: `heard`, `[1, frames, 3]`: how likely a note starts in the
  frame, how likely one is sounding, and how far the note's pitch sits above
  the frame's own, in semitones.

The export is run through ONNX Runtime on noise of two lengths and held up
against PyTorch (max abs diff under 1e-3). `--fixture` writes a small made-up
song with the features, the model's answers and the notes the Python side
gets from it, for `apps/server/test/noteModel.test.ts` to hold the
TypeScript up against.
"""

import argparse
import hashlib
import json
import os

import numpy as np
import onnx
import onnxruntime as ort
import torch

from notes_data import LABELS, decode, song_features
from train import NoteNet, columns_for


class Heard(torch.nn.Module):
    def __init__(self, net):
        super().__init__()
        self.net = net

    def forward(self, features):
        out = self.net(features)
        return torch.cat([torch.sigmoid(out[..., :2]), out[..., 2:]], dim=-1)


def made_up_song(seed=7, frames=320):
    """A few sung notes with rests between, and letters to go with them: deterministic."""
    rng = np.random.default_rng(seed)
    rate = 62.5
    midi = np.full(frames, np.nan, dtype=np.float32)
    rms = np.full(frames, 0.002, dtype=np.float32)
    letter_frames = int(frames * 50 / rate)
    log_probs = np.full((letter_frames, len(LABELS)), -8.0, dtype=np.float32)
    log_probs[:, 0] = -0.125
    t = 20
    pitch = 60.0
    while t < frames - 60:
        length = int(rng.integers(8, 40))
        pitch += float(rng.integers(-4, 5))
        for k in range(length):
            scoop = -1.5 * np.exp(-k / 3)
            midi[t + k] = pitch + scoop + 0.15 * np.sin(k / 2)
            rms[t + k] = 0.08 + 0.02 * np.sin(k / 5)
        at = int(t * 50 / rate)
        log_probs[at:at + 2, 0] = -4.0
        log_probs[at, int(rng.integers(2, len(LABELS)))] = -0.25
        log_probs[at + 1, 4] = -0.5
        t += length + (int(rng.integers(0, 3)) if rng.random() < 0.6 else int(rng.integers(10, 30)))
    # As the files keep them: cents, millionths, eighths of a nat.
    midi = np.where(np.isnan(midi), np.nan, np.round(midi * 100) / 100).astype(np.float32)
    rms = (np.round(rms * 1e6) / 1e6).astype(np.float32)
    log_probs = -np.minimum(255, np.round(-log_probs * 8)) / 8
    return rate, midi, rms, 50.0, log_probs.astype(np.float32)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("checkpoint")
    parser.add_argument("out")
    parser.add_argument("--fixture")
    args = parser.parse_args()

    kept = torch.load(args.checkpoint, map_location="cpu", weights_only=False)
    groups = kept["groups"]
    width = kept["state"]["front.0.weight"].shape[1]
    net = NoteNet(width, kept["hidden"], kept["layers"])
    net.load_state_dict(kept["state"])
    model = Heard(net).eval()

    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    example = torch.randn(1, 300, width)
    torch.onnx.export(model, (example,), args.out, input_names=["features"], output_names=["heard"],
                      dynamic_axes={"features": {1: "frames"}, "heard": {1: "frames"}}, opset_version=17,
                      dynamo=False)
    onnx.checker.check_model(onnx.load(args.out))
    session = ort.InferenceSession(args.out, providers=["CPUExecutionProvider"])
    worst = 0.0
    for frames in (97, 4000):
        noise = torch.randn(1, frames, width, generator=torch.Generator().manual_seed(frames))
        with torch.no_grad():
            want = model(noise).numpy()
        got = session.run(["heard"], {"features": noise.numpy()})[0]
        worst = max(worst, float(np.abs(want - got).max()))
    if worst >= 1e-3:
        raise SystemExit(f"ONNX Runtime is {worst:.2e} from PyTorch")
    data = open(args.out, "rb").read()
    print(f"{args.out}: {len(data)} bytes, sha256 {hashlib.sha256(data).hexdigest()}, "
          f"{sum(p.numel() for p in net.parameters())} parameters, max abs diff {worst:.1e}, features {groups}")

    if args.fixture:
        rate, midi, rms, letters_rate, log_probs = made_up_song()
        features, names = song_features(rate, midi, rms, letters_rate, log_probs, [])
        features = features[:, columns_for(names, groups)]
        heard = session.run(["heard"], {"features": features[None]})[0][0]
        # The notes are read off the answers as the fixture keeps them, so the TypeScript reads the same numbers.
        heard = np.round(heard, 4)
        notes = decode(heard[:, 0], heard[:, 1], rate, midi, above=heard[:, 2], **kept.get("decoding", {}))
        os.makedirs(os.path.dirname(os.path.abspath(args.fixture)), exist_ok=True)
        json.dump({
            "frameRate": rate,
            "cents": [None if np.isnan(m) else int(round(float(m) * 100)) for m in midi],
            "rms": [int(round(float(r) * 1e6)) for r in rms],
            "lettersFrameRate": letters_rate,
            "letterSteps": [[int(round(-float(v) * 8)) for v in row] for row in log_probs],
            "features": [[round(float(v), 4) for v in row] for row in features],
            "heard": [[round(float(v), 4) for v in row] for row in heard],
            "notes": [[round(float(v), 4) for v in note] for note in notes],
        }, open(args.fixture, "w"), separators=(",", ":"))
        print(f"{args.fixture}: {len(notes)} notes from {len(midi)} frames")


if __name__ == "__main__":
    main()

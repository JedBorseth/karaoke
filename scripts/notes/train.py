"""Trains the note model: per frame, does a note start here, and is one sounding?

    python scripts/notes/train.py --data $W/data --train $W/train \
        --bench-data ~/.cache/karaoke-eval/data --bench $W/eval --out $W/runs/first

See `README.md` beside this file. The model is a small bidirectional GRU
over the song's own features (`notes_data.song_features`); it is trained on
hand-made charts lined up with our copy of each song, and judged as
`chart-vs-human.ts` judges the rules' notes.
"""

import argparse
import hashlib
import json
import os
import random
import time

import numpy as np
import torch
from torch import nn

from notes_data import FEATURE_GROUPS, Song, decode, score

DEVICE = torch.device("cuda" if torch.cuda.is_available() else "cpu")

# The bench songs nobody looks at until the end.
BENCH_HELD_OUT = {"J7p4bzqLvCw", "YBdyc1WDlBQ", "YkLLcIKhJ64"}


class NoteNet(nn.Module):
    def __init__(self, features, hidden=64, layers=2, dropout=0.1):
        super().__init__()
        self.front = nn.Sequential(nn.Conv1d(features, hidden, 5, padding=2), nn.ReLU(), nn.Dropout(dropout))
        self.gru = nn.GRU(hidden, hidden, num_layers=layers, batch_first=True, bidirectional=True,
                          dropout=dropout if layers > 1 else 0)
        self.head = nn.Linear(2 * hidden, 3)

    def forward(self, x):  # [batch, frames, features] -> [batch, frames, 3]: onset and active logits, and the note's pitch above the frame's in semitones
        y = self.front(x.transpose(1, 2)).transpose(1, 2)
        y, _ = self.gru(y)
        return self.head(y)


def usable(song, min_agreement=0.6):
    """Whether the hand-made chart lines up with our copy of the song well enough to learn from."""
    if len(song.chart_notes) < 50:
        return False, "few notes"
    if song.agree < min_agreement:
        return False, f"agreement {song.agree:.2f}"
    if song.dropped > 0.2 * len(song.chart_notes):
        return False, f"{song.dropped} notes have no place in our copy"
    unpitched = sum(end - start for start, end in song.chart_unpitched)
    pitched = sum(end - start for start, end, _ in song.chart_notes)
    if unpitched > 0.3 * pitched:
        return False, "mostly rap"
    return True, f"agreement {song.agree:.2f}"


def load_songs(data_dir, eval_dir, ids=None, check=True, log=None):
    songs = []
    for song_id in sorted(ids if ids is not None else os.listdir(eval_dir)):
        here = os.path.join(eval_dir, song_id)
        if not all(os.path.exists(os.path.join(here, name)) for name in ("ultrastar.txt", "fit2.json", "ours.json")):
            continue
        try:
            song = Song(data_dir, eval_dir, song_id)
        except Exception as error:  # noqa: BLE001
            if log:
                log(f"{song_id}: unreadable ({error})")
            continue
        ok, why = usable(song) if check else (True, "")
        if log:
            log(f"{song_id}: {'use' if ok else 'skip'} ({why})")
        if ok:
            songs.append(song)
    return songs


def columns_for(names, groups):
    wanted = [name for group in groups for name in FEATURE_GROUPS[group]]
    return [names.index(name) for name in wanted if name in names]


class Examples:
    def __init__(self, songs, groups, sigma_frames=1.5):
        self.items = []
        for song in songs:
            features, names = song.features()
            onset, active, note_pitch, weight = song.labels(sigma_frames)
            cols = columns_for(names, groups)
            # The note's pitch above what the frame holds, octaves aside (a chart may sit an octave off the singer).
            above = ((note_pitch - song.midi + 6) % 12) - 6
            known = ~np.isnan(above) & (np.abs(np.nan_to_num(above)) <= 4) & (weight > 0)
            target = np.stack([onset, active, np.where(known, np.nan_to_num(above), 0), known.astype(np.float32)], 1)
            self.items.append((torch.from_numpy(features[:, cols]).to(DEVICE),
                               torch.from_numpy(target.astype(np.float32)).to(DEVICE),
                               torch.from_numpy(weight).to(DEVICE)))
        self.width = self.items[0][0].shape[1] if self.items else 0

    def batches(self, window, batch_size, rng):
        starts = []
        for i, (x, _y, _w) in enumerate(self.items):
            offset = rng.randrange(window)
            for a in range(-offset, len(x), window):
                starts.append((i, max(0, a)))
        rng.shuffle(starts)
        for b in range(0, len(starts), batch_size):
            xs, ys, ws = [], [], []
            for i, a in starts[b:b + batch_size]:
                x, y, w = self.items[i]
                x, y, w = x[a:a + window], y[a:a + window], w[a:a + window]
                pad = window - len(x)
                if pad > 0:
                    x = torch.cat([x, torch.zeros(pad, x.shape[1], device=DEVICE)])
                    y = torch.cat([y, torch.zeros(pad, 4, device=DEVICE)])
                    w = torch.cat([w, torch.zeros(pad, device=DEVICE)])
                xs.append(x)
                ys.append(y)
                ws.append(w)
            yield torch.stack(xs), torch.stack(ys), torch.stack(ws)


def train_model(songs, groups, epochs=40, hidden=64, layers=2, window=1500, batch_size=16, lr=3e-3, seed=0,
                onset_weight=4.0, sigma_frames=2.0, pitch_weight=1.0, log=None):
    torch.manual_seed(seed)
    rng = random.Random(seed)
    examples = Examples(songs, groups, sigma_frames)
    model = NoteNet(examples.width, hidden, layers).to(DEVICE)
    optimiser = torch.optim.AdamW(model.parameters(), lr=lr, weight_decay=1e-4)
    steps = epochs * sum(1 for _ in examples.batches(window, batch_size, random.Random(0)))
    step = 0
    positive = torch.tensor([onset_weight, 1.0], device=DEVICE)
    for epoch in range(epochs):
        model.train()
        total, count = 0.0, 0
        for x, y, w in examples.batches(window, batch_size, rng):
            logits = model(x)
            loss = nn.functional.binary_cross_entropy_with_logits(logits[..., :2], y[..., :2], reduction="none")
            # Frames near an onset weigh more: they are few.
            loss = loss * (1 + (positive - 1) * y[..., :2]) * w[..., None]
            loss = loss.sum() / w.sum().clamp(min=1)
            known = y[..., 3]
            pitch = nn.functional.smooth_l1_loss(logits[..., 2], y[..., 2], reduction="none", beta=0.5)
            loss = loss + pitch_weight * (pitch * known).sum() / known.sum().clamp(min=1)
            optimiser.zero_grad()
            loss.backward()
            nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            # A short warm-up, then a cosine down to a twentieth.
            done = min(1.0, step / max(1, steps))
            rate = lr * (min(1.0, (step + 1) / 30) * (0.05 + 0.95 * 0.5 * (1 + np.cos(np.pi * done))))
            for group in optimiser.param_groups:
                group["lr"] = rate
            optimiser.step()
            step += 1
            total += loss.item()
            count += 1
        if log and (epoch % 5 == 4 or epoch == epochs - 1):
            log(f"epoch {epoch + 1}: loss {total / max(1, count):.4f}")
    model.eval()
    return model


def predict(model, song, groups):
    features, names = song.features()
    with torch.no_grad():
        logits = model(torch.from_numpy(features[:, columns_for(names, groups)])[None].to(DEVICE))[0]
    return torch.cat([torch.sigmoid(logits[:, :2]), logits[:, 2:]], 1).cpu().numpy()


def evaluate(model, songs, groups, **decoding):
    rows = {}
    for song in songs:
        probs = predict(model, song, groups)
        notes = decode(probs[:, 0], probs[:, 1], song.rate, song.midi, above=probs[:, 2], **decoding)
        rows[song.id] = song.score(notes)
    return rows


def mean(rows, key="F1"):
    values = [row[key] for row in rows.values() if row is not None]
    return float(np.mean(values)) if values else float("nan")


def artist_of(song):
    name = song.header.get("ARTIST", song.id).lower()
    for mark in (" feat", " ft.", " & ", ", ", " x ", " and ", " with "):
        name = name.split(mark)[0]
    return name.strip()


def split_by_artist(songs, share=0.2):
    """Train and validation songs, no artist in both: an artist's side never changes as songs are added."""
    def held(song):
        digest = hashlib.sha256(artist_of(song).encode()).digest()
        return int.from_bytes(digest[:4], "big") / 2 ** 32 < share
    return [s for s in songs if not held(s)], [s for s in songs if held(s)]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--data", required=True)
    parser.add_argument("--train", required=True)
    parser.add_argument("--bench-data", required=True)
    parser.add_argument("--bench", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--groups", default="pitch,level,letters")
    parser.add_argument("--epochs", type=int, default=40)
    parser.add_argument("--hidden", type=int, default=64)
    parser.add_argument("--layers", type=int, default=2)
    parser.add_argument("--seed", type=int, default=0)
    parser.add_argument("--all", action="store_true", help="train on the validation songs too: for the model that ships, once nothing is left to choose")
    args = parser.parse_args()
    os.makedirs(args.out, exist_ok=True)
    groups = args.groups.split(",")

    def log(line):
        print(line, flush=True)

    songs = load_songs(args.data, args.train, log=log)
    bench = [s for s in load_songs(args.bench_data, args.bench, check=False) if s.id not in BENCH_HELD_OUT]
    train, val = split_by_artist(songs)
    if args.all:
        train, val = songs, []
    log(f"{len(train)} train songs, {len(val)} validation songs, {len(bench)} bench songs")
    started = time.time()
    model = train_model(train, groups, epochs=args.epochs, hidden=args.hidden, layers=args.layers, seed=args.seed, log=log)
    log(f"trained in {time.time() - started:.0f} s; {sum(p.numel() for p in model.parameters())} parameters")
    for name, held in (("validation", val), ("bench", bench)):
        if not held:
            continue
        rows = evaluate(model, held, groups)
        rules = {s.id: s.score(s.rule_notes) for s in held}
        log(f"{name}: model F1 {mean(rows):.1f} (P {mean(rows, 'P'):.1f} R {mean(rows, 'R'):.1f}), "
            f"rules F1 {mean(rules):.1f} (P {mean(rules, 'P'):.1f} R {mean(rules, 'R'):.1f})")
        for song in held:
            log(f"  {song.id}: {rows[song.id]['F1']:.1f} (rules {rules[song.id]['F1']:.1f})")
    torch.save({"state": model.state_dict(), "groups": groups, "hidden": args.hidden, "layers": args.layers,
                "train": [s.id for s in train], "val": [s.id for s in val]}, os.path.join(args.out, "model.pt"))
    json.dump({"groups": groups, "train": [s.id for s in train], "val": [s.id for s in val]},
              open(os.path.join(args.out, "run.json"), "w"))


if __name__ == "__main__":
    main()

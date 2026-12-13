"""The note model's experiments: feature ablation, learning curve, decoding sweep.

    python scripts/notes/experiments.py --data $W/data --train $W/train \
        --bench-data ~/.cache/karaoke-eval/data --bench $W/eval ablation|curve|decode|seeds

Every number is the mean F1 over songs, as `chart-vs-human.ts` counts it,
against charts lined up robustly (`notes_data.robust_fit`): over the
validation songs (a fifth of the artists, never trained on) and over the
eight bench songs that may be looked at.
"""

import argparse
import random
import sys

import numpy as np

from notes_data import decode, score
from train import BENCH_HELD_OUT, evaluate, load_songs, mean, predict, split_by_artist, train_model


def report(name, model, groups, val, bench, **decoding):
    v = evaluate(model, val, groups, **decoding)
    b = evaluate(model, bench, groups, **decoding)
    print(f"{name:34s} val F1 {mean(v):5.1f} P {mean(v, 'P'):5.1f} R {mean(v, 'R'):5.1f} | "
          f"bench F1 {mean(b):5.1f} P {mean(b, 'P'):5.1f} R {mean(b, 'R'):5.1f}", flush=True)
    return mean(v), mean(b)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--data", required=True)
    parser.add_argument("--train", required=True)
    parser.add_argument("--bench-data", required=True)
    parser.add_argument("--bench", required=True)
    parser.add_argument("--epochs", type=int, default=40)
    parser.add_argument("--seeds", type=int, default=2)
    parser.add_argument("what", choices=["ablation", "curve", "decode", "sizes", "rules"])
    args = parser.parse_args()

    songs = load_songs(args.data, args.train)
    bench = [s for s in load_songs(args.bench_data, args.bench, check=False) if s.id not in BENCH_HELD_OUT]
    train, val = split_by_artist(songs)
    print(f"{len(train)} train songs, {len(val)} validation songs, {len(bench)} bench songs", flush=True)
    rules_val = {s.id: s.score(s.rule_notes) for s in val}
    rules_bench = {s.id: s.score(s.rule_notes) for s in bench}
    print(f"{'rules':34s} val F1 {mean(rules_val):5.1f} P {mean(rules_val, 'P'):5.1f} R {mean(rules_val, 'R'):5.1f} | "
          f"bench F1 {mean(rules_bench):5.1f} P {mean(rules_bench, 'P'):5.1f} R {mean(rules_bench, 'R'):5.1f}", flush=True)
    full = ["pitch", "level", "letters"]

    if args.what == "ablation":
        sets = [["pitch"], ["pitch", "level"], full, [*full, "words"],
                ["pitch", "level", "letters29"], [*full, "letters29"]]
        if all(s.conf is not None for s in songs + bench):
            sets += [["pitch", "level", "conf"], ["pitch", "level", "letters", "conf"],
                     ["pitch", "level", "letters", "letters29", "conf"]]
        for groups in sets:
            scores = []
            for seed in range(args.seeds):
                model = train_model(train, groups, epochs=args.epochs, seed=seed)
                scores.append(report("+".join(groups) + f" #{seed}", model, groups, val, bench))
            print(f"{'+'.join(groups):34s} mean val {np.mean([s[0] for s in scores]):.1f} bench {np.mean([s[1] for s in scores]):.1f}", flush=True)
    elif args.what == "curve":
        order = list(train)
        random.Random(0).shuffle(order)
        counts = [n for n in (5, 10, 20, 40, 80, 160, 320) if n < len(order)] + [len(order)]
        for count in counts:
            scores = []
            for seed in range(args.seeds):
                model = train_model(order[:count], full, epochs=max(args.epochs, int(args.epochs * 40 / count)) if count < 40 else args.epochs, seed=seed)
                scores.append(report(f"{count} songs #{seed}", model, full, val, bench))
            print(f"{count:4d} songs: mean val {np.mean([s[0] for s in scores]):.1f} bench {np.mean([s[1] for s in scores]):.1f}", flush=True)
    elif args.what == "sizes":
        for name, options in (("64 x 2", {}), ("96 x 2", {"hidden": 96}), ("128 x 2", {"hidden": 128}), ("64 x 3", {"layers": 3}),
                              ("64 x 2, onsets 1.2 frames wide", {"sigma_frames": 1.2}),
                              ("64 x 2, 60 epochs", {"epochs": int(args.epochs * 1.5)})):
            scores = []
            for seed in range(args.seeds):
                model = train_model(train, full, **{"epochs": args.epochs, "seed": seed, **options})
                scores.append(report(f"{name} #{seed}", model, full, val, bench))
            print(f"{name:34s} mean val {np.mean([s[0] for s in scores]):.1f} bench {np.mean([s[1] for s in scores]):.1f}", flush=True)
    elif args.what == "decode":
        model = train_model(train, full, epochs=args.epochs, seed=0)
        cache = {s.id: predict(model, s, full) for s in val}
        for onset in (0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.6):
            for active in (0.3, 0.5):
                for min_seconds in (0.04, 0.06, 0.09):
                    rows = {}
                    for s in val:
                        p = cache[s.id]
                        notes = decode(p[:, 0], p[:, 1], s.rate, s.midi, onset_threshold=onset, active_threshold=active, min_seconds=min_seconds)
                        rows[s.id] = s.score(notes)
                    print(f"onset {onset} active {active} min {min_seconds}: val F1 {mean(rows):.1f} P {mean(rows, 'P'):.1f} R {mean(rows, 'R'):.1f} "
                          f"covered {mean(rows, 'covered'):.1f} pitch {mean(rows, 'pitch'):.1f} extra {mean(rows, 'extra'):.1f}", flush=True)


if __name__ == "__main__":
    sys.exit(main())

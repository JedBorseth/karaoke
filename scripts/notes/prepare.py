"""Prepares training songs for the note model on a karaoke server of your own.

Picks hand-made UltraStar charts from the allkaraoke index (English, one
singer, an ordinary length, never a held-out song or artist), queues each
chart's video on the server (which downloads it, separates the vocals,
tracks the pitch, hears the letters and fetches the lyrics), and lays the
result out as `chart-vs-human.ts` reads it:

    <out>/<trackId>/ultrastar.txt, lyrics.json, NAME

with `<data>/karaoke/<trackId>/pitch.json, letters.json, vocals.m4a` beside
it in the server's data dir. `<out>/songs.tsv` lists what was prepared.

    python3 -I scripts/notes/prepare.py --server http://localhost:3427 \
        --data $W/data --out $W/train --index $W/charts/index.json --count 60

Standard library only. The charts carry lyrics and no license: keep `<out>`
out of the repository.
"""

import argparse
import json
import os
import random
import re
import sys
import time
import urllib.error
import urllib.request

RAW = "https://raw.githubusercontent.com/Asvarox/allkaraoke/HEAD/public/songs/"

# The parent's hidden test set and the bench's validation songs: never
# trained on, and neither is anything else by their artists.
HELD_OUT_ARTISTS = [
    "a-ha", "amy winehouse", "mark ronson", "whitney houston", "neil diamond", "dua lipa",
    "the killers", "journey", "the weeknd", "abba", "adele", "backstreet boys", "oasis",
    "billie eilish", "bon jovi", "taylor swift", "radiohead",
]
HELD_OUT_TITLES = [
    "take on me", "valerie", "i wanna dance with somebody", "sweet caroline", "don't start now",
    "mr. brightside", "don't stop believin", "blinding lights", "dancing queen", "rolling in the deep",
    "i want it that way", "wonderwall", "bad guy", "livin' on a prayer", "shake it off", "creep",
]


def plain(text):
    return re.sub(r"[^a-z0-9]+", " ", text.lower().replace("’", "'").replace("'", "")).strip()


def held_out(song):
    artist = plain(song.get("artist", ""))
    title = plain(song.get("title", ""))
    return any(plain(a) in artist for a in HELD_OUT_ARTISTS) or any(plain(t) in title for t in HELD_OUT_TITLES)


def candidates(index, seed):
    """The charts worth preparing, one an artist, in an order fixed by `seed`."""
    songs = [
        song for song in index
        if song.get("language") == ["English"]
        and song.get("tracksCount", 1) == 1
        and isinstance(song.get("video"), str) and len(song["video"]) == 11
        and 120 <= (song.get("duration") or 0) <= 360
        and not held_out(song)
    ]
    random.Random(seed).shuffle(songs)
    seen = set()
    first, rest = [], []
    for song in songs:
        artist = plain(song["artist"])
        (rest if artist in seen else first).append(song)
        seen.add(artist)
    return first + rest


def call(url, payload=None, method=None, timeout=120):
    data = None if payload is None else json.dumps(payload).encode()
    request = urllib.request.Request(url, data=data, method=method, headers={"content-type": "application/json"})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        body = response.read()
    return json.loads(body) if body.strip() else None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--server", required=True)
    parser.add_argument("--data", required=True, help="the server's KARAOKE_DATA_DIR")
    parser.add_argument("--out", required=True)
    parser.add_argument("--index", required=True, help="allkaraoke's public/songs/index.json")
    parser.add_argument("--count", type=int, default=60, help="prepared songs wanted in all")
    parser.add_argument("--seed", type=int, default=1)
    parser.add_argument("--ahead", type=int, default=3, help="songs queued at once")
    parser.add_argument("--wait", type=int, default=900, help="seconds a song may take")
    args = parser.parse_args()

    os.makedirs(args.out, exist_ok=True)
    listing = os.path.join(args.out, "songs.tsv")
    failures = os.path.join(args.out, "failed.tsv")
    done = {}
    for file in (listing, failures):
        if os.path.exists(file):
            for line in open(file, encoding="utf8"):
                parts = line.rstrip("\n").split("\t")
                done[parts[0]] = parts
    prepared = sum(1 for line in open(listing, encoding="utf8")) if os.path.exists(listing) else 0
    todo = [song for song in candidates(json.load(open(args.index, encoding="utf8")), args.seed) if song["id"] not in done]

    waiting = []  # (song, entry, track id, queued at)

    def note(file, *fields):
        with open(file, "a", encoding="utf8") as out:
            out.write("\t".join(str(field) for field in fields) + "\n")

    def finish(song, entry, track, ok, why=""):
        try:
            call(f"{args.server}/queue/{entry}", method="DELETE")
        except Exception:  # noqa: BLE001 - the entry may be gone already
            pass
        if ok:
            note(listing, song["id"], song["video"], track, song["artist"], song["title"])
        else:
            note(failures, song["id"], song["video"], track, why)
        print(("ok   " if ok else "FAIL ") + f"{song['id']} {track} {why}", flush=True)

    while prepared < args.count and (todo or waiting):
        while todo and len(waiting) < args.ahead and prepared + len(waiting) < args.count:
            song = todo.pop(0)
            try:
                chart = urllib.request.urlopen(RAW + song["id"] + ".txt", timeout=60).read().decode("utf8", "replace")
                entry = call(f"{args.server}/queue", {"singer": "Train", "songId": song["video"]}, timeout=45)
            except Exception as error:  # noqa: BLE001
                note(failures, song["id"], song["video"], "", f"queue: {error}")
                print(f"FAIL {song['id']} queue: {error}", flush=True)
                continue
            track = entry["song"]["videoId"]
            name = os.path.join(args.out, track, "NAME")
            if os.path.exists(name) and open(name, encoding="utf8").read().strip() != song["id"]:
                finish(song, entry["id"], track, False, "another chart of a song already prepared")
                continue
            os.makedirs(os.path.join(args.out, track), exist_ok=True)
            open(os.path.join(args.out, track, "ultrastar.txt"), "w", encoding="utf8").write(chart)
            open(os.path.join(args.out, track, "NAME"), "w", encoding="utf8").write(song["id"] + "\n")
            waiting.append((song, entry["id"], track, time.time()))
        time.sleep(5)
        try:
            failed = {e["id"] for e in call(f"{args.server}/queue") if (e.get("prep") or {}).get("_tag") in ("Failed", "Unavailable")}
        except Exception:  # noqa: BLE001
            failed = set()
        for item in list(waiting):
            song, entry, track, since = item
            if entry in failed:
                waiting.remove(item)
                finish(song, entry, track, False, "the server could not prepare it")
                continue
            song_dir = os.path.join(args.data, "karaoke", track)
            ready = all(os.path.exists(os.path.join(song_dir, name)) for name in ("pitch.json", "letters.json", "vocals.m4a"))
            if ready:
                try:
                    lyrics = call(f"{args.server}/lyrics/{track}")
                except urllib.error.HTTPError as error:
                    lyrics = None if error.code == 404 else {}
                except Exception:  # noqa: BLE001
                    lyrics = {}
                if lyrics == {}:
                    continue  # the server was busy: ask again
                json.dump(lyrics if lyrics is not None else {"lines": []},
                          open(os.path.join(args.out, track, "lyrics.json"), "w", encoding="utf8"))
                waiting.remove(item)
                prepared += 1
                finish(song, entry, track, True)
            elif time.time() - since > args.wait:
                waiting.remove(item)
                finish(song, entry, track, False, "timed out")
    print(f"{prepared} songs prepared", file=sys.stderr)


if __name__ == "__main__":
    main()

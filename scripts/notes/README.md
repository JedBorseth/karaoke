# The note model

`apps/server/models/notes-1.onnx` charts a song's notes as a person would:
a small bidirectional GRU (two layers of 64, 130 k parameters, 524 kB) that
reads each 16 ms frame of the vocals' pitch track with what the alignment
model hears there, and answers how likely a note starts in the frame, how
likely one is sounding, and how far the note's pitch sits above the frame's
own. `apps/server/src/karaoke/noteModel.ts` computes its features and reads
the notes off its answers; `noteRunner.ts` runs it (about a second a song on
the CPU). It was trained on hand-made UltraStar charts lined up with our own
copies of the songs. This directory is how.

Nothing here is needed to run the server. The charts carry their songs'
lyrics and no license, so neither they nor anything prepared from them is in
the repository: only the list of the charts trained on (`songs.tsv`).

## From charts to a model

`$W` is a scratch directory with a few GB free.

1. **A server of your own**, with the models (`scripts/karaoke/README.md`)
   and no music videos:

   ```sh
   mkdir -p $W/data && ln -s <models dir> $W/data/models
   (cd apps/server && PORT=3427 KARAOKE_DATA_DIR=$W/data KARAOKE_MUSIC_VIDEOS=false \
     setsid nohup node src/main.ts > $W/server.log 2>&1 &)
   ```

2. **Songs.** `prepare.py` picks charts from
   [allkaraoke](https://github.com/Asvarox/allkaraoke)'s index (English, one
   singer, two to six minutes, one an artist first), queues each chart's
   video on the server (a minute or so a song on a GPU) and lays out
   `$W/train/<trackId>/` as `chart-vs-human.ts` reads it. It never takes a
   song of the bench (`HELD_OUT_TITLES`), nor anything else by those
   artists; it can be stopped and started again.

   ```sh
   curl -sL https://raw.githubusercontent.com/Asvarox/allkaraoke/HEAD/public/songs/index.json -o $W/index.json
   python3 -I scripts/notes/prepare.py --server http://localhost:3427 --data $W/data \
     --out $W/train --index $W/index.json --count 250
   ```

3. **Labels.** Each chart is lined up with our copy of its song by the
   scorer's own fit (`humanChart.ts`, beside `chart-vs-human.ts`: key,
   octave, edits, offset and drift), and the words are placed as the server
   places them:

   ```sh
   node apps/server/scripts/note-training-fit.ts $W/data $W/train     # fit2.json
   node apps/server/scripts/note-training-words.ts $W/data $W/train   # ours.json
   ```

   `train.py` leaves out a chart whose notes agree with the vocals' pitch
   on under 60% of their frames (another performance, or a fit that missed),
   one with a fifth of its notes in sections our copy lacks, and one that is
   mostly rap. Rap and freestyle notes have no pitch: the frames around them
   are not learned from either way.

4. **Training and export** (`scripts/train-note-model.sh` does both, on
   the CPU, with pinned versions). Training is slow on the CPU: an epoch
   of 30 songs took 54 s on 20 threads, so 40 epochs of 80 songs take about
   an hour and a half. The model in the repository was trained on a GPU (a
   GTX 1060, about a minute) with the same script's `train.py`, from a venv
   with `torch==2.4.1+cu118`, the last PyTorch for Pascal cards.

   ```sh
   KARAOKE_EXPORT_WORK_DIR=$W/export-work scripts/train-note-model.sh \
     $W/data $W/train <bench data dir> <bench dir>
   ```

   `train.py` holds a fifth of the artists back for validation and prints
   the F1 against them and against the bench's songs, beside the rules';
   `export.py` writes the ONNX file, checks it against PyTorch through ONNX
   Runtime, and makes the made-up song `apps/server/test/noteModel.test.ts`
   holds the TypeScript features and notes up against.

`experiments.py` has the feature ablation, the learning curve and the
decoding sweep; `swiftf0_confidence.py` recovers SwiftF0's voicing
confidence (which the server throws away) for the ablation.

## What it learns from

Per frame of the pitch track (62.5 a second), all relative to the song so
that key and loudness don't matter:

| Group   | Features                                                                                                                       |
| ------- | ------------------------------------------------------------------------------------------------------------------------------ |
| pitch   | voiced; semitones from the song's median; the change over 1, 2 and 4 frames; frames since the voice started and until it stops |
| level   | RMS against the song's loud frames (log); its change; whether it passes the rules' gate                                        |
| letters | the alignment model's blank, word gap, vowels and consonants at the frame's time; the blank's change                           |

Labels, from the fitted chart: a soft bump (σ two frames) at each note's
start; whether a note is sounding; and the note's pitch above the frame's
own, octaves aside (a chart may sit an octave from the singer). Charts are
quantised to a beat grid and their fit is good to a few tens of ms, which
is why the onset label is soft.

## Results

Scored with the yardstick's scorer (`humanChart.ts` and `chart-vs-human.ts`
of `notes/yardstick`, its v2 fits) on the eleven bench songs, with the
pitch tracks of `~/.cache/karaoke-swarm/segmentation/data`. The model was
trained on the 72 charts in `songs.tsv` (105 prepared; 33 left out, nearly
all for agreeing with the vocals on under 60% of their frames). Three bench
songs were never looked at until this table: Blinding Lights, Livin' on a
Prayer and Dancing Queen. "combined" is `notes/combined` (52d73ec), the
syllable-fitted segmentation; "combined + model" is the same code with this
model's notes in its note source (`notesOf`).

| song                                  | main F1 | main game F | model alone F1 | model alone game F | combined F1 | combined game F | combined + model F1 | combined + model game F |
| ------------------------------------- | ------- | ----------- | -------------- | ------------------ | ----------- | --------------- | ------------------- | ----------------------- |
| taylor-swift-shake-it-off             | 58.2    | 64.5        | 71.3           | 73.9               | 62.9        | 66.2            | 69.4                | 71.6                    |
| adele-rolling-in-the-deep             | 62.7    | 70.7        | 81.2           | 80.0               | 73.6        | 72.3            | 80.8                | 79.3                    |
| radiohead-creep                       | 71.4    | 86.0        | 74.7           | 89.6               | 75.7        | 87.4            | 77.0                | 87.7                    |
| backstreet-boys-i-want-it-that-way    | 59.9    | 71.3        | 59.6           | 73.9               | 60.6        | 71.8            | 59.3                | 73.6                    |
| billie-eilish-bad-guy                 | 56.4    | 55.2        | 63.6           | 55.0               | 65.4        | 59.1            | 63.2                | 53.3                    |
| oasis-wonderwall                      | 75.1    | 90.7        | 88.8           | 94.1               | 82.7        | 91.6            | 88.7                | 93.6                    |
| the-killers-mr-brightside             | 72.9    | 83.4        | 85.5           | 89.3               | 82.0        | 85.7            | 83.2                | 88.8                    |
| journey-dont-stop-believing           | 58.2    | 82.0        | 78.0           | 89.1               | 74.2        | 85.1            | 76.4                | 86.6                    |
| the-weeknd-blinding-lights (held out) | 69.1    | 79.7        | 80.8           | 83.6               | 77.7        | 82.2            | 83.1                | 84.2                    |
| bon-jovi-livin-on-a-prayer (held out) | 56.8    | 71.2        | 78.8           | 75.2               | 67.5        | 77.9            | 75.8                | 74.7                    |
| abba-dancing-queen (held out)         | 39.8    | 52.7        | 63.2           | 70.1               | 60.6        | 61.0            | 65.6                | 70.6                    |
| **mean, 8 tuned on**                  | 64.3    | 75.5        | 75.3           | 80.6               | 72.1        | 77.4            | 74.8                | 79.3                    |
| **mean, 3 held out**                  | 55.2    | 67.9        | 74.3           | 76.3               | 68.6        | 73.7            | 74.8                | 76.5                    |
| **mean, all 11**                      | 61.9    | 73.4        | 75.0           | 79.4               | 71.2        | 76.4            | 74.8                | 78.5                    |

| mean of all 11   | F1   | P    | R    | F1 oct | game F |
| ---------------- | ---- | ---- | ---- | ------ | ------ |
| main             | 61.9 | 58.4 | 66.5 | 62.6   | 73.4   |
| model alone      | 75.0 | 73.3 | 77.0 | 76.1   | 79.4   |
| combined         | 71.2 | 68.8 | 73.9 | 72.1   | 76.4   |
| combined + model | 74.8 | 74.3 | 75.3 | 75.8   | 78.5   |

The model alone gets its notes from the model and lines the words up on
them; it does not fit the notes to the words afterwards
(`fitNotesToWords` there costs 1.4 F1 on the eight songs), but it does
get the rules' octave-slip and stray clean-up (+0.5 F1).

### Learning curve

Validation F1 over 21 songs by artists never trained on, and the eight
bench songs, against the number of training songs (mean of two seeds;
smaller sets train for more epochs, so every point sees about as many
steps). The rules score 59.6 and 64.0.

| training songs | 5    | 10   | 20   | 40   | 51   |
| -------------- | ---- | ---- | ---- | ---- | ---- |
| validation F1  | 62.7 | 64.1 | 67.9 | 69.8 | 70.2 |
| bench F1 (8)   | 66.1 | 67.6 | 72.3 | 73.9 | 74.6 |

It is flattening: doubling from 20 to 40 songs gave about 2 points, the
next 11 about half a point. A few hundred songs might give one or two more.

### Feature ablation

Same split (51 training songs), two seeds each:

| features                              | validation F1 | bench F1 (8) |
| ------------------------------------- | ------------- | ------------ |
| pitch                                 | 61.8          | 66.0         |
| + level                               | 65.8          | 69.4         |
| + letters (**shipped**)               | 70.7          | 74.4         |
| + letters + word starts               | 70.5          | 74.9         |
| + all 29 letters instead of four sums | 70.4          | 74.2         |
| + letters + all 29 letters            | 70.3          | 74.5         |
| + level + SwiftF0 confidence          | 65.7          | 69.8         |
| + letters + confidence                | 70.9          | 74.2         |
| + letters + 29 letters + confidence   | 70.8          | 74.3         |

The alignment model's letters are worth about 5 points, loudness about 4;
the words' own starts, the full letter distribution and the tracker's
confidence add nothing beyond them. Model size did not matter either (on 26
songs: 64×2 70.8, 96×2 71.5, 128×2 70.7, 64×3 71.5 validation F1), nor did
averaging five seeds (+0.3).

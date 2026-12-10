---

name: sync-review
description: The feedback loop for lyric timing, the melody's notes and TV sync. Scores every chart's notes and words against hand-made UltraStar charts and its word timings against an independent hearing of the vocals (Whisper), records a real take on the TV headlessly, and reviews it (what the screen lit against what the video plays, plus contact sheets of every line). Use for any change to lyric alignment, pitch tracking, charts, the song clock or the TV's lyrics and notes (align.ts, chart.ts, swiftF0.ts, track.ts, LyricTiming, FollowSongClock, flatStage), when asked to demo, record or "watch" a song, or when someone says the lyrics are out of sync.
---

# Sync review

Two loops, one fast and one slow. Run the fast one on every change to how notes or words are timed; run the slow one before you ship, and whenever you need to see what a singer sees.

1. **Score the charts** (seconds): `apps/server/scripts/chart-vs-human.ts` charts each corpus song again with the code as it is now and holds its notes and words up against hand-made UltraStar charts; `apps/server/scripts/sync-score.ts` holds its words against Whisper's.
2. **Record and review a take** (about 5 minutes a song): the TV plays the song headlessly with the song's own vocals as the singer, and `review.py` checks what was on screen against what the video plays.

The scripts are in `scripts/` next to this file. Paths below: `$SKILL` is this directory, `$WORK` is a scratch directory of yours (your scratchpad), `$DATA` your own server data dir.

## Ground rules

- Other agents run karaoke servers on this machine too. **Never use port 3417 or someone else's data dir, and never `pkill -f "node src/main.ts"`**: it kills their servers. Run your own on another port (3419 here) with your own `$DATA`, and stop it by its PID: `kill $(ss -ltnp | grep ':3419 ' | grep -o 'pid=[0-9]*' | cut -d= -f2)`.
- Queue songs only on your own server.
- A change that moves word times must bump `CHART_VERSION` in `apps/server/src/karaoke/charts.ts`, or kept charts are served as they were.
- Keep one corpus song you don't tune on, and report its numbers too.
- Put the before/after score table in the PR.

## One-time setup

```sh
# Your own data dir: copy what a song needs, link the models (they're big).
mkdir -p $DATA/karaoke
cp -al <a data dir with models>/models $DATA/models    # or export them: scripts/export-*.sh
(cd apps/server && PORT=3419 KARAOKE_DATA_DIR=$DATA KARAOKE_DEVICE=cpu setsid nohup node src/main.ts > $WORK/server.log 2>&1 &)

# Whisper, for the reference timings (CPU is fine: about 2 minutes a song with large-v3).
uv venv -p 3.12 $WORK/evalenv && VIRTUAL_ENV=$WORK/evalenv uv pip install faster-whisper numpy

# The recorder. Playwright's own Chromium can't decode AAC, so the TV couldn't play the
# tracks: use Chrome for Testing's headless shell. It needs libnss3/libnspr4; if they're
# missing, unpack them instead of installing system-wide.
mkdir -p $WORK/rec && cp $SKILL/scripts/* $WORK/rec/ && (cd $WORK/rec && npm init -y && npm i playwright-core@1.49.1)
(cd $WORK/rec && npx @puppeteer/browsers install chrome-headless-shell@stable)
(cd $WORK/libs && apt-get download libnss3 libnspr4 && for f in *.deb; do dpkg -x $f root; done)
export CH=$(find $WORK/rec -name chrome-headless-shell -type f) LD_LIBRARY_PATH=$WORK/libs/root/usr/lib/x86_64-linux-gnu
pnpm --filter @karaoke/web build   # the server serves the built TV
```

## The corpus

A corpus song is `$WORK/eval/<videoId>/` with `lyrics.json`, `whisper.json` and, when there is one, a hand-made chart `ultrastar.txt` (more than one: `ultrastar-2.txt`, …), and its prep output (`pitch.json`, `letters.json`, `vocals.m4a`) in `$DATA/karaoke/<videoId>/`.

```sh
id=$(curl -s "localhost:3419/songs?search=moon%20kanye%20west" | python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["videoId"])')
curl -s -X POST localhost:3419/queue -H 'content-type: application/json' -d "{\"singer\":\"Eval\",\"songId\":\"$id\"}"
# Wait for $DATA/karaoke/$id/letters.json (about 2 minutes) and show.json (2 more) to appear.
mkdir -p $WORK/eval/$id && curl -s localhost:3419/lyrics/$id > $WORK/eval/$id/lyrics.json
HF_HOME=$WORK/hf $WORK/evalenv/bin/python -I $SKILL/scripts/whisper_words.py $DATA/karaoke/$id/vocals.m4a $WORK/eval/$id/whisper.json
```

Hand-made charts: the [allkaraoke](https://github.com/Asvarox/allkaraoke) repo keeps about a thousand under `public/songs/*.txt` (`gh api 'search/code?q=repo:Asvarox/allkaraoke+"%23TITLE:Mr. Brightside"'` finds one; fetch it from `raw.githubusercontent.com/Asvarox/allkaraoke/HEAD/public/songs/<file>`). They carry the song's lyrics and no license: keep them in `$WORK`, never in the repo. A chart is made to its own copy of the song (`#VIDEO`), so the scorer lines it up with ours itself.

Pick songs that break things: repeated chorus lines (Moon, `NGywD7LVnGY`), backing vocals in parentheses (Moon, Blinding Lights `J7p4bzqLvCw`), fast dense verses and abbreviations (Mr. Brightside `m2zUrruKjDQ`), long held notes (Don't Stop Believin' `mM3Vmn4pdog`).

## 1. Score the charts

Against hand-made charts, notes and words:

```sh
node apps/server/scripts/chart-vs-human.ts $DATA $WORK/eval            # the table
node apps/server/scripts/chart-vs-human.ts --no-lyrics $DATA $WORK/eval # the notes from the vocals alone (segment.ts), before the words have their say
```

| Column           | Means                                                                       | Good                                 |
| ---------------- | --------------------------------------------------------------------------- | ------------------------------------ |
| F1 (P, R)        | our notes starting within 100 ms and a semitone of a human note, one to one | up; two human charts agree about 86% |
| onset            | median gap from our note starts to the nearest human note start, ms         | down                                 |
| covered          | share of the human notes' time we have a note in                            | up                                   |
| pitch            | where both have a note, share where ours is within a semitone               | about 90%+: the singer's own ceiling |
| extra            | share of our notes' time where the human chart has none                     | down (they leave breaths out)        |
| words ±0.15/±0.3 | human chart's words we start that near, matched in order by spelling        | up                                   |

A second table has more to steer by:

| Column         | Means                                                                                              | Good                                           |
| -------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| F1 50 / F1 200 | the F1 with starts within 50 ms / 200 ms                                                           | far apart: the misses are near misses          |
| F1 oct         | the F1 with octaves aside, as the app scores a singer                                              | above F1: the chart is in another octave there |
| F1 len         | the F1 where the note's end must match too                                                         | low everywhere: people end notes early         |
| game P / R / F | what the app's own scorer gives a perfect singer of their chart on ours (P), of ours on theirs (R) | up; two human charts reach 76–87               |
| dropped        | notes of their chart left out: sung where our copy has nothing                                     | 0 unless the copies differ                     |

`game F` does not move when the whole chart is a few tens of ms early or late (the app's scorer finds the singer's lag itself), so it cannot be gamed by a constant shift; F1 can move a point or two.

```sh
node apps/server/scripts/chart-vs-human.ts $DATA $WORK/eval --why                  # their notes we miss and our notes that match nothing, by cause
node apps/server/scripts/chart-vs-human.ts $DATA $WORK/eval <id> --range 60 75     # every note of both charts in those seconds, with its cause
node apps/server/scripts/chart-vs-human.ts $DATA $WORK/eval --fit                  # each fit, and how far to trust it
node apps/server/scripts/chart-vs-human.ts $DATA $WORK/eval --between              # the song's hand-made charts against each other: the ceiling
```

The first run fits each chart to our copy of the song and keeps the fit beside it (`ultrastar.fit.json`), so later runs are held up against the same thing; delete it, or pass `--refit`, to fit again. Fit it from a SwiftF0 `pitch.json`. The fit is the chart's key and octave and, for each stretch without an edit between the two copies, an offset and a slow drift; notes of a section our copy lacks are left out. It comes from the pitch track alone, never from our notes, so a change to the notes cannot move it.

**Read `--fit` for every new song before you believe its row.** A chart whose frames agree with the vocals under about 60% (whispered or spoken singing, two singers in harmony) has a fit that rests on little: check it another way (the words' column, or line the chart's own video up with our audio). "voice starts N ms after their notes" and "our words start N ms after theirs" should both be within about 50 ms of 0; a window whose best shift is far from 0 with much better agreement there is an edit the fit missed. A second chart of a song is often a copy of the first with another `#GAP`: `--between` shows 100%.

To score `main` for a before/after, check it out in a scratch worktree (`git worktree add $WORK/main origin/main`, symlink `node_modules`), copy the scripts in if they aren't there, and run it there against the same `$WORK/eval`.

Against Whisper, words only:

```sh
node apps/server/scripts/sync-score.ts $DATA $WORK/eval            # the table
node apps/server/scripts/sync-score.ts $DATA $WORK/eval <id> --words   # every word: start, and its gap from Whisper ("!" past 0.6 s)
```

| Column              | Means                                              | Good                                     |
| ------------------- | -------------------------------------------------- | ---------------------------------------- |
| matched             | chart words found among Whisper's, by spelling     | as high as the lyrics allow              |
| bias                | median chart minus Whisper start                   | about +0.2 s: Whisper starts words early |
| ±0.15 / ±0.3 / ±0.6 | matched words within that of Whisper, after bias   | up                                       |
| >1.5s               | words that far off: a wrong line, a stolen repeat  | 0–4 a song                               |
| crushed             | words in runs of 3+ shorter than 0.12 s each       | 0                                        |
| silent              | words starting where the vocals are quiet          | 0–2                                      |
| lag                 | median word start after the nearest note onset, ms | under 60                                 |

Whisper is a yardstick, not the truth. It starts the first word after a pause where the word before ended (the scorer moves its starts past a breath, but not every one), and it leaves out echoes and backing vocals it doesn't hear. Before you believe a "!" on a line's first word, check:

```sh
python3 -I $SKILL/scripts/greedy.py $DATA/karaoke/<id>/letters.json 175 186          # what the alignment model hears, with times
$WORK/evalenv/bin/python -I $SKILL/scripts/envelope.py $DATA/karaoke/<id>/vocals.m4a 179 185 0.1   # how loud the singing is
```

The envelope shows where a word really starts (a rise after a dip); the greedy decode shows whether the alignment model heard it at all.

## 2. Record and review a take

```sh
curl -s -X POST localhost:3419/queue -H 'content-type: application/json' -d "{\"singer\":\"Singer\",\"songId\":\"$id\"}"
(cd $WORK/rec && DSF=0.5 BASE=http://localhost:3419 node record.mjs $WORK/take $id)   # until the results show
$WORK/evalenv/bin/python -I $WORK/rec/process.py $WORK/take $WORK/take.mp4 $DATA/karaoke/$id
curl -s localhost:3419/karaoke/$id/chart > $WORK/take/chart.json
$WORK/evalenv/bin/python -I $WORK/rec/review.py $WORK/take $WORK/take/chart.json $WORK/take.mp4 $DATA/karaoke/$id
```

Check the frame rate first with `node record.mjs $WORK/t $id --test 25` (`RESTART=1` restarts the song). Software rendering gives about 20–25 fps at `DSF=0.5`. The session must be playing or queued: after the results, queue the song again.

`review.py` prints:

- **song starts … (±N ms)**: where the page's clock and the video's sound put song time 0. Should be within a few ms; if not, `process.py` couldn't line the sound up (see below).
- **audio clock lost N ms**: how far the TV's AudioContext fell behind real time. Over 100 ms means the machine was too busy (other agents' jobs): the backing stuttered, the simulated singer ran ahead of it, and the score and sync are garbage. Check `uptime` and take it again.
- **display sync**: when each word lit up on the TV against its chart time, on the TV's own audio clock. Median should be under about half a frame (25–60 ms at 20 fps), with no word past about 100 ms. A steady gap is a clock bug; a wide spread is slow frames.
- **sheet-NN.jpg**: a still of every line 0.3 s into its first word, captioned. **Read them** (with the Read tool): the first word should just be lighting, and the note under the sing line should be the one being sung.

### Recording pitfalls, found the hard way

- The 1 kHz beep fired with the white flash is made in the recorder's own AudioContext, but the song reaches it through a MediaStream from the TV's, which buffers it about a second under a software-rendered TV's load. Lined up by the beep, the video's sound ran 1.1 s behind the lyrics. `process.py` lines the sound up by the song itself when given the song dir; always pass it.
- The TV's rAF loops used the frame's start time for the song clock, so under load (the light show's WebGL drawing first) words lit 150 ms late. They read `performance.now()` when they draw now. If display sync drifts again, look for a loop reading a stale clock.
- `backdrop-blur` over the animated visuals costs 40% of the capture's fps.

## Where it stood (Dec 2026)

The notes, before and after SwiftF0 and fitting them to the words (`chart-vs-human.ts`, on hand-made charts from allkaraoke and neopitch):

| Song                 | F1          | covered  | pitch       |
| -------------------- | ----------- | -------- | ----------- |
| Don't Stop Believin' | 46.7 → 56.0 | 75 → 87% | 89.8 → 90.0 |
| Mr. Brightside       | 62.4 → 72.6 | 76 → 89% | 98.7 → 96.6 |
| Mr. Brightside (2nd) | 59.7 → 65.7 | 75 → 88% | 97.5 → 93.9 |
| Blinding Lights      | 61.9 → 67.2 | 79 → 94% | 89.7 → 89.9 |

Words against the hand-made charts, within 150 ms of theirs, before and after the "large" alignment model (#54):

| Song                 | ±0.15 s     |
| -------------------- | ----------- |
| Don't Stop Believin' | 78.9 → 87.6 |
| Mr. Brightside       | 88.3 → 91.6 |
| Mr. Brightside (2nd) | 93.0 → 94.4 |
| Blinding Lights      | 87.7 → 88.2 |

Against Whisper, ±0.15 s: Moon 62 → 64%, Mr. Brightside 63 → 70%, Don't Stop Believin' 49 → 56%, Blinding Lights 68 → 70%; words over 1.5 s off, 16 → 12 across the four. `LARGE_LV60K_960H` did worse than "large" (Blinding Lights 81%, ten words over 1.5 s off), and averaging base's and large's letters worse still.

The words against Whisper, before and after the whole-song alignment (`align.ts`):

| Song                       | ±0.3 s    | >1.5 s | crushed |
| -------------------------- | --------- | ------ | ------- |
| Moon                       | 70% → 79% | 7 → 4  | 44 → 0  |
| Mr. Brightside             | 81% → 83% | 8 → 6  | 0       |
| Don't Stop Believin'       | 74% → 77% | 6 → 4  | 0       |
| Blinding Lights (held out) | 81% → 84% | 2 → 2  | 11 → 0  |

A Moon take: display sync +33 ms median (p90 +54). What's left is mostly the letter model: through a long held note ("niiight") it hears little, so a word there can land a second late. "large" helped; the onset bonus only nudges it.

## When it's done

Put the score table (before and after, every corpus song) and the review's numbers in the PR, link the take's video, and note what's left. Then ship with the `ship-pr` skill.

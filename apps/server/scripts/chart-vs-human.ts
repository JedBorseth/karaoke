/*
 * How close the charts come to hand-made ones: charts each corpus song
 * again with the code as it is now (as `sync-score.ts` does) and holds its
 * notes and words up against a human UltraStar chart of the song. The
 * `sync-review` skill (`.agents/skills/sync-review`) says where to find
 * those; this is the yardstick for anything that changes the notes or the
 * words' times.
 *
 *   node apps/server/scripts/chart-vs-human.ts <dataDir> <evalDir> [videoId…] [flags]
 *
 * `--no-lyrics` charts each song as one whose lyrics weren't found: the
 * notes from the vocals alone (`notesOf`), which is how to judge them
 * apart from what the words do to them. Its words columns are empty.
 *
 * The notes are the note model's (`noteModel.ts`), heard here as the
 * server's note runner hears them; `NOTES=rules` charts them by the rules
 * alone.
 *
 * `<evalDir>/<videoId>/` holds `lyrics.json` (what `GET /lyrics/:videoId`
 * answers) and one or more `ultrastar*.txt`. Never commit those: they hold
 * the song's lyrics.
 *
 * A hand-made chart was timed to its own copy of the song, so it is lined
 * up with ours first (`fitHuman` in `humanChart.ts`): its key and octave,
 * and for each stretch of it without an edit between the two copies, an
 * offset and a slow drift, where its notes agree best with the vocals'
 * pitch. Notes of a section our copy lacks are left out. The fit comes from
 * the pitch track alone, never from our notes, and is kept beside the chart
 * (`ultrastar*.fit.json`) so every run is held up against the same thing;
 * delete it (or pass `--refit`) to fit again, from a SwiftF0 `pitch.json`.
 * Two hand-made charts of one song agree on about 86% of their notes
 * (onset+pitch F1): that is the ceiling (`--between` measures it).
 *
 * Per chart:
 *
 * - F1: notes starting within 100 ms of a human note and within a semitone
 *   of its pitch, matched one to one (P: share of ours, R: share of theirs);
 * - onset: the median gap from each of our notes' starts to the nearest
 *   human note start, in ms;
 * - covered: the share of the human notes' time we have a note in;
 * - pitch: the share of the time both have a note where ours is within a
 *   semitone of theirs;
 * - extra: the share of our notes' time where the human chart has none;
 * - words: the share of the human chart's words we start within 150 ms /
 *   300 ms of it, matched in order by spelling, and the median gap.
 *
 * A second table has more to steer by (`moreScores` in `humanChart.ts`
 * says what each is): the F1 at 50 and 200 ms, with octaves aside, and with
 * the note's end; and what the app's own scorer gives a perfect singer of
 * one chart on the other (`game P`, `game R`, `game F`).
 *
 * Flags:
 *
 * - `--why`: for the human notes we miss and for our notes that match
 *   nothing, the counts by cause (`whyOf`);
 * - `--range <from> <to>` (with one videoId): every note of both charts
 *   between those seconds of our copy, with its cause, to look at;
 * - `--fit`: what each fit is and how far to trust it: its segments, the
 *   notes' agreement with the vocals in each 10 s, and whether the chart's
 *   notes start where the voice does;
 * - `--refit`: fit again, and keep the new fit;
 * - `--kept`: score the `chart.json` kept in `<dataDir>` instead of charting again;
 * - `--between`: hold each song's hand-made charts up against each other.
 */

import fs from "node:fs"
import path from "node:path"
import type { ChartNote, LyricLine } from "@karaoke/api"
import { Effect, Option } from "effect"
import { chartOf, type SongChart } from "../src/karaoke/chart.ts"
import { lettersFrom } from "../src/karaoke/letters.ts"
import { NOTE_MODEL_PATH } from "../src/karaoke/noteModel.ts"
import { hearNotes } from "../src/karaoke/noteOnnx.ts"
import { pitchTrackOf } from "../src/karaoke/track.ts"
import {
  applyFit,
  CAUSES,
  type Fit,
  fitFrom,
  fitHuman,
  fitReport,
  framesOf,
  type Human,
  moreScores,
  readUltrastar,
  scoreNotes,
  scoreWords,
  tally,
  whyOf
} from "./humanChart.ts"

const args = process.argv.slice(2)
const flags = new Set(args.filter((arg) => arg.startsWith("--")))
const rangeAt = args.indexOf("--range")
const range = rangeAt === -1 ? null : { from: Number(args[rangeAt + 1]), to: Number(args[rangeAt + 2]) }
const plain = args.filter(
  (arg, index) => !arg.startsWith("--") && !(rangeAt !== -1 && (index === rangeAt + 1 || index === rangeAt + 2))
)
const [dataDir, evalDir, ...only] = plain
if (dataDir === undefined || evalDir === undefined || (range !== null && only.length !== 1)) {
  console.error(
    "usage: node apps/server/scripts/chart-vs-human.ts <dataDir> <evalDir> [videoId…] [--why] [--no-lyrics] [--fit] [--refit] [--kept] [--between] [--range <from> <to>]"
  )
  process.exit(2)
}

const readJson = (file: string): unknown => JSON.parse(fs.readFileSync(file, "utf8"))
const seconds = (value: number) => value.toFixed(2)

const ids = only.length > 0 ? only : fs.readdirSync(evalDir)
const rows: Array<Record<string, string | number>> = []
const more: Array<Record<string, string | number>> = []
const missed: Array<Record<string, string | number>> = []
const unmatched: Array<Record<string, string | number>> = []
const between: Array<Record<string, string | number>> = []
for (const id of ids) {
  const charts = fs.existsSync(path.join(evalDir, id))
    ? fs.readdirSync(path.join(evalDir, id)).filter((file) => /^ultrastar.*\.txt$/.test(file))
    : []
  if (charts.length === 0) continue
  const songDir = path.join(dataDir, "karaoke", id)
  const track = Option.getOrNull(pitchTrackOf(fs.readFileSync(path.join(songDir, "pitch.json"), "utf8")))
  if (track === null) {
    console.error(`${id}: no pitch.json`)
    continue
  }
  const lettersFile = path.join(songDir, "letters.json")
  const letters = fs.existsSync(lettersFile)
    ? Option.getOrNull(lettersFrom(fs.readFileSync(lettersFile, "utf8")))
    : null
  const lyrics = readJson(path.join(evalDir, id, "lyrics.json")) as { readonly lines: ReadonlyArray<LyricLine> }
  const chart: SongChart = flags.has("--kept")
    ? (readJson(path.join(songDir, "chart.json")) as { readonly chart: SongChart }).chart
    : flags.has("--no-lyrics")
      ? chartOf(track, null)
      : chartOf(
          track,
          lyrics.lines,
          letters,
          process.env.NOTES === "rules" ? null : await Effect.runPromise(hearNotes(NOTE_MODEL_PATH, track, letters, 4))
        )
  const frames = framesOf(track)
  const fitted: Array<{ readonly file: string; readonly human: Human; readonly fit: Fit }> = []
  for (const file of charts) {
    const human = readUltrastar(fs.readFileSync(path.join(evalDir, id, file), "utf8"))
    const fitFile = path.join(evalDir, id, file.replace(/\.txt$/, ".fit.json"))
    const kept = fs.existsSync(fitFile) && !flags.has("--refit")
    const fit = kept ? fitFrom(readJson(fitFile), human) : fitHuman(human, track)
    if (!kept) fs.writeFileSync(fitFile, `${JSON.stringify(fit)}\n`)
    fitted.push({ file, human, fit })
    const { notes: theirs, words: theirWords, dropped, judged } = applyFit(human, fit)
    const ours = chart.notes.filter(judged)
    const ourWords = chart.lines.flatMap((line) =>
      line.words.map((word) => ({ text: word.text, start: word.startSeconds }))
    )
    const { wordBiasMs, ...words } = scoreWords(ourWords, theirWords)
    rows.push({ song: id, chart: file, ...scoreNotes(ours, theirs, frames), ...words })
    more.push({ song: id, chart: file, ...moreScores(ours, theirs, chart.tuning), dropped })

    if (flags.has("--why") || range !== null) {
      const why = whyOf(ours, theirs)
      const { hit, ...theirCauses } = tally(why.theirs)
      const { hit: matched, ...ourCauses } = tally(why.ours)
      missed.push({ song: id, theirs: theirs.length, hit, ...theirCauses, "off ms": why.offMs, "hit ms": why.hitMs })
      unmatched.push({ song: id, ours: ours.length, hit: matched, ...ourCauses })
      if (range !== null) {
        const listed = [
          ...theirs.map((note, index) => ({ whose: "theirs", note, cause: why.theirs[index], text: note.text })),
          ...ours.map((note, index) => ({ whose: "ours", note, cause: why.ours[index], text: "" }))
        ]
          .filter(({ note }) => note.startSeconds >= range.from && note.startSeconds < range.to)
          .sort((a, b) => a.note.startSeconds - b.note.startSeconds)
        console.log(`${id} ${file}: ${seconds(range.from)} to ${seconds(range.to)} s of our copy`)
        for (const { whose, note, cause, text } of listed) {
          const indent = whose === "ours" ? "        ours  " : "theirs        "
          console.log(
            `${indent} ${seconds(note.startSeconds).padStart(7)} - ${seconds(note.endSeconds).padStart(7)}  ${note.midi.toFixed(1).padStart(5)}  ${(cause ?? "").padEnd(20)} ${text}`
          )
        }
      }
    }

    if (flags.has("--fit")) {
      const report = fitReport(human, fit, track)
      console.log(
        `${id} ${file}: ${human.notes.length} notes on a ${Math.round(1000 * human.beatSeconds)} ms grid, ${report.dropped} left out; transposed ${fit.transpose}; ` +
          `${(100 * report.agree).toFixed(0)}% of their frames agree with the vocals (${(100 * report.sameOctave).toFixed(0)}% of those in the same octave); ` +
          `voice starts ${report.onsetMs} ms after their notes do (${report.onsets} clean starts), ends ${report.endMs} ms after (${report.ends}); ` +
          `our words start ${wordBiasMs} ms after theirs`
      )
      for (const segment of fit.segments) {
        console.log(
          `  chart ${seconds(segment.from)} to ${seconds(segment.to)} s: shifted ${segment.startShift.toFixed(3)} to ${segment.endShift.toFixed(3)} s`
        )
      }
      console.table(
        report.windows.map((window) => ({
          from: window.from,
          notes: window.notes,
          voiced: (100 * window.voiced).toFixed(0),
          agree: (100 * window.agree).toFixed(0),
          "best shift": window.bestShift.toFixed(2),
          "agree there": (100 * window.bestAgree).toFixed(0)
        }))
      )
    }
  }

  if (flags.has("--between")) {
    for (const a of fitted) {
      for (const b of fitted) {
        if (a === b) continue
        const mine = applyFit(a.human, a.fit)
        const their = applyFit(b.human, b.fit)
        const ours: Array<ChartNote> = mine.notes.filter(their.judged)
        const theirs = their.notes.filter(mine.judged)
        between.push({
          song: id,
          ours: a.file,
          theirs: b.file,
          ...scoreNotes(ours, theirs, frames),
          ...moreScores(ours, theirs)
        })
      }
    }
  }
}
console.table(rows)
console.table(more)
if (missed.length > 0) {
  const total = (table: ReadonlyArray<Record<string, string | number>>, counted: string) => {
    const sum: Record<string, string | number> = { song: "all" }
    for (const key of [counted, ...CAUSES]) {
      sum[key] = table.reduce((all, row) => all + (typeof row[key] === "number" ? row[key] : 0), 0)
    }
    return sum
  }
  console.log("Their notes, by what we did with them (off ms / hit ms: ours minus theirs, median):")
  console.table([...missed, total(missed, "theirs")])
  console.log("Our notes, by what they found in their chart:")
  console.table([...unmatched, total(unmatched, "ours")])
}
if (between.length > 0) console.table(between)

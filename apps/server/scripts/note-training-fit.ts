/*
 * Lines each hand-made chart of the note model's training set
 * (`scripts/notes/`) up with our copy of its song, with the scorer's own fit
 * (`fitHuman` in `humanChart.ts`: key, octave, edits, offset and drift, from
 * the pitch track alone), and keeps the fit and what it is worth beside the
 * chart as `<evalDir>/<videoId>/fit2.json`. Training reads the fit to place
 * the chart's notes on our copy's clock, and leaves out charts whose notes
 * agree with the vocals' pitch too little to be the same performance.
 *
 *   node apps/server/scripts/note-training-fit.ts <dataDir> <evalDir> [videoId…]
 *
 * A fit already kept in today's shape (`ultrastar.fit.json` with segments)
 * is used as it is, so the bench's songs are placed as the scorer places them.
 *
 * `humanChart.ts` is the scorer's (beside `chart-vs-human.ts`). It is loaded
 * by name here, and only what this script uses of it is described, so that
 * this file stands without it; import it plainly once both are in one tree.
 */

import fs from "node:fs"
import path from "node:path"
import { Option } from "effect"
import { type PitchTrack, pitchTrackOf } from "../src/karaoke/track.ts"

type Human = { readonly notes: ReadonlyArray<unknown> }
type Fit = { readonly transpose: number; readonly segments: ReadonlyArray<unknown> }
type HumanChart = {
  readonly readUltrastar: (text: string) => Human
  readonly fitHuman: (human: Human, track: PitchTrack) => Fit
  readonly fitFrom: (kept: unknown, human: Human) => Fit
  readonly applyFit: (human: Human, fit: Fit) => { readonly dropped: number }
  readonly fitReport: (
    human: Human,
    fit: Fit,
    track: PitchTrack
  ) => {
    readonly agree: number
    readonly sameOctave: number
    readonly onsetMs: number
    readonly onsets: unknown
    readonly windows: ReadonlyArray<{
      readonly from: number
      readonly notes: number
      readonly voiced: number
      readonly agree: number
    }>
  }
}

const [dataDir, evalDir, ...only] = process.argv.slice(2)
if (dataDir === undefined || evalDir === undefined) {
  console.error("usage: node apps/server/scripts/note-training-fit.ts <dataDir> <evalDir> [videoId…]")
  process.exit(2)
}

const scorer = new URL("./humanChart.ts", import.meta.url)
if (!fs.existsSync(scorer)) {
  console.error(`${scorer.pathname} is missing: it is the scorer's fit, beside chart-vs-human.ts`)
  process.exit(2)
}
const { readUltrastar, fitHuman, fitFrom, applyFit, fitReport }: HumanChart = await import(scorer.href)

for (const id of only.length > 0 ? only : fs.readdirSync(evalDir)) {
  const chartFile = path.join(evalDir, id, "ultrastar.txt")
  const pitchFile = path.join(dataDir, "karaoke", id, "pitch.json")
  const out = path.join(evalDir, id, "fit2.json")
  if (!fs.existsSync(chartFile) || !fs.existsSync(pitchFile) || (only.length === 0 && fs.existsSync(out))) continue
  const track = Option.getOrNull(pitchTrackOf(fs.readFileSync(pitchFile, "utf8")))
  if (track === null) continue
  const human = readUltrastar(fs.readFileSync(chartFile, "utf8"))
  if (human.notes.length === 0) continue
  const keptFile = path.join(evalDir, id, "ultrastar.fit.json")
  const kept: unknown = fs.existsSync(keptFile) ? JSON.parse(fs.readFileSync(keptFile, "utf8")) : null
  const fit =
    typeof kept === "object" && kept !== null && "segments" in kept ? fitFrom(kept, human) : fitHuman(human, track)
  const report = fitReport(human, fit, track)
  const fitted = applyFit(human, fit)
  fs.writeFileSync(
    out,
    `${JSON.stringify({
      fit,
      agree: report.agree,
      sameOctave: report.sameOctave,
      dropped: fitted.dropped,
      notes: human.notes.length,
      onsetMs: report.onsetMs,
      onsets: report.onsets,
      windows: report.windows.map((window) => [window.from, window.notes, window.voiced, window.agree])
    })}\n`
  )
  console.log(
    `${id}: ${fit.segments.length} segments, transposed ${fit.transpose}, ${(100 * report.agree).toFixed(0)}% agree, ${fitted.dropped} of ${human.notes.length} notes left out, the voice starts ${report.onsetMs} ms after`
  )
}

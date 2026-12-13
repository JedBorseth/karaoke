/*
 * What the note model's training (`scripts/notes/`) needs from the server's
 * own code, for each prepared song: where the lyrics' words were found in
 * the singing (`align.ts`, as `chartOf` uses it) and the notes the rules
 * chart today. Written as `<evalDir>/<videoId>/ours.json`, beside the
 * hand-made chart, for songs that have none yet.
 *
 *   node apps/server/scripts/note-training-words.ts <dataDir> <evalDir> [videoId…]
 */

import fs from "node:fs"
import path from "node:path"
import type { LyricLine } from "@karaoke/api"
import { Option } from "effect"
import { alignLyrics, wordsOf } from "../src/karaoke/align.ts"
import { chartOf, notesOf } from "../src/karaoke/chart.ts"
import { lettersFrom } from "../src/karaoke/letters.ts"
import { pitchTrackOf } from "../src/karaoke/track.ts"

const [dataDir, evalDir, ...only] = process.argv.slice(2)
if (dataDir === undefined || evalDir === undefined) {
  console.error("usage: node apps/server/scripts/note-training-words.ts <dataDir> <evalDir> [videoId…]")
  process.exit(2)
}

const ids = only.length > 0 ? only : fs.readdirSync(evalDir)
for (const id of ids) {
  const out = path.join(evalDir, id, "ours.json")
  const lyricsFile = path.join(evalDir, id, "lyrics.json")
  const songDir = path.join(dataDir, "karaoke", id)
  if (!fs.existsSync(lyricsFile) || !fs.existsSync(path.join(songDir, "pitch.json"))) continue
  if (only.length === 0 && fs.existsSync(out)) continue
  const track = Option.getOrNull(pitchTrackOf(fs.readFileSync(path.join(songDir, "pitch.json"), "utf8")))
  if (track === null) continue
  const lettersFile = path.join(songDir, "letters.json")
  const letters = fs.existsSync(lettersFile)
    ? Option.getOrNull(lettersFrom(fs.readFileSync(lettersFile, "utf8")))
    : null
  const lyrics = JSON.parse(fs.readFileSync(lyricsFile, "utf8")) as { readonly lines?: ReadonlyArray<LyricLine> }
  const lines = lyrics.lines ?? []
  const heard = notesOf(track)
  const chart = chartOf(track, lines.length > 0 ? lines : null, letters)
  const durationSeconds = track.midi.length / track.frameRate
  const aligned =
    letters === null || lines.length === 0
      ? undefined
      : alignLyrics(
          letters,
          lines,
          durationSeconds,
          heard.map((note) => note.startSeconds)
        )
  const round = (seconds: number) => Math.round(seconds * 1000) / 1000
  fs.writeFileSync(
    out,
    `${JSON.stringify({
      // Each word as the chart times it: [start, end].
      words: chart.lines.flatMap((line) =>
        line.words.map((word) => [round(word.startSeconds), round(word.endSeconds)])
      ),
      // Each word the alignment itself heard: [start, end, confidence].
      heardWords: (aligned?.lines ?? []).flatMap((line) =>
        (line?.words ?? []).flatMap((word) =>
          word === undefined ? [] : [[round(word.startSeconds), round(word.endSeconds), round(word.confidence)]]
        )
      ),
      lyricWords: lines.reduce((sum, line) => sum + wordsOf(line.text).length, 0),
      // The rules' notes, before and after the words have their say: [start, end, midi].
      heardNotes: heard.map((note) => [round(note.startSeconds), round(note.endSeconds), round(note.midi)]),
      notes: chart.notes.map((note) => [round(note.startSeconds), round(note.endSeconds), round(note.midi)])
    })}\n`
  )
  console.log(`${id}: ${chart.notes.length} notes, ${chart.lines.length} lines`)
}

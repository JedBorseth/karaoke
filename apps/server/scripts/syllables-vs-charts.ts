/*
 * How well `sungSyllables` (`src/karaoke/syllables.ts`) splits words the way
 * people charting songs do: reads hand-made UltraStar charts, which have a
 * note a sung syllable ("~" notes carry a syllable on over more pitches),
 * and counts the words it gives as many syllables as the chart's author
 * gave notes.
 *
 *   node apps/server/scripts/syllables-vs-charts.ts <chartsDir> [--half 0|1] [--worst 60] [--word every]
 *
 * `<chartsDir>` holds `*.txt` charts; only those marked `#LANGUAGE:English`
 * are read. The allkaraoke repo keeps thousands under `public/songs`; they
 * carry lyrics and no license, so keep them out of this repo. `--half`
 * reads every other chart (by name), to tune on one half and check on the
 * other. Authors don't agree with each other either ("every" is two notes
 * in one chart and three in the next): the ceiling printed is what giving
 * each word its most common count would score.
 */

import fs from "node:fs"
import path from "node:path"
import { syllablesOf } from "../src/karaoke/chart.ts"
import { sungSyllables, syllableCount } from "../src/karaoke/syllables.ts"

const args = process.argv.slice(2)
const flag = (name: string): string | undefined => {
  const at = args.indexOf(`--${name}`)
  return at === -1 ? undefined : args[at + 1]
}
const chartsDir = args[0]
if (chartsDir === undefined) {
  console.error(
    "usage: node apps/server/scripts/syllables-vs-charts.ts <chartsDir> [--half 0|1] [--worst 60] [--word w]"
  )
  process.exit(2)
}
const half = flag("half")
const worst = Number(flag("worst") ?? 40)
const only = flag("word")

/** A chart's words, each with how many syllable notes its author gave it. */
const wordsOf = (text: string): Array<{ readonly text: string; readonly notes: number }> => {
  const words: Array<{ text: string; notes: number }> = []
  let lineStarts = true
  let wordEnded = false
  for (const line of text.split(/\r?\n/)) {
    const found = /^([:*FRG])\s*(-?\d+)\s+(\d+)\s+(-?\d+)\s?(.*)$/.exec(line)
    if (found === null) {
      if (line.startsWith("-")) lineStarts = true
      continue
    }
    const syllable = found[5] ?? ""
    const sung = syllable.replace(/~/g, "")
    if (sung.trim() === "") {
      // A syllable carried on; it may still end the word.
      if (syllable.endsWith(" ") && syllable.trim() !== "") wordEnded = true
      continue
    }
    const last = words.at(-1)
    if (lineStarts || wordEnded || syllable.startsWith(" ") || last === undefined) {
      words.push({ text: sung.trim(), notes: 1 })
    } else {
      last.text += sung.trim()
      last.notes++
    }
    lineStarts = false
    wordEnded = syllable.endsWith(" ")
  }
  return words
}

const hash = (text: string): number => {
  let sum = 0
  for (const char of text) sum = (sum * 31 + char.charCodeAt(0)) >>> 0
  return sum
}

const plain = (word: string): string =>
  word
    .toLowerCase()
    .replace(/[’‘`]/g, "'")
    .replace(/^[^a-z0-9']+|[^a-z0-9']+$/g, "")

/** Each word as spelled: how often each count of notes was given it. */
const seen = new Map<string, Map<number, number>>()
let charts = 0
for (const file of fs.readdirSync(chartsDir).sort()) {
  if (!file.endsWith(".txt")) continue
  if (half !== undefined && hash(file) % 2 !== Number(half)) continue
  const text = fs.readFileSync(path.join(chartsDir, file), "utf8")
  if (!/^#LANGUAGE:\s*English\s*$/im.test(text)) continue
  const words = wordsOf(text)
  // A chart whose author never split a word says nothing about syllables.
  if (!words.some((word) => word.notes > 1)) continue
  charts++
  for (const word of words) {
    const key = plain(word.text)
    if (key === "" || !/[a-z]/.test(key)) continue
    const counts = seen.get(key) ?? new Map<number, number>()
    counts.set(word.notes, (counts.get(word.notes) ?? 0) + 1)
    seen.set(key, counts)
  }
}

if (only !== undefined) {
  for (const word of only.split(",")) {
    const split = sungSyllables(word)
      .map((syllable) => syllable.text)
      .join("-")
    const counts = [...(seen.get(plain(word)) ?? [])].sort((a, b) => b[1] - a[1])
    console.log(`${word}: ${split}   charts: ${counts.map(([count, times]) => `${count}×${times}`).join(" ")}`)
  }
  process.exit(0)
}

let total = 0
let agreed = 0
let agreedOld = 0
let ceiling = 0
let longer = 0
let longerAgreed = 0
let longerOld = 0
const misses: Array<{ word: string; ours: number; theirs: string; cost: number }> = []
for (const [word, counts] of seen) {
  const ours = syllableCount(word)
  const old = syllablesOf(word)
  let all = 0
  let most = 0
  for (const count of counts.values()) {
    all += count
    most = Math.max(most, count)
  }
  const same = counts.get(ours) ?? 0
  total += all
  agreed += same
  agreedOld += counts.get(old) ?? 0
  ceiling += most
  const usual = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 1
  if (usual > 1 || ours > 1) {
    longer += all
    longerAgreed += same
    longerOld += counts.get(old) ?? 0
  }
  if (most > same) {
    misses.push({
      word,
      ours,
      theirs: [...counts]
        .sort((a, b) => b[1] - a[1])
        .map(([count, times]) => `${count}×${times}`)
        .join(" "),
      cost: most - same
    })
  }
}
const percent = (part: number, whole: number) => `${((100 * part) / Math.max(1, whole)).toFixed(2)}%`
console.log(`${charts} charts, ${total} words (${seen.size} different)`)
console.log(
  `same count as the chart:  ${percent(agreed, total)}   (vowel groups, as before: ${percent(agreedOld, total)})`
)
console.log(`ceiling (each word's most common count): ${percent(ceiling, total)}`)
console.log(
  `words of more than one syllable: ${percent(longerAgreed, longer)} of ${longer}   (before: ${percent(longerOld, longer)})`
)
misses.sort((a, b) => b.cost - a.cost)
console.table(misses.slice(0, worst))

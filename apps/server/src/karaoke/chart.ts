// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import type { Chart, ChartLine, ChartNote, ChartWord, KeyShift, LyricLine, SongId } from "@karaoke/api"
import { transposeSemitones } from "@karaoke/dsp"
import { type AlignedLine, type AlignedLyrics, alignLyrics, wordsOf } from "./align.ts"
import { X } from "./experiment.ts"
import type { Letters } from "./letters.ts"
import { segmentNotes } from "./segment.ts"
import { fitNotesToSyllables } from "./syllableFit.ts"
import { syllableCount } from "./syllables.ts"
import { retimeNotes } from "./timing.ts"
import { heldPitch, notesOfSyllables, notesOutside, startingWhereSung, syllablesSung } from "./syllableNotes.ts"
import type { PitchTrack } from "./track.ts"

/*
 * A song's karaoke chart, from its vocals' pitch track (`track.ts`) and its
 * timed lyrics:
 *
 * - Notes: the vocals' pitch cut into held pitches all at once, and those
 *   cut where a new syllable starts on the same pitch (`segment.ts`), so
 *   vibrato and slides stay one note and "on-ly a kiss" on one pitch is
 *   four. Each note's pitch is the median of its frames. Then the words
 *   have their say (`fitNotesToWords`): a note sung across two words on
 *   one pitch is cut where the second starts, as a hand-made chart has a
 *   note a syllable, and a sung word left without a note gets one. See
 *   the `sync-review` skill for how this is held up against hand-made
 *   UltraStar charts.
 * - Words: where the alignment model heard them sung (`align.ts`), when
 *   the vocals were run through it, each held while its singing goes on.
 *   A line it couldn't find, or a song without it, is timed from LRCLIB
 *   (moved by the song's offset, when there is one): LRCLIB times most
 *   songs line by line only, so each line's words are spread over the
 *   singing inside the line, each word given sung time by its syllables,
 *   snapped onto a note's start when one is near, and ended where its
 *   singing stops (not across a rest). A line timed word by word keeps its
 *   times.
 *
 * The shapes are `@karaoke/api`'s `Chart`, which `@karaoke/dsp`'s stage and
 * scorer read as they are.
 */

/** Frames quieter than this share of the vocals' loud frames are silence. */
const GATE_SHARE = 0.08
/** The melody around a note: the notes this many seconds either side of it. */
const AROUND_SECONDS = 4
/** Fewer notes around than this, and a note has no melody to be judged by. */
const AROUND_NOTES = 3
/** Semitones from the melody around it past which a note is stray. */
const STRAY_SEMITONES = 9
/** A note this short that leaps an octave from both neighbors is an octave slip. */
const OCTAVE_SLIP_SECONDS = 0.25
/** A stray this near a whole number of octaves off is the tracker's octave error. */
const OCTAVE_ERROR_SEMITONES = 4
/** A stray this short that isn't an octave error is the tracker hearing something else: dropped. */
const STRAY_SECONDS = 0.3
/** Singing may start this much before its line's time in LRCLIB. */
export const LINE_LEAD_SECONDS = 0.3
/** A word snaps onto a note's start this near. */
const SNAP_SECONDS = 0.15
/** A word's singing stops at a rest this long. */
const REST_SECONDS = 0.3
/** The shortest a word may be. */
const MIN_WORD_SECONDS = 0.08
/** A line with no singing found gets this long a syllable. */
const UNSUNG_SYLLABLE_SECONDS = 0.3
/** Singing shorter than this a syllable is too little to time a line by: it's spread over the line instead. */
const MIN_SUNG_SYLLABLE_SECONDS = 0.12
/** A word the alignment didn't hear gets at most this long a syllable. */
const UNHEARD_SYLLABLE_SECONDS = 0.35
/** The last line runs at most this long. */
const LAST_LINE_SECONDS = 12
/** A word starting this near a note's start already has its note. */
const WORD_NOTE_SECONDS = 0.1
/** A note is cut for a word where the voice is quietest (the consonant), this near the word's start. */
const CUT_SEARCH_SECONDS = 0.06
/** Each part of a cut note is at least this long. */
const MIN_CUT_SECONDS = 0.06
/** A word's own note starts with it when the voice starts this soon after it. */
const WORD_LEAD_SECONDS = 0.12
/** A word needs this many voiced frames for a note of its own. */
const MIN_WORD_FRAMES = 3
/** The range of a song with no notes found: an octave either side of middle C. */
const DEFAULT_LOW = 48
const DEFAULT_HIGH = 72

const median = (values: ReadonlyArray<number>): number => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}

/** The value `share` of the way up `values`, each counted `weights` times. */
const weightedQuantile = (values: ReadonlyArray<number>, weights: ReadonlyArray<number>, share: number): number => {
  const order = values.map((_, i) => i).sort((a, b) => (values[a] ?? 0) - (values[b] ?? 0))
  const total = weights.reduce((sum, weight) => sum + weight, 0)
  let seen = 0
  for (const i of order) {
    seen += weights[i] ?? 0
    if (seen >= share * total) return values[i] ?? 0
  }
  return values[order.at(-1) ?? 0] ?? 0
}

const middleOf = (note: ChartNote): number => (note.startSeconds + note.endSeconds) / 2

/** Which frames the singer is singing in. */
export const voicedFrames = (track: PitchTrack): Uint8Array => {
  const loud = Array.from(track.rms).sort((a, b) => a - b)
  const reference = loud[Math.floor(loud.length * 0.95)] ?? 0
  const gate = Math.max(GATE_SHARE * reference, 1e-4)
  return Uint8Array.from(track.midi, (midi, t) => (!Number.isNaN(midi) && (track.rms[t] ?? 0) >= gate ? 1 : 0))
}

/**
 * The song's notes, from its pitch track: cut from the vocals alone
 * (`segment.ts`), then each judged against the melody around it.
 */
export const notesOf = (track: PitchTrack): Array<ChartNote> => fixStrays(segmentNotes(track))

/**
 * Moves a short note that leaps about an octave from both its neighbors
 * back by that octave: the tracker now and then locks onto twice or half the
 * period for a moment, and nobody sings an octave up for a tenth of a second.
 * The segmentation (`segment.ts`) does this for its own notes; the
 * syllables' notes (`syllableNotes.ts`) need it still.
 */
export const fixOctaveSlips = (notes: ReadonlyArray<ChartNote>): Array<ChartNote> =>
  notes.map((note, i) => {
    const before = notes[i - 1]
    const after = notes[i + 1]
    if (before === undefined || after === undefined || note.endSeconds - note.startSeconds > OCTAVE_SLIP_SECONDS) {
      return note
    }
    for (const octave of [12, -12]) {
      const moved = note.midi - octave
      if (
        Math.abs(note.midi - before.midi) > 9 &&
        Math.abs(note.midi - after.midi) > 9 &&
        Math.min(Math.abs(moved - before.midi), Math.abs(moved - after.midi)) <= 4
      ) {
        return { ...note, midi: moved }
      }
    }
    return note
  })

/**
 * Judges each note against the melody around it: the length-weighted median
 * of the notes within `AROUND_SECONDS`. A note more than `STRAY_SEMITONES`
 * off it is moved by the whole octaves that bring it nearest, when that
 * lands within `OCTAVE_ERROR_SEMITONES` of it, whatever the note's length:
 * YIN can hold twice or half a held note's period for its whole length, and
 * a singer an octave away from their own line for long is rarer still.
 * Otherwise a short one is a harmonic or the backing bleeding through, and
 * is dropped; a long one is kept, as a leap.
 */
export const fixStrays = (notes: ReadonlyArray<ChartNote>, dropShort = true): Array<ChartNote> => {
  const fixed: Array<ChartNote> = []
  notes.forEach((note, i) => {
    const middle = middleOf(note)
    const pitches: Array<number> = []
    const lengths: Array<number> = []
    notes.forEach((other, j) => {
      if (j !== i && Math.abs(middleOf(other) - middle) <= AROUND_SECONDS) {
        pitches.push(other.midi)
        lengths.push(other.endSeconds - other.startSeconds)
      }
    })
    if (pitches.length < AROUND_NOTES) {
      fixed.push(note)
      return
    }
    const off = note.midi - weightedQuantile(pitches, lengths, 0.5)
    if (Math.abs(off) <= STRAY_SEMITONES) {
      fixed.push(note)
      return
    }
    const octaves = Math.round(off / 12)
    if (Math.abs(off - 12 * octaves) <= OCTAVE_ERROR_SEMITONES) {
      fixed.push({ ...note, midi: note.midi - 12 * octaves })
    } else if (!dropShort || note.endSeconds - note.startSeconds >= STRAY_SECONDS) {
      fixed.push(note)
    }
  })
  return fixed
}

/**
 * How far the notes sit from concert pitch, in semitones, -0.5 to 0.5: the
 * mean of their pitches' fractions, around the circle, weighted by length.
 */
export const tuningOf = (notes: ReadonlyArray<ChartNote>): number => {
  let sine = 0
  let cosine = 0
  for (const note of notes) {
    const weight = note.endSeconds - note.startSeconds
    const angle = 2 * Math.PI * (note.midi - Math.round(note.midi))
    sine += weight * Math.sin(angle)
    cosine += weight * Math.cos(angle)
  }
  return sine === 0 && cosine === 0 ? 0 : Math.atan2(sine, cosine) / (2 * Math.PI)
}

/** Syllables in a word, roughly: its groups of vowels, at least one. */
export const syllablesOf = (word: string): number =>
  Math.max(1, word.match(/[aeiouyàáâãäåæèéêëìíîïòóôõöøùúûüýÿ]+/giu)?.length ?? 0)

interface Span {
  readonly start: number
  readonly end: number
}

/** The time `into` seconds into the singing `spans` hold. */
const timeInto = (spans: ReadonlyArray<Span>, into: number): number => {
  let left = into
  for (const span of spans) {
    const length = span.end - span.start
    if (left <= length) return span.start + left
    left -= length
  }
  return spans.at(-1)?.end ?? 0
}

/** Where the singing that goes on at `from` stops: at a rest, or at `until`. */
const singingFrom = (spans: ReadonlyArray<Span>, from: number, until: number): number => {
  let end = from
  for (const span of spans) {
    if (span.end <= from) continue
    if (span.start >= until || span.start > end + REST_SECONDS) break
    end = Math.max(end, span.end)
  }
  return Math.min(end, until)
}

/**
 * One line's words, timed over the notes sung between `start` and `end`
 * (and not before `notBefore`, where the line before it ends).
 */
export const timeWords = (
  texts: ReadonlyArray<string>,
  start: number,
  end: number,
  notes: ReadonlyArray<ChartNote>,
  notBefore = Number.NEGATIVE_INFINITY
): Array<ChartWord> => {
  if (texts.length === 0) return []
  const from = Math.max(start - LINE_LEAD_SECONDS, notBefore)
  const spans: Array<Span> = notes
    .filter((note) => note.endSeconds > from && note.startSeconds < end)
    .map((note) => ({ start: Math.max(from, note.startSeconds), end: Math.min(end, note.endSeconds) }))
  const syllables = texts.map(syllablesOf)
  const total = syllables.reduce((sum, count) => sum + count, 0)
  let starts: Array<number>
  let lineEnd: number
  const sungSeconds = spans.reduce((sum, span) => sum + span.end - span.start, 0)
  if (spans.length === 0 || sungSeconds < total * MIN_SUNG_SYLLABLE_SECONDS) {
    const each = Math.min(UNSUNG_SYLLABLE_SECONDS, (end - start) / total)
    let at = start
    starts = syllables.map((count) => {
      const wordStart = at
      at += count * each
      return wordStart
    })
    lineEnd = at
  } else {
    const sung = sungSeconds
    const onsets = spans.map((span) => span.start)
    let before = 0
    starts = syllables.map((count) => {
      const target = timeInto(spans, (before / total) * sung)
      before += count
      const nearest = onsets.reduce(
        (best, onset) => (Math.abs(onset - target) < Math.abs(best - target) ? onset : best),
        Number.POSITIVE_INFINITY
      )
      return Math.abs(nearest - target) <= SNAP_SECONDS ? nearest : target
    })
    lineEnd = spans.at(-1)?.end ?? end
  }
  // Each word at least a little after the one before, and inside the line.
  for (let i = 1; i < starts.length; i++) {
    starts[i] = Math.max(starts[i] ?? 0, (starts[i - 1] ?? 0) + MIN_WORD_SECONDS)
  }
  lineEnd = Math.max(lineEnd, (starts.at(-1) ?? start) + MIN_WORD_SECONDS)
  return texts.map((text, i) => {
    const wordStart = starts[i] ?? start
    const next = starts[i + 1] ?? lineEnd
    // A word ends with the singing it starts, not across a rest after it.
    const sungTo = sungSeconds < total * MIN_SUNG_SYLLABLE_SECONDS ? next : singingFrom(spans, wordStart, next)
    return {
      startSeconds: wordStart,
      endSeconds: Math.min(next, Math.max(sungTo, wordStart + MIN_WORD_SECONDS)),
      text
    }
  })
}

/**
 * The notes of a line that runs from `start` to `end`, as `@karaoke/dsp`'s
 * scorer counts them: those whose middles fall inside it, or up to
 * `LINE_LEAD_SECONDS` before it. Answers where they start in `notes` and how
 * many there are.
 */
export const lineNotes = (
  notes: ReadonlyArray<ChartNote>,
  start: number,
  end: number
): { readonly firstNote: number; readonly noteCount: number } => {
  const first = notes.findIndex((note) => middleOf(note) >= start - LINE_LEAD_SECONDS)
  if (first === -1) return { firstNote: notes.length, noteCount: 0 }
  let count = 0
  for (let i = first; i < notes.length; i++) {
    const note = notes[i]
    if (note === undefined || middleOf(note) >= end) break
    count++
  }
  return { firstNote: first, noteCount: count }
}

/**
 * A line's words where the alignment found them (`align.ts`). A run of
 * words it didn't hear (passed-over backing vocals in parentheses, or a
 * word with no letters, "12:30") is spread by syllables over the time
 * between the words around it, at most `UNHEARD_SYLLABLE_SECONDS` a
 * syllable; before the first word heard, it leads into it, not before
 * `notBefore`. Each word is held while its singing goes on, up to the next
 * word or `until`.
 */
export const alignedWords = (
  texts: ReadonlyArray<string>,
  aligned: AlignedLine,
  until: number,
  notes: ReadonlyArray<ChartNote>,
  notBefore = Number.NEGATIVE_INFINITY
): Array<ChartWord> => {
  const firstHeard = aligned.words.find((word) => word !== undefined)?.startSeconds ?? 0
  const starts: Array<number> = []
  const heardTo: Array<number> = []
  let i = 0
  while (i < texts.length) {
    const word = aligned.words[i]
    if (word !== undefined) {
      const before = starts[i - 1]
      starts.push(Math.max(before === undefined ? word.startSeconds : before + MIN_WORD_SECONDS, word.startSeconds))
      heardTo.push(word.endSeconds)
      i++
      continue
    }
    // A run of words not heard, i to j - 1.
    let j = i
    while (j < texts.length && aligned.words[j] === undefined) j++
    const syllables = texts.slice(i, j).map(syllablesOf)
    const total = syllables.reduce((sum, count) => sum + count, 0)
    const after = aligned.words[j]?.startSeconds ?? until
    let from: number
    let to: number
    if (i === 0) {
      to = firstHeard
      from = Math.max(notBefore, to - total * UNHEARD_SYLLABLE_SECONDS * 0.6)
    } else {
      from = Math.max(heardTo[i - 1] ?? 0, (starts[i - 1] ?? 0) + MIN_WORD_SECONDS)
      to = Math.min(after, from + total * UNHEARD_SYLLABLE_SECONDS)
    }
    const each = Math.max(0, to - from) / total
    let at = from
    syllables.forEach((count) => {
      const before = starts.at(-1)
      const start = before === undefined ? at : Math.max(at, before + MIN_WORD_SECONDS)
      starts.push(start)
      at += count * each
      heardTo.push(Math.max(start + MIN_WORD_SECONDS, at))
    })
    i = j
  }
  const lineStart = starts[0] ?? firstHeard
  const limit = Math.max(until, ...heardTo)
  const spans: Array<Span> = notes
    .filter((note) => note.endSeconds > lineStart && note.startSeconds < limit)
    .map((note) => ({ start: Math.max(lineStart, note.startSeconds), end: Math.min(limit, note.endSeconds) }))
  return texts.map((text, w) => {
    const startSeconds = starts[w] ?? lineStart
    const next = starts[w + 1] ?? limit
    const heard = Math.max(heardTo[w] ?? startSeconds, startSeconds + MIN_WORD_SECONDS)
    return {
      startSeconds,
      endSeconds: Math.min(next, Math.max(singingFrom(spans, startSeconds, next), heard)),
      text
    }
  })
}

/**
 * The lyrics' sung lines, each timed word by word, with its notes. With
 * `aligned`, a line found in the singing takes its words' times from there,
 * and the rest are moved by the song's offset, then timed over the notes.
 */
export const linesOf = (
  lyricLines: ReadonlyArray<LyricLine>,
  notes: ReadonlyArray<ChartNote>,
  durationSeconds: number,
  aligned?: AlignedLyrics
): Array<ChartLine> => sourcedLines(lyricLines, notes, durationSeconds, aligned).map(({ line }) => line)

/** `linesOf`, each line with whether the alignment found it in the singing. */
const sourcedLines = (
  lyricLines: ReadonlyArray<LyricLine>,
  notes: ReadonlyArray<ChartNote>,
  durationSeconds: number,
  aligned?: AlignedLyrics
): Array<{ readonly line: ChartLine; readonly found: boolean }> => {
  const offset = aligned?.offsetSeconds ?? 0
  /** Where a line starts: where it was found, else LRCLIB's time moved by the offset. */
  const startOf = (index: number): number | undefined => {
    const line = lyricLines[index]
    if (line === undefined) return undefined
    const found = aligned?.lines[index]?.words.find((word) => word !== undefined)
    return found?.startSeconds ?? line.startSeconds + offset
  }
  const lines: Array<ChartLine> = []
  const sourced: Array<{ readonly line: ChartLine; readonly found: boolean }> = []
  lyricLines.forEach((line, index) => {
    const start = startOf(index) ?? line.startSeconds
    const end = startOf(index + 1) ?? Math.min(durationSeconds, start + LAST_LINE_SECONDS)
    let words: Array<ChartWord>
    const found = aligned?.lines[index]
    const timed = line.words
      .filter((word) => word.text.trim() !== "")
      .map((word) => ({ text: word.text, startSeconds: word.startSeconds + offset }))
    if (found !== undefined) {
      words = alignedWords(wordsOf(line.text), found, end, notes, lines.at(-1)?.endSeconds)
    } else if (timed.length > 0) {
      const lastSung = notes.filter((note) => note.startSeconds < end && note.endSeconds > start).at(-1)?.endSeconds
      const lineEnd = Math.min(end, Math.max(lastSung ?? 0, (timed.at(-1)?.startSeconds ?? 0) + 0.5))
      words = timed.map((word, i) => ({
        startSeconds: word.startSeconds,
        endSeconds: timed[i + 1]?.startSeconds ?? lineEnd,
        text: word.text.trim()
      }))
    } else {
      words = timeWords(wordsOf(line.text), start, end, notes, lines.at(-1)?.endSeconds)
    }
    const first = words[0]
    const last = words.at(-1)
    if (first === undefined || last === undefined) return
    const chartLine = {
      startSeconds: first.startSeconds,
      endSeconds: last.endSeconds,
      words,
      ...lineNotes(notes, first.startSeconds, last.endSeconds)
    }
    lines.push(chartLine)
    sourced.push({ line: chartLine, found: found !== undefined })
  })
  return sourced
}

/**
 * The notes, fitted to the words sung over them (each word's start and
 * end, in order). For each word that doesn't start near a note's start:
 *
 * - a note it starts inside, on one pitch with the word before, is cut in
 *   two at the quietest frame near the word's start (the consonant between
 *   the syllables), so each word has its own note to sing, as on a
 *   hand-made chart;
 * - a word no note touches, but with voiced frames of its own (sung softer
 *   than the notes' gate, or too short for a note on its own), gets a note
 *   of them, at the pitch they hold.
 */
export const fitNotesToWords = (
  notes: ReadonlyArray<ChartNote>,
  words: ReadonlyArray<{ readonly startSeconds: number; readonly endSeconds: number }>,
  track: PitchTrack
): Array<ChartNote> => {
  const fitted = [...notes]
  const rate = track.frameRate
  const tuning = tuningOf(notes)
  const frameAt = (seconds: number) => Math.max(0, Math.min(track.midi.length - 1, Math.round(seconds * rate)))
  for (const word of words) {
    const start = word.startSeconds
    if (fitted.some((note) => Math.abs(note.startSeconds - start) <= WORD_NOTE_SECONDS)) continue
    const inside = fitted.findIndex(
      (note) => note.startSeconds + WORD_NOTE_SECONDS < start && start < note.endSeconds - WORD_NOTE_SECONDS
    )
    const note = fitted[inside]
    if (note !== undefined) {
      let cutFrame = frameAt(start)
      for (let t = frameAt(start - CUT_SEARCH_SECONDS); t <= frameAt(start + CUT_SEARCH_SECONDS); t++) {
        if ((track.rms[t] ?? Number.POSITIVE_INFINITY) < (track.rms[cutFrame] ?? Number.POSITIVE_INFINITY)) cutFrame = t
      }
      const cut = cutFrame / rate
      if (cut - note.startSeconds < MIN_CUT_SECONDS || note.endSeconds - cut < MIN_CUT_SECONDS) continue
      fitted.splice(inside, 1, { ...note, endSeconds: cut }, { ...note, startSeconds: cut })
      continue
    }
    if (fitted.some((other) => other.endSeconds > start && other.startSeconds < word.endSeconds)) continue
    const voiced: Array<number> = []
    let first = -1
    let last = -1
    for (let t = frameAt(start); t < frameAt(word.endSeconds); t++) {
      const midi = track.midi[t] ?? Number.NaN
      if (Number.isNaN(midi)) continue
      voiced.push(midi)
      if (first < 0) first = t
      last = t
    }
    if (voiced.length < MIN_WORD_FRAMES) continue
    const from = first / rate - start <= WORD_LEAD_SECONDS ? start : first / rate
    const added = { startSeconds: from, endSeconds: (last + 1) / rate, midi: heldPitch(voiced, tuning) }
    const at = fitted.findIndex((other) => other.startSeconds > from)
    fitted.splice(at === -1 ? fitted.length : at, 0, added)
  }
  return fitted
}

/** A song's chart in its own key, as it is kept: the API's `Chart` without the song and key. */
export type SongChart = Omit<Chart, "videoId" | "keyShift">

/**
 * The chart of a song in its own key: its notes, and its lines when it has
 * timed lyrics, lined up with the singing when the vocals' `letters` were
 * heard.
 */
export const chartOf = (
  track: PitchTrack,
  lyricLines: ReadonlyArray<LyricLine> | null,
  letters: Letters | null = null
): SongChart => {
  const heard = notesOf(track)
  const durationSeconds = track.midi.length / track.frameRate
  const heardLetters =
    lyricLines === null || letters === null
      ? undefined
      : alignLyrics(
          letters,
          lyricLines,
          durationSeconds,
          heard.map((note) => note.startSeconds)
        )
  // Where the alignment found the lines, a note a syllable; elsewhere the notes heard, fitted to the words.
  const sung = lyricLines === null || heardLetters === undefined ? [] : syllablesSung(lyricLines, heardLetters, track)
  const aligned = heardLetters === undefined ? undefined : startingWhereSung(heardLetters, sung)
  const timed = lyricLines === null ? [] : sourcedLines(lyricLines, heard, durationSeconds, aligned)
  const { notes: ownRaw, claimed } = notesOfSyllables(track, sung, tuningOf(heard))
  const own =
    X.segPitch === true
      ? ownRaw.map((note) => {
          let best: ChartNote | undefined
          let most = 0
          for (const other of heard) {
            const overlap = Math.min(note.endSeconds, other.endSeconds) - Math.max(note.startSeconds, other.startSeconds)
            if (overlap > most) {
              most = overlap
              best = other
            }
          }
          return best === undefined || most < (X.segPitchShare ?? 0) * (note.endSeconds - note.startSeconds)
            ? note
            : { ...note, midi: best.midi }
        })
      : X.segParts === true
        ? ownRaw.flatMap((note) => {
            const under = heard.filter(
              (other) => other.endSeconds > note.startSeconds && other.startSeconds < note.endSeconds
            )
            if (under.length === 0) return [note]
            const minPart = X.minPart ?? 0.1
            const pieces: Array<ChartNote> = []
            let from = note.startSeconds
            let midi = under[0]?.midi ?? note.midi
            for (let k = 1; k < under.length; k++) {
              const other = under[k]
              if (other === undefined) continue
              const cut = other.startSeconds
              if (
                Math.abs(other.midi - midi) >= (X.partSemis ?? 0.7) &&
                cut - from >= minPart &&
                note.endSeconds - cut >= minPart
              ) {
                pieces.push({ startSeconds: from, endSeconds: cut, midi })
                from = cut
                midi = other.midi
              } else if (cut - from < minPart && pieces.length === 0 && X.scoopToNext !== false) {
                midi = other.midi
              }
            }
            pieces.push({ startSeconds: from, endSeconds: note.endSeconds, midi })
            return pieces
          })
        : ownRaw
  const elsewhere = fitNotesToWords(
    notesOutside(heard, claimed),
    timed.flatMap(({ line, found }) => (found ? [] : line.words)),
    track
  )
  if (X.keepHeard !== undefined) X.keepHeard.notes = heard
  X.lineSpans = timed.map(({ line, found }) => [line.startSeconds, line.endSeconds, found])
  const clipped = (notes: ReadonlyArray<ChartNote>): Array<ChartNote> => {
    if (X.runs === true) {
      // The segmentation's voice, as runs of notes with gaps shorter than `gap` joined.
      const gap = X.gap ?? 0.05
      const runs: Array<{ start: number; end: number }> = []
      for (const other of heard) {
        const last = runs.at(-1)
        if (last !== undefined && other.startSeconds - last.end < gap) last.end = Math.max(last.end, other.endSeconds)
        else runs.push({ start: other.startSeconds, end: other.endSeconds })
      }
      return notes.flatMap((note) => {
        const inside = runs.filter((run) => run.end > note.startSeconds && run.start < note.endSeconds)
        if (inside.length === 0) return X.dropUnheard === true ? [] : [note]
        const firstRun = inside[0]
        if (firstRun === undefined) return [note]
        const kept: Array<ChartNote> = [
          {
            ...note,
            startSeconds: X.clipStart === true ? Math.max(note.startSeconds, firstRun.start) : note.startSeconds,
            endSeconds: Math.max(Math.min(note.endSeconds, firstRun.end), note.startSeconds + (X.minLen ?? 0.08))
          }
        ]
        for (const run of inside.slice(1)) {
          const from = run.start
          const to = Math.min(note.endSeconds, run.end)
          if (X.restNotes === true && to - from >= (X.restMin ?? 0.15)) kept.push({ ...note, startSeconds: from, endSeconds: to })
          else if (X.extendTo === true) {
            const lastKept = kept.at(-1)
            if (lastKept !== undefined) kept[kept.length - 1] = { ...lastKept, endSeconds: to }
          }
        }
        return kept
      })
    }
    if (X.clipEnd !== true && X.clipStart !== true) return [...notes]
    return notes.flatMap((note) => {
      const under = heard.filter((other) => other.endSeconds > note.startSeconds && other.startSeconds < note.endSeconds)
      if (under.length === 0) return X.dropUnheard === true ? [] : [note]
      const first = Math.max(note.startSeconds, under[0]?.startSeconds ?? note.startSeconds)
      const last = Math.min(note.endSeconds, under.at(-1)?.endSeconds ?? note.endSeconds)
      const startSeconds = X.clipStart === true ? first : note.startSeconds
      const endSeconds = X.clipEnd === true ? Math.max(last, startSeconds + (X.minLen ?? 0.08)) : note.endSeconds
      return [{ ...note, startSeconds, endSeconds: Math.min(endSeconds, note.endSeconds) }]
    })
  }
  if (X.tag === true) {
    for (const note of own) (note as { src?: string }).src = "syl"
    for (const note of elsewhere) (note as { src?: string }).src ??= "seg"
  }
  const combined =
    X.fromSeg === true
      ? fitNotesToSyllables(
          track,
          ((fitted: Array<ChartNote>) =>
            X.retimeFirst === undefined
              ? fitted
              : retimeNotes(fitted, track, {
                  words: timed
                    .flatMap(({ line }) => line.words)
                    .map((word) => ({ startSeconds: word.startSeconds, syllables: syllableCount(word.text) })),
                  joinScoops: X.retimeFirst !== "vowels"
                }))(
            X.noWordFit === true
              ? heard
              : fitNotesToWords(
                  heard,
                  timed.flatMap(({ line, found }) => (found ? [] : line.words)),
                  track
                )
          ),
          sung,
          own,
          claimed
        )
      : [...clipped(own), ...elsewhere].sort((a, b) => a.startSeconds - b.startSeconds)
  // The tracker's octave errors are put right among the syllables' notes too; none is dropped: its syllable is sung.
  const retimeWords = timed
    .flatMap(({ line }) => line.words)
    .map((word) => ({ startSeconds: word.startSeconds, syllables: syllableCount(word.text) }))
  const retimed =
    X.retime === undefined
      ? combined
      : retimeNotes(combined, track, { words: retimeWords, joinScoops: X.retime !== "vowels" })
  let notes = fixStrays(fixOctaveSlips(retimed), false)
  if (X.endTrim !== undefined || X.fadeShare !== undefined) {
    notes = notes.map((note, i) => {
      const next = notes[i + 1]
      const beforeRest = next === undefined || next.startSeconds - note.endSeconds > 0.05
      if (!beforeRest && X.trimAll !== true) return note
      let end = note.endSeconds
      if (X.fadeShare !== undefined) {
        const rate = track.frameRate
        const from = Math.round(note.startSeconds * rate)
        const to = Math.round(note.endSeconds * rate)
        let peak = 0
        for (let t = from; t < to; t++) peak = Math.max(peak, track.rms[t] ?? 0)
        let last = to - 1
        while (last > from && (track.rms[last] ?? 0) < X.fadeShare * peak) last--
        end = Math.min(end, (last + 1) / rate)
      }
      if (X.endTrim !== undefined) end = Math.min(end, note.endSeconds - X.endTrim)
      return { ...note, endSeconds: Math.max(end, note.startSeconds + Math.min(0.08, note.endSeconds - note.startSeconds)) }
    })
  }
  if (X.round === true) {
    const t = tuningOf(notes)
    notes = notes.map((note) => ({ ...note, midi: Math.round(note.midi - t) + t }))
  }
  const lengths = notes.map((note) => note.endSeconds - note.startSeconds)
  const pitches = notes.map((note) => note.midi)
  return {
    tuning: tuningOf(notes),
    low: notes.length > 0 ? weightedQuantile(pitches, lengths, 0.03) : DEFAULT_LOW,
    high: notes.length > 0 ? weightedQuantile(pitches, lengths, 0.97) : DEFAULT_HIGH,
    notes,
    // Each line's notes again, as the words added and cut some.
    lines: timed.map(({ line }) => ({ ...line, ...lineNotes(notes, line.startSeconds, line.endSeconds) }))
  }
}

/** The song's chart as the API answers it, its notes moved by `keyShift` semitones. */
export const chartFor = (videoId: SongId, chart: SongChart, keyShift: KeyShift): Chart => {
  const { low, high, notes } = transposeSemitones(chart, keyShift)
  return { videoId, keyShift, tuning: chart.tuning, low, high, notes, lines: chart.lines }
}

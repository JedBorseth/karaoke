import type { ChartNote, LyricLine } from "@karaoke/api"
import { type AlignedLyrics, wordsOf } from "./align.ts"
import { sungSyllables } from "./syllables.ts"
import type { PitchTrack } from "./track.ts"

/*
 * The melody's notes from the syllables that are sung, where the lyrics
 * were lined up with the singing (`align.ts`): a person charting a song
 * writes a note a syllable, and more only where a syllable is carried over
 * several pitches. So the lyrics say how many notes there are, the
 * alignment's letters say when each syllable starts, and the pitch track
 * says how long it is held and on what pitch.
 *
 * Against hand-made charts, a syllable's first letter as the alignment
 * heard it is within 100 ms of the note's start for 84% of syllables; the
 * nearest note cut from the pitch track alone (`notesOf`) for 62%. Snapping
 * the letter's time to where the voice starts or the pitch moves doesn't
 * come closer, so the letter's time is the note's start as it is.
 *
 * Where no line was found (no lyrics, a line the model wasn't sure of,
 * backing vocals in parentheses, singing between the lines) the notes cut
 * from the pitch track stay: `notesOutside`.
 */

const env = (name: string, otherwise: number): number => Number(process.env[name] ?? otherwise)

/** A syllable's note ends where the voice rests this long. */
const REST_SECONDS = env("SYL_REST", 0.2)
/** A syllable needs this many pitched frames to say what its pitch is. */
const MIN_FRAMES = env("SYL_MINFRAMES", 2)
/** The shortest note. */
const MIN_NOTE_SECONDS = 0.08
/** A syllable with no voice this long after it starts isn't sung where it was heard. */
const VOICE_WITHIN_SECONDS = env("SYL_VOICEWITHIN", 0.3)
/** A note cut from the pitch track is kept outside the syllables' notes when this much of it is left. */
const MIN_OUTSIDE_SECONDS = env("SYL_MINOUT", 0.15)
/** Semitones from the pitch a syllable holds that count as a second one. */
const PART_SEMITONES = env("SYL_PART_ST", 1)
/** A second pitch held this long is a note of its own (a melisma); shorter is a scoop, a fall or vibrato. */
const PART_HOLD_SECONDS = env("SYL_PART_HOLD", 0.1)
/** Each part of a syllable carried over several pitches is at least this long. */
const MIN_PART_SECONDS = env("SYL_PART_MIN", 0.12)
/** Parts this close in pitch are one. */
const SAME_PART_SEMITONES = env("SYL_PART_SAME", 0.7)
/** A first part shorter than this, a step of at most `SCOOP_SEMITONES` below a longer one, is the scoop into it. */
const SCOOP_SECONDS = env("SYL_SCOOP", 0)
const SCOOP_SEMITONES = env("SYL_SCOOP_ST", 3.5)
/** A last part shorter than this, below a longer one, is the fall off it. */
const FALL_SECONDS = env("SYL_FALL", 0)
/** A syllable with no voice of its own, starting this soon after the voice before it stops, was sung at that voice's end. */
const TAIL_GAP_SECONDS = env("SYL_TAIL_GAP", 0.08)
/** Where it starts is looked for this far back in the note before it. */
const TAIL_SEARCH_SECONDS = env("SYL_TAIL_SEARCH", 0.2)
/** The voice dips between two syllables to this share of what it is either side. */
const DIP_SHARE = env("SYL_DIP", 0.8)
/** A syllable with no pitch to be heard is as long as this at most, at the pitch of the note nearest it within `NEIGHBOUR_SECONDS`. */
const UNPITCHED_SECONDS = env("SYL_UNPITCHED", 0.2)
const NEIGHBOUR_SECONDS = env("SYL_NEIGHBOUR", 1)

export interface SungSyllable {
  readonly startSeconds: number
  /** The lyric line it is in. */
  readonly line: number
  /** Whether words that weren't heard come between it and the next: what is sung there isn't its to speak for. */
  readonly gapAfter: boolean
}

/** Which of a line's words are in parentheses: backing vocals, ad-libs. */
export const inParentheses = (words: ReadonlyArray<string>): Array<boolean> => {
  let depth = 0
  return words.map((word) => {
    if (word.startsWith("(")) depth++
    const inside = depth > 0
    if (word.endsWith(")") && depth > 0) depth--
    return inside
  })
}

/**
 * When each syllable of the lines the alignment found is sung, in order.
 * Words in parentheses are left out: they are sung behind the lead or
 * between its lines, and a hand-made chart follows the lead.
 */
export const syllablesSung = (lyricLines: ReadonlyArray<LyricLine>, aligned: AlignedLyrics): Array<SungSyllable> => {
  const sung: Array<SungSyllable> = []
  const gapBefore = () => {
    const last = sung.at(-1)
    if (last !== undefined) sung[sung.length - 1] = { ...last, gapAfter: true }
  }
  lyricLines.forEach((line, index) => {
    const found = aligned.lines[index]
    if (found === undefined) return
    const words = wordsOf(line.text)
    const backing = process.env.SYL_PARENS === "keep" ? words.map(() => false) : inParentheses(words)
    words.forEach((text, word) => {
      const heard = found.words[word]
      if (heard === undefined || backing[word] === true) {
        gapBefore()
        return
      }
      for (const syllable of sungSyllables(text)) {
        const at = heard.letterSeconds[syllable.letter]
        if (at === undefined) continue
        const before = sung.at(-1)?.startSeconds ?? Number.NEGATIVE_INFINITY
        if (at > before) sung.push({ startSeconds: at, line: index, gapAfter: false })
      }
    })
  })
  return sung
}

const median = (values: ReadonlyArray<number>): number => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}

/**
 * The pitch a stretch of frames holds: the semitone (around `tuning`) the
 * most frames sit on, and the median of those frames, so a scoop into the
 * note or a slide out of it doesn't pull it off.
 */
export const heldPitch = (values: ReadonlyArray<number>, tuning: number): number => {
  const counts = new Map<number, Array<number>>()
  for (const value of values) {
    const step = Math.round(value - tuning)
    counts.set(step, [...(counts.get(step) ?? []), value])
  }
  let best: Array<number> = []
  for (const held of counts.values()) if (held.length > best.length) best = held
  return median(best)
}

interface Part {
  /** Frames `from` to `to` (exclusive). */
  from: number
  to: number
  midi: number
}

/**
 * The pitches the voice settles on between frames `from` and `to`, in turn:
 * one, unless it moves `PART_SEMITONES` away and holds there. What is too
 * short to be a note goes to the part beside it: a scoop into the note to
 * the note, a fall off it to the note before.
 */
export const partsOf = (track: PitchTrack, from: number, to: number, tuning: number): Array<Part> => {
  const rate = track.frameRate
  const pitched: Array<{ readonly t: number; readonly midi: number }> = []
  for (let t = from; t < to; t++) {
    const midi = track.midi[t] ?? Number.NaN
    if (!Number.isNaN(midi)) pitched.push({ t, midi })
  }
  if (pitched.length === 0) return []
  // Each frame's pitch, the median of the pitched frames around it.
  const smooth = pitched.map((_, i) => median(pitched.slice(Math.max(0, i - 2), i + 3).map((frame) => frame.midi)))
  const holdFrames = Math.max(1, Math.round(PART_HOLD_SECONDS * rate))
  const runs: Array<{ from: number; to: number }> = []
  let start = 0
  let pending = -1
  for (let i = 1; i < pitched.length; i++) {
    const held = median(smooth.slice(Math.max(start, (pending === -1 ? i : pending) - 15), pending === -1 ? i : pending))
    if (Math.abs((smooth[i] ?? 0) - held) > PART_SEMITONES) {
      if (pending === -1) pending = i
      if ((pitched[i]?.t ?? 0) - (pitched[pending]?.t ?? 0) + 1 >= holdFrames) {
        runs.push({ from: start, to: pending })
        start = pending
        pending = -1
      }
    } else pending = -1
  }
  runs.push({ from: start, to: pitched.length })
  const pitchOf = (a: number, b: number) =>
    heldPitch(
      pitched.slice(a, b).map((frame) => frame.midi),
      tuning
    )
  let parts: Array<Part & { a: number; b: number }> = runs.map((run) => ({
    a: run.from,
    b: run.to,
    from: pitched[run.from]?.t ?? from,
    to: (pitched[run.to - 1]?.t ?? from) + 1,
    midi: pitchOf(run.from, run.to)
  }))
  const join = (i: number, j: number, keep: number) => {
    const first = parts[Math.min(i, j)]
    const second = parts[Math.max(i, j)]
    const kept = parts[keep]
    if (first === undefined || second === undefined || kept === undefined) return
    const joined = { a: first.a, b: second.b, from: first.from, to: second.to, midi: kept.midi }
    parts = [...parts.slice(0, Math.min(i, j)), joined, ...parts.slice(Math.max(i, j) + 1)]
  }
  const minFrames = Math.round(MIN_PART_SECONDS * rate)
  for (;;) {
    // The shortest part too short to be a note joins the part beside it.
    let short = -1
    parts.forEach((part, i) => {
      const length = part.to - part.from
      if (length < minFrames && (short === -1 || length < (parts[short]?.to ?? 0) - (parts[short]?.from ?? 0))) short = i
    })
    if (short === -1 || parts.length === 1) break
    const part = parts[short]
    const before = parts[short - 1]
    const after = parts[short + 1]
    if (part === undefined) break
    if (before === undefined) join(short, short + 1, short + 1)
    else if (after === undefined) join(short - 1, short, short - 1)
    else if (Math.abs(before.midi - part.midi) <= Math.abs(after.midi - part.midi)) join(short - 1, short, short - 1)
    else join(short, short + 1, short + 1)
  }
  // A short step up into a longer note is a scoop; a short step down off one, a fall.
  const scoop = parts[0]
  const into = parts[1]
  if (
    scoop !== undefined &&
    into !== undefined &&
    scoop.to - scoop.from < SCOOP_SECONDS * rate &&
    into.to - into.from > scoop.to - scoop.from &&
    into.midi > scoop.midi &&
    into.midi - scoop.midi <= SCOOP_SEMITONES
  ) {
    join(0, 1, 1)
  }
  const fall = parts.at(-1)
  const off = parts.at(-2)
  if (
    fall !== undefined &&
    off !== undefined &&
    fall.to - fall.from < FALL_SECONDS * rate &&
    off.to - off.from > fall.to - fall.from &&
    fall.midi < off.midi
  ) {
    join(parts.length - 2, parts.length - 1, parts.length - 2)
  }
  for (let i = parts.length - 2; i >= 0; i--) {
    const part = parts[i]
    const after = parts[i + 1]
    if (part === undefined || after === undefined) continue
    if (Math.abs(part.midi - after.midi) < SAME_PART_SEMITONES) {
      join(i, i + 1, part.to - part.from >= after.to - after.from ? i : i + 1)
      const joined = parts[i]
      if (joined !== undefined) joined.midi = pitchOf(joined.a, joined.b)
    }
  }
  return parts.map(({ from, to, midi }) => ({ from, to, midi }))
}

interface Voice {
  /** The syllable's first and last pitched frames; -1 when it has none. */
  first: number
  last: number
  count: number
}

/** Where the voice dips most between frames `from` and `to`, when it dips to `DIP_SHARE` of what it is either side; else -1. */
const dipIn = (track: PitchTrack, from: number, to: number, runFrom: number, runTo: number): number => {
  let lowest = -1
  for (let t = from; t < to; t++) {
    if (lowest === -1 || (track.rms[t] ?? 0) < (track.rms[lowest] ?? 0)) lowest = t
  }
  if (lowest === -1) return -1
  let before = 0
  let after = 0
  for (let t = runFrom; t < lowest; t++) before = Math.max(before, track.rms[t] ?? 0)
  for (let t = lowest + 1; t < runTo; t++) after = Math.max(after, track.rms[t] ?? 0)
  return (track.rms[lowest] ?? 0) <= DIP_SHARE * Math.min(before, after) ? lowest : -1
}

/**
 * The syllables' notes, and the time they speak for (`claimed`, spans in
 * order): each syllable's note runs from where it starts to where its
 * voice rests or the next syllable starts, at the pitch it holds, and is
 * more than one note where it settles on more than one pitch.
 *
 * A syllable with no voice of its own that starts right where the voice
 * before it stops was sung at the end of that voice (the model hears a
 * short "a" or "is" late, in the consonant after it): it takes the end of
 * the note before, from where the voice dips between them. One with no
 * pitch to be heard at all (whispered, spoken) gets a short note at the
 * pitch of the note nearest it.
 */
export const notesOfSyllables = (
  track: PitchTrack,
  sung: ReadonlyArray<SungSyllable>,
  tuning: number,
  debug?: Array<string>
): { readonly notes: Array<ChartNote>; readonly claimed: Array<readonly [number, number]> } => {
  const rate = track.frameRate
  const frames = track.midi.length
  const restFrames = Math.round(REST_SECONDS * rate)
  const starts = sung.map((syllable) => syllable.startSeconds)
  const nextOf = (i: number) => starts[i + 1] ?? Number.POSITIVE_INFINITY
  const voiceIn = (startSeconds: number, nextSeconds: number): Voice => {
    const from = Math.max(0, Math.round(startSeconds * rate))
    const to = Math.min(frames, Math.round(nextSeconds * rate))
    const voice: Voice = { first: -1, last: -1, count: 0 }
    for (let t = from; t < to; t++) {
      if (Number.isNaN(track.midi[t] ?? Number.NaN)) {
        if (voice.first === -1 ? (t - from) / rate > VOICE_WITHIN_SECONDS : t - voice.last > restFrames) break
        continue
      }
      if (voice.first === -1) voice.first = t
      voice.last = t
      voice.count++
    }
    return voice
  }
  const voices = sung.map((syllable, i) => voiceIn(syllable.startSeconds, nextOf(i)))
  const stolen = new Set<number>()
  // A syllable with no voice takes the end of the voice before it.
  if (process.env.SYL_TAIL !== "off") {
    sung.forEach((_, i) => {
      const voice = voices[i]
      const before = voices[i - 1]
      const start = starts[i] ?? 0
      if (voice === undefined || before === undefined || voice.count >= MIN_FRAMES || before.count < MIN_FRAMES) return
      const beforeEnd = (before.last + 1) / rate
      if (start - beforeEnd > TAIL_GAP_SECONDS) return
      const beforeStart = starts[i - 1] ?? 0
      const minFrames = Math.round(MIN_NOTE_SECONDS * rate)
      const searchFrom = Math.max(before.first + minFrames, Math.round((beforeEnd - TAIL_SEARCH_SECONDS) * rate))
      const searchTo = before.last + 1 - Math.round(minFrames / 2)
      if (searchTo <= searchFrom) return
      let cut = dipIn(track, searchFrom, searchTo, before.first, before.last + 1)
      if (cut === -1) {
        // No dip: the last third of the voice before, at most the search's length.
        const length = before.last + 1 - Math.max(before.first, Math.round(beforeStart * rate))
        cut = Math.max(searchFrom, before.last + 1 - Math.round(length / 3))
      }
      stolen.add(i)
      starts[i] = cut / rate
      voices[i - 1] = voiceIn(beforeStart, cut / rate)
      voices[i] = voiceIn(cut / rate, nextOf(i))
    })
  }
  const notes: Array<ChartNote> = []
  const claimed: Array<[number, number]> = []
  const unpitched: Array<number> = []
  const sources: Array<string> = []
  sung.forEach((syllable, i) => {
    const start = starts[i] ?? syllable.startSeconds
    const next = nextOf(i)
    const voice = voices[i]
    let end = start
    if (voice !== undefined && voice.count >= MIN_FRAMES) {
      end = Math.min(next, Math.max((voice.last + 1) / rate, start + MIN_NOTE_SECONDS))
      const parts = process.env.SYL_PARTS === "off" ? [] : partsOf(track, voice.first, voice.last + 1, tuning)
      if (parts.length <= 1) {
        const values: Array<number> = []
        for (let t = voice.first; t <= voice.last; t++) {
          const midi = track.midi[t] ?? Number.NaN
          if (!Number.isNaN(midi)) values.push(midi)
        }
        sources.push(stolen.has(i) ? "tail" : "syllable")
        notes.push({ startSeconds: start, endSeconds: end, midi: heldPitch(values, tuning) })
      } else {
        parts.forEach((part, k) => {
          const from = k === 0 ? start : part.from / rate
          const to = k === parts.length - 1 ? end : (parts[k + 1]?.from ?? part.to) / rate
          if (to > from) {
            sources.push(k === 0 ? "syllable-first" : "part")
            notes.push({ startSeconds: from, endSeconds: to, midi: part.midi })
          }
        })
      }
    } else if (UNPITCHED_SECONDS > 0) {
      end = Math.min(next, start + UNPITCHED_SECONDS)
      if (end - start >= MIN_NOTE_SECONDS) {
        unpitched.push(notes.length)
        sources.push("unpitched")
        notes.push({ startSeconds: start, endSeconds: end, midi: Number.NaN })
      }
    }
    // Up to the next syllable of its line, what is heard is this syllable's or nobody's.
    const nextSyllable = sung[i + 1]
    const until =
      nextSyllable !== undefined && nextSyllable.line === syllable.line && !syllable.gapAfter && process.env.SYL_CLAIM !== "notes"
        ? next
        : end
    const last = claimed.at(-1)
    if (last !== undefined && last[1] >= start) last[1] = Math.max(last[1], until)
    else if (until > start) claimed.push([start, until])
  })
  // A syllable without a pitch is sung at its neighbour's: the note nearest it in time.
  const pitchedNotes = notes.filter((note) => !Number.isNaN(note.midi))
  for (const index of unpitched) {
    const note = notes[index]
    if (note === undefined) continue
    let nearest: ChartNote | undefined
    let gap = NEIGHBOUR_SECONDS
    for (const other of pitchedNotes) {
      const between = Math.max(note.startSeconds - other.endSeconds, other.startSeconds - note.endSeconds, 0)
      if (between < gap) {
        gap = between
        nearest = other
      }
    }
    notes[index] = { ...note, midi: nearest?.midi ?? Number.NaN }
  }
  if (debug !== undefined) notes.forEach((note, k) => !Number.isNaN(note.midi) && debug.push(sources[k] ?? "?"))
  return { notes: notes.filter((note) => !Number.isNaN(note.midi)), claimed }
}

/**
 * What is left of `heard` (the notes cut from the pitch track) outside
 * `claimed` spans of time (each `[start, end]`, in order), where the
 * syllables have their own notes: the parts of each note that no span
 * covers, when long enough to be a note.
 */
export const notesOutside = (
  heard: ReadonlyArray<ChartNote>,
  claimed: ReadonlyArray<readonly [number, number]>
): Array<ChartNote> => {
  const left: Array<ChartNote> = []
  for (const note of heard) {
    let from = note.startSeconds
    for (const [start, end] of claimed) {
      if (end <= from) continue
      if (start >= note.endSeconds) break
      if (start - from >= MIN_OUTSIDE_SECONDS) left.push({ ...note, startSeconds: from, endSeconds: start })
      from = Math.max(from, end)
    }
    if (note.endSeconds - from >= MIN_OUTSIDE_SECONDS) left.push({ ...note, startSeconds: from })
  }
  return left
}

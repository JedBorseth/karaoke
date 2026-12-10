import type { ChartNote, LyricLine } from "@karaoke/api"
import { type AlignedLyrics, wordsOf } from "./align.ts"
import { sungSyllables } from "./syllables.ts"
import type { PitchTrack } from "./track.ts"

/*
 * The melody's notes from the syllables that are sung, where the lyrics
 * were lined up with the singing (`align.ts`): a person charting a song
 * writes a note a syllable, and more only where a syllable is carried over
 * several pitches (a melisma). So the lyrics say how many notes there are
 * (`syllables.ts`), the alignment's letters say when each syllable starts,
 * and the pitch track says where its voice starts, how long it is held and
 * on what pitch.
 *
 * Against hand-made charts, a syllable's start found this way is within
 * 100 ms of the note's for 86% of syllables (92% once each chart's own
 * drift against our copy of the song is taken out); the nearest note cut
 * from the pitch track alone (`notesOf` in `chart.ts`) for 62%.
 *
 * Where no line was found (no lyrics, a line the model wasn't sure of,
 * backing vocals in parentheses, singing between the lines) the notes cut
 * from the pitch track stay: `notesOutside`.
 */

/** A syllable's note ends where the voice rests this long. */
const REST_SECONDS = 0.15
/** A syllable needs this many pitched frames to say what its pitch is. */
const MIN_FRAMES = 2
/** The shortest note. */
const MIN_NOTE_SECONDS = 0.08
/** A syllable with no voice this long after it starts has none of its own. */
const VOICE_WITHIN_SECONDS = 0.3
/** A note cut from the pitch track is kept outside the syllables' notes when this much of it is left. */
const MIN_OUTSIDE_SECONDS = 0.15

/** Semitones from the pitch a syllable holds that count as a second one. */
const PART_SEMITONES = 1
/** A second pitch held this long is a note of its own (a melisma); shorter is a scoop, a fall or vibrato. */
const PART_HOLD_SECONDS = 0.15
/** Each part of a syllable carried over several pitches is at least this long. */
const MIN_PART_SECONDS = 0.12
/** Parts this close in pitch are one. */
const SAME_PART_SEMITONES = 0.7
/**
 * Parts further apart than this aren't a melisma but the tracker's leap (an
 * octave slip, the harmony's line): people carry a syllable by steps (of
 * 339 carried notes in seven hand-made charts, none moved more than 5).
 */
const LEAP_SEMITONES = 5.5
/** A first part shorter than this, at most `SCOOP_SEMITONES` below a longer one, is the scoop into it. */
const SCOOP_SECONDS = 0.2
const SCOOP_SEMITONES = 3.5

/** The voice within this long before a syllable makes it one sung straight on from the one before. */
const LEGATO_SECONDS = 0.05
/** After a silence, a syllable's voice is looked for this long after its first letter. */
const ONSET_REACH_SECONDS = 0.2
/**
 * How late the model hears a word's first vowel when it is sung straight on
 * from the word before (the median over seven charted songs was 56 ms, and
 * late in every one).
 */
const LATE_VOWEL_SECONDS = 0.05
/** Syllables are at least this far apart. */
const MIN_APART_SECONDS = 0.04
/** A syllable with no voice of its own, starting this soon after the voice before it stops, was sung at that voice's end. */
const TAIL_GAP_SECONDS = 0.08
/** Where it starts is looked for this far back in that voice. */
const TAIL_SEARCH_SECONDS = 0.2
/** The voice dips between two syllables to this share of what it is either side. */
const DIP_SHARE = 0.8
/** A syllable with no pitch to be heard is as long as this at most, at the pitch of the note nearest it within `NEIGHBOUR_SECONDS`. */
const UNPITCHED_SECONDS = 0.2
const NEIGHBOUR_SECONDS = 1

export interface SungSyllable {
  readonly startSeconds: number
  /** The lyric line it is in, and the word in that line. */
  readonly line: number
  readonly word: number
  /** Whether it starts its word. */
  readonly first: boolean
  /** Whether its word is in parentheses: backing vocals, ad-libs. */
  readonly backing: boolean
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

interface Voice {
  /** The first and last pitched frames; -1 when there are none. */
  readonly first: number
  readonly last: number
  readonly count: number
}

/** The voice between `startSeconds` and `nextSeconds`: its pitched frames, up to where it rests. */
const voiceIn = (track: PitchTrack, startSeconds: number, nextSeconds: number): Voice => {
  const rate = track.frameRate
  const from = Math.max(0, Math.round(startSeconds * rate))
  const to = Math.min(track.midi.length, Math.round(nextSeconds * rate))
  const restFrames = Math.round(REST_SECONDS * rate)
  let first = -1
  let last = -1
  let count = 0
  for (let t = from; t < to; t++) {
    if (Number.isNaN(track.midi[t] ?? Number.NaN)) {
      if (first === -1 ? (t - from) / rate > VOICE_WITHIN_SECONDS : t - last > restFrames) break
      continue
    }
    if (first === -1) first = t
    last = t
    count++
  }
  return { first, last, count }
}

/** Where the voice dips most between frames `from` and `to`, when it dips to `DIP_SHARE` of what it is either side in `voice`; else -1. */
const dipIn = (track: PitchTrack, from: number, to: number, voice: Voice): number => {
  let lowest = -1
  for (let t = from; t < to; t++) {
    if (lowest === -1 || (track.rms[t] ?? 0) < (track.rms[lowest] ?? 0)) lowest = t
  }
  if (lowest === -1) return -1
  let before = 0
  let after = 0
  for (let t = voice.first; t < lowest; t++) before = Math.max(before, track.rms[t] ?? 0)
  for (let t = lowest + 1; t <= voice.last; t++) after = Math.max(after, track.rms[t] ?? 0)
  return (track.rms[lowest] ?? 0) <= DIP_SHARE * Math.min(before, after) ? lowest : -1
}

/**
 * When each syllable of the lines the alignment found is sung, in order:
 * from when its letters were heard, set against the voice, as people place
 * a note (measured against hand-made charts with each chart's own drift
 * taken out: within 100 ms for 92% of syllables, from 89% for the first
 * letter's time alone, and within 50 ms for 75%, from 68%):
 *
 * - after a silence, a note starts where its pitch does: where the voice
 *   starts, or at the syllable's vowel when that is heard sooner;
 * - sung straight on from the syllable before, there is no such mark, and
 *   the letters are all there is: the first letter's time at the start of
 *   a word, halfway between the first letter and the vowel inside one (the
 *   model hears a consonant between two vowels early), and a little before
 *   the letter for a word that starts with a vowel (it hears that late, as
 *   the vowel takes over from the sound before);
 * - a syllable with no voice of its own that starts right where the voice
 *   before it stops was sung at the end of that voice (a short "a" or "is"
 *   heard in the consonant after it): it starts where the voice dips
 *   between the two, or takes the last third of it.
 */
export const syllablesSung = (
  lyricLines: ReadonlyArray<LyricLine>,
  aligned: AlignedLyrics,
  track: PitchTrack
): Array<SungSyllable> => {
  const rate = track.frameRate
  const pitched = (frame: number) => !Number.isNaN(track.midi[frame] ?? Number.NaN)
  const startOf = (letter: number, vowel: number, first: boolean): number => {
    const at = Math.round(letter * rate)
    let legato = false
    for (let t = at - Math.round(LEGATO_SECONDS * rate); t < at - 1; t++) legato ||= pitched(t)
    if (!legato) {
      for (let t = at; t <= Math.round((letter + ONSET_REACH_SECONDS) * rate); t++) {
        if (pitched(t)) return Math.max(letter, Math.min(vowel, t / rate))
      }
      return letter
    }
    if (!first) return (letter + vowel) / 2
    return vowel === letter ? letter - LATE_VOWEL_SECONDS : letter
  }
  const sung: Array<SungSyllable> = []
  lyricLines.forEach((line, index) => {
    const found = aligned.lines[index]
    if (found === undefined) return
    const words = wordsOf(line.text)
    const backing = inParentheses(words)
    words.forEach((text, word) => {
      const heard = found.words[word]
      if (heard === undefined) return
      sungSyllables(text).forEach((syllable, k) => {
        const letter = heard.letterSeconds[syllable.letter]
        if (letter === undefined) return
        const start = startOf(letter, heard.letterSeconds[syllable.vowel] ?? letter, k === 0)
        const before = sung.at(-1)?.startSeconds ?? Number.NEGATIVE_INFINITY
        // Never before the one before; a word's first syllable stays, late if it must, so the word has a start.
        if (start >= before + MIN_APART_SECONDS || k === 0) {
          sung.push({
            startSeconds: Math.max(start, before + MIN_APART_SECONDS),
            line: index,
            word,
            first: k === 0,
            backing: backing[word] === true
          })
        }
      })
    })
  })
  // The lead's syllables with no voice of their own, sung at the end of the voice before.
  const lead = sung.flatMap((syllable, i) => (syllable.backing ? [] : [i]))
  const minFrames = Math.round(MIN_NOTE_SECONDS * rate)
  lead.forEach((at, k) => {
    const syllable = sung[at]
    const before = sung[lead[k - 1] ?? -1]
    if (syllable === undefined || before === undefined) return
    const next = sung[lead[k + 1] ?? -1]?.startSeconds ?? Number.POSITIVE_INFINITY
    if (voiceIn(track, syllable.startSeconds, next).count >= MIN_FRAMES) return
    const voice = voiceIn(track, before.startSeconds, syllable.startSeconds)
    const voiceEnd = (voice.last + 1) / rate
    if (voice.count < MIN_FRAMES || syllable.startSeconds - voiceEnd > TAIL_GAP_SECONDS) return
    const from = Math.max(voice.first + minFrames, Math.round((voiceEnd - TAIL_SEARCH_SECONDS) * rate))
    const to = voice.last + 1 - Math.round(minFrames / 2)
    if (to <= from) return
    const dip = dipIn(track, from, to, voice)
    const cut = dip === -1 ? Math.max(from, voice.last + 1 - Math.round((voice.last + 1 - voice.first) / 3)) : dip
    if (cut / rate >= before.startSeconds + MIN_APART_SECONDS) sung[at] = { ...syllable, startSeconds: cut / rate }
  })
  return sung
}

/** The alignment with each word starting where its first syllable is sung (`syllablesSung`). */
export const startingWhereSung = (aligned: AlignedLyrics, sung: ReadonlyArray<SungSyllable>): AlignedLyrics => {
  const starts = new Map<string, number>()
  for (const syllable of sung)
    if (syllable.first) starts.set(`${syllable.line} ${syllable.word}`, syllable.startSeconds)
  return {
    ...aligned,
    lines: aligned.lines.map((line, index) =>
      line === undefined
        ? undefined
        : {
            ...line,
            words: line.words.map((word, w) => {
              const start = starts.get(`${index} ${w}`)
              return word === undefined || start === undefined
                ? word
                : { ...word, startSeconds: start, endSeconds: Math.max(word.endSeconds, start) }
            })
          }
    )
  }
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
 * short to be a note goes to the part beside it (a fall off a note to the
 * note), a short step up into a longer part is the scoop into it, and a
 * leap no voice makes within a syllable is the tracker's. None when there
 * is no pitch.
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
    const held = median(
      smooth.slice(Math.max(start, (pending === -1 ? i : pending) - 15), pending === -1 ? i : pending)
    )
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
      if (length < minFrames && (short === -1 || length < (parts[short]?.to ?? 0) - (parts[short]?.from ?? 0)))
        short = i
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
  // A short step up into a longer note is the scoop into it.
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
  // A leap inside a syllable is the tracker's, not a melisma: the shorter side of it goes to the longer.
  for (let i = 0; i + 1 < parts.length; ) {
    const part = parts[i]
    const after = parts[i + 1]
    if (part !== undefined && after !== undefined && Math.abs(part.midi - after.midi) > LEAP_SEMITONES) {
      join(i, i + 1, part.to - part.from >= after.to - after.from ? i : i + 1)
      i = Math.max(0, i - 1)
    } else i++
  }
  return parts.map(({ from, to, midi }) => ({ from, to, midi }))
}

/**
 * The syllables' notes, and the time they speak for (`claimed`, spans in
 * order): each syllable's note runs from where it starts to where its
 * voice rests or the next syllable starts, at the pitch it holds, and is
 * more than one note where it settles on more than one pitch (`partsOf`).
 * A syllable with no pitch to be heard (whispered, spoken) gets a short
 * note at the pitch of the note nearest it: it is sung, and a hand-made
 * chart has a note there. Words in parentheses get none here: they are
 * sung behind the lead or between its lines.
 */
export const notesOfSyllables = (
  track: PitchTrack,
  syllables: ReadonlyArray<SungSyllable>,
  tuning: number
): { readonly notes: Array<ChartNote>; readonly claimed: Array<readonly [number, number]> } => {
  const sung = syllables.filter((syllable) => !syllable.backing)
  const rate = track.frameRate
  const notes: Array<ChartNote> = []
  const claimed: Array<[number, number]> = []
  const unpitched: Array<number> = []
  sung.forEach((syllable, i) => {
    const start = syllable.startSeconds
    const nextSyllable = sung[i + 1]
    const next = nextSyllable?.startSeconds ?? Number.POSITIVE_INFINITY
    const voice = voiceIn(track, start, next)
    let end = start
    if (voice.count >= MIN_FRAMES) {
      end = Math.min(next, Math.max((voice.last + 1) / rate, start + MIN_NOTE_SECONDS))
      const parts = partsOf(track, voice.first, voice.last + 1, tuning)
      if (parts.length <= 1) {
        const values: Array<number> = []
        for (let t = voice.first; t <= voice.last; t++) {
          const midi = track.midi[t] ?? Number.NaN
          if (!Number.isNaN(midi)) values.push(midi)
        }
        notes.push({ startSeconds: start, endSeconds: end, midi: heldPitch(values, tuning) })
      } else {
        parts.forEach((part, k) => {
          const from = k === 0 ? start : part.from / rate
          const to = k === parts.length - 1 ? end : (parts[k + 1]?.from ?? part.to) / rate
          if (to > from) notes.push({ startSeconds: from, endSeconds: to, midi: part.midi })
        })
      }
    } else {
      end = Math.min(next, start + UNPITCHED_SECONDS)
      if (end - start >= MIN_NOTE_SECONDS) {
        unpitched.push(notes.length)
        notes.push({ startSeconds: start, endSeconds: end, midi: Number.NaN })
      }
    }
    // Up to the next syllable of its line, what is heard is this syllable's or nobody's; not across
    // words that weren't heard or backing vocals, where what is sung isn't this syllable's.
    const follows =
      nextSyllable !== undefined && nextSyllable.line === syllable.line && nextSyllable.word <= syllable.word + 1
    const until = follows ? next : end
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
    ;(notes[index] as { unpitched?: boolean }).unpitched = true
  }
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

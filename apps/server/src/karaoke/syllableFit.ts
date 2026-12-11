import type { ChartNote } from "@karaoke/api"
import { SEGMENT_COSTS } from "./segment.ts"
import type { SungSyllable } from "./syllableNotes.ts"
import type { PitchTrack } from "./track.ts"

/*
 * The notes heard in the vocals (`segment.ts`), fitted to the syllables the
 * lyrics say are sung (`syllableNotes.ts`), where the alignment found them.
 *
 * The two are good at different things. The segmentation follows the
 * voice: where it starts and stops, and each pitch it holds, so a syllable
 * carried over two pitches is two notes and a breath ends a note. The
 * syllables say where a new note starts on one pitch, which the voice alone
 * barely shows, and place a note's start better than the voice does (a
 * person puts it in the consonant, not where the pitch settles). So:
 *
 * 1. Each syllable starts a note (`startAtSyllables`): the note heard
 *    starting within `SNAP_SECONDS` of it starts with it; else a note it
 *    falls inside is cut there, when the onset strength agrees that
 *    something new starts there (`onsetNear`; the 8% of syllables the
 *    alignment places 150 ms or more off land mostly where it doesn't);
 *    else, where nothing was heard but the syllable has a pitch of its
 *    own, its own note is added.
 * 2. Inside a syllable, what is not a new note joins the one before
 *    (`joinInsideSyllables`): a note on the same pitch (an onset the
 *    segmentation cut at that isn't a syllable), and a scoop: a short
 *    first note a little under the longer one it slides into.
 * 3. In a line the alignment found, what no syllable of the lead accounts
 *    for (backing vocals in parentheses, ad-libs, the next singer's
 *    line), and what is sung between two such lines, is not the lead's:
 *    it is dropped (`leadOnly`). Hand-made charts have a note in 12-19%
 *    of those places.
 *
 * Lines the alignment didn't find, and songs without lyrics, keep the notes
 * heard as they are.
 */

/** A note heard starting this near a syllable starts with it. */
const SNAP_SECONDS = 0.1
/** Each part of a cut note, and a note added for a syllable, is at least this long. */
const MIN_PART_SECONDS = 0.06
/** A note is cut at a syllable when the onset strength (`onsetStrength.ts`) reaches the segmentation's own snapping level this near it. */
const CUT_ONSET = SEGMENT_COSTS.snapOnset
const ONSET_REACH_SECONDS = 0.05
/** Notes closer than this follow straight on from each other. */
const LEGATO_SECONDS = 0.02
/** Notes this close in pitch inside a syllable are one. */
const SAME_PITCH_SEMITONES = 0.7
/** A syllable's first note shorter than this, at most `SCOOP_SEMITONES` below the longer one it leads into, is the scoop into it. */
const SCOOP_SECONDS = 0.2
const SCOOP_SEMITONES = 3.5
/** A note this near a line's start or end is in it. */
const LINE_PAD_SECONDS = 0.1

/** A lyric line's time, and whether the alignment found it in the singing. */
export interface LineSpan {
  readonly startSeconds: number
  readonly endSeconds: number
  readonly found: boolean
}

/** The strongest onset within `ONSET_REACH_SECONDS` of `seconds`; 1 for a track without onsets (an older one). */
const onsetNear = (track: PitchTrack, seconds: number): number => {
  const onset = track.onset
  if (onset === undefined) return 1
  const at = Math.round(seconds * track.frameRate)
  const reach = Math.round(ONSET_REACH_SECONDS * track.frameRate)
  let most = 0
  for (let t = at - reach; t <= at + reach; t++) most = Math.max(most, onset[t] ?? 0)
  return most
}

/**
 * The notes with a note starting at each syllable, as step 1 above.
 * `own` are the syllables' own notes (`notesOfSyllables`), each starting
 * where its syllable does; only those with a pitch of their own.
 */
export const startAtSyllables = (
  track: PitchTrack,
  heard: ReadonlyArray<ChartNote>,
  starts: ReadonlyArray<number>,
  own: ReadonlyArray<ChartNote>
): Array<ChartNote> => {
  const notes = heard.map((note) => ({ ...note }))
  const added: Array<ChartNote> = []
  for (const start of starts) {
    let nearest = -1
    notes.forEach((note, j) => {
      const off = Math.abs(note.startSeconds - start)
      if (off <= SNAP_SECONDS && (nearest === -1 || off < Math.abs((notes[nearest]?.startSeconds ?? 0) - start)))
        nearest = j
    })
    const near = notes[nearest]
    if (near !== undefined) {
      if (start > near.endSeconds - MIN_PART_SECONDS) continue
      const before = notes[nearest - 1]
      if (before !== undefined && before.endSeconds > start) {
        if (start - before.startSeconds < MIN_PART_SECONDS) continue
        before.endSeconds = start
      }
      near.startSeconds = start
      continue
    }
    const inside = notes.findIndex(
      (note) => note.startSeconds + MIN_PART_SECONDS <= start && start <= note.endSeconds - MIN_PART_SECONDS
    )
    const cut = notes[inside]
    if (cut !== undefined) {
      if (onsetNear(track, start) >= CUT_ONSET)
        notes.splice(inside, 1, { ...cut, endSeconds: start }, { ...cut, startSeconds: start })
      continue
    }
    const mine = own.find((note) => Math.abs(note.startSeconds - start) < 1e-6)
    if (mine === undefined) continue
    const next = notes.find((note) => note.startSeconds > start)
    const end = Math.min(mine.endSeconds, next?.startSeconds ?? Number.POSITIVE_INFINITY)
    if (end - start >= MIN_PART_SECONDS) added.push({ ...mine, endSeconds: end })
  }
  return [...notes, ...added].sort((a, b) => a.startSeconds - b.startSeconds)
}

/** The index of the last of `starts` (in order) at or before `seconds`, or -1. */
const lastAtOrBefore = (starts: ReadonlyArray<number>, seconds: number): number => {
  let low = 0
  let high = starts.length
  while (low < high) {
    const middle = (low + high) >> 1
    if ((starts[middle] ?? 0) <= seconds + 1e-9) low = middle + 1
    else high = middle
  }
  return low - 1
}

/** The notes with what isn't a new note inside a syllable joined to the note before, as step 2 above. */
export const joinInsideSyllables = (
  notes: ReadonlyArray<ChartNote>,
  starts: ReadonlyArray<number>
): Array<ChartNote> => {
  const isStart = new Set(starts)
  const sameSyllable = (a: ChartNote, b: ChartNote) =>
    !isStart.has(b.startSeconds) &&
    lastAtOrBefore(starts, b.startSeconds) !== -1 &&
    lastAtOrBefore(starts, a.startSeconds) === lastAtOrBefore(starts, b.startSeconds) &&
    b.startSeconds - a.endSeconds < LEGATO_SECONDS
  const length = (note: ChartNote) => note.endSeconds - note.startSeconds
  const joined: Array<ChartNote> = []
  for (const note of notes) {
    const before = joined.at(-1)
    if (
      before !== undefined &&
      sameSyllable(before, note) &&
      Math.abs(note.midi - before.midi) < SAME_PITCH_SEMITONES
    ) {
      const midi = (length(before) * before.midi + length(note) * note.midi) / (length(before) + length(note))
      joined[joined.length - 1] = { ...before, endSeconds: note.endSeconds, midi }
    } else joined.push(note)
  }
  const scooped: Array<ChartNote> = []
  for (let i = 0; i < joined.length; i++) {
    const scoop = joined[i]
    const into = joined[i + 1]
    if (scoop === undefined) continue
    if (
      into !== undefined &&
      isStart.has(scoop.startSeconds) &&
      sameSyllable(scoop, into) &&
      length(scoop) < SCOOP_SECONDS &&
      length(into) > length(scoop) &&
      into.midi > scoop.midi &&
      into.midi - scoop.midi <= SCOOP_SEMITONES
    ) {
      scooped.push({ ...into, startSeconds: scoop.startSeconds })
      i++
    } else scooped.push(scoop)
  }
  return scooped
}

/**
 * The notes without those that aren't the lead's, as step 3 above:
 * `claimed` is the time the lead's syllables speak for (`notesOfSyllables`),
 * `lines` the lyric lines' times.
 */
export const leadOnly = (
  notes: ReadonlyArray<ChartNote>,
  starts: ReadonlyArray<number>,
  claimed: ReadonlyArray<readonly [number, number]>,
  lines: ReadonlyArray<LineSpan>
): Array<ChartNote> => {
  const isStart = new Set(starts)
  return notes.filter((note) => {
    const at = note.startSeconds
    if (isStart.has(at) || claimed.some(([start, end]) => at >= start - 1e-9 && at < end)) return true
    const line = lines.find(
      (span) => at >= span.startSeconds - LINE_PAD_SECONDS && at < span.endSeconds + LINE_PAD_SECONDS
    )
    if (line !== undefined) return !line.found
    const before = lines.filter((span) => span.endSeconds <= at).at(-1)
    const after = lines.find((span) => span.startSeconds > at)
    return !((before?.found ?? true) && (after?.found ?? true))
  })
}

/**
 * The notes heard, fitted to the lead's syllables (`syllablesSung`), as
 * this module's header says. With no syllables, the notes as heard.
 */
export const fitNotesToSyllables = (
  track: PitchTrack,
  heard: ReadonlyArray<ChartNote>,
  syllables: ReadonlyArray<SungSyllable>,
  own: ReadonlyArray<ChartNote>,
  claimed: ReadonlyArray<readonly [number, number]>,
  lines: ReadonlyArray<LineSpan>
): Array<ChartNote> => {
  const starts = syllables.filter((syllable) => !syllable.backing).map((syllable) => syllable.startSeconds)
  if (starts.length === 0) return [...heard]
  const started = startAtSyllables(track, heard, starts, own)
  return leadOnly(joinInsideSyllables(started, starts), starts, claimed, lines)
}

import type { ChartNote } from "@karaoke/api"
import type { PitchTrack } from "./track.ts"

/*
 * When each note starts, as a person charting the song by ear would put
 * it. A pass over the notes there are (`retimeNotes`), so it can follow
 * whatever finds them.
 *
 * The notes come from the pitch track: a note starts at the first frame the
 * tracker hears pitch, or the first frame the pitch leaves the note before
 * it. Held up against hand-made UltraStar charts (`chart-vs-human.ts`),
 * that differs from a person's hand in two ways:
 *
 * - A scoop is not a note. A singer slides up into a note, or drifts up a
 *   semitone through it, and the cut at "a new pitch" leaves a short note
 *   under the real one, whose own start is then 100 to 250 ms late (the
 *   largest class of notes at the right pitch and the wrong time: 7 to 45 a
 *   song). A person hears one note, at the pitch it arrives on, starting
 *   where the scoop starts (`joinScoops`). Not every person: some charts
 *   write the grace note out, and there this loses a note.
 * - A syllable is felt at its vowel, not where its voicing starts. Through
 *   a voiced consonant ("m", "n", "l", "w") the pitch is already there, and
 *   often already the next note's, while the voice is still quiet; a person
 *   puts the note where the voice opens up, the rise in loudness, 50 to
 *   100 ms later (`vowelOnset`). Between two notes sung in one breath this
 *   halves the spread of our starts around the hand-made ones (from about
 *   70 ms between quartiles to 35).
 *
 * Together, on eleven songs: +2.4 points of onset F1 at 100 ms, +4.2 at
 * 50 ms, about one note in thirty fewer.
 *
 * What was measured and left alone:
 *
 * - Where notes end. A person's ends follow no rule the vocals show: before
 *   a rest ours end from 200 ms earlier to 80 ms later (medians by song),
 *   and trimming a fading tail trades time covered for time spare one for
 *   one. In running singing a hand-made chart leaves a grid step (40 to
 *   70 ms) between notes, which is how UltraStar draws them, not something
 *   heard.
 * - The beat. Hand-made charts sit on a grid, and on the songs whose grid
 *   is the song's own (sixteenths or eighths of its tempo) the grid lines
 *   fall within 15 ms of the drums. But snapping our starts to even that
 *   chart's own grid moves no note across the scorer's 100 ms: it only
 *   tightens the ones already matched.
 */

/** Two notes this close in time are sung in one breath. */
const LEGATO_SECONDS = 0.03
/** A scoop into a note is at most this long... */
const SCOOP_SECONDS = 0.2
/** ...or this long when the pitch track cut it in two... */
const WHOLE_SCOOP_SECONDS = 0.3
/** ...and starts at most this many semitones under where it arrives. */
const SCOOP_SEMITONES = 2.5
/** A note belongs to the word that starts up to this long after it does. */
const SYLLABLE_SECONDS = 0.1
/** The voice falling under this share of the two notes' level between them is a consonant, not a scoop. */
const SCOOP_DIP_SHARE = 0.5
/** ...looked for this many frames either side of where the second starts. */
const DIP_FRAMES = 3
/** The voice is "up" at this share of the level a note holds. */
const RISE_SHARE = 0.7
/** A dip this deep (the level at its bottom over the level the note holds) is a consonant; shallower is no dip. */
const DIP_SHARE = 0.6
/** The dip before a note's vowel is looked for this long either side of its start. */
const DIP_SEARCH_SECONDS = 0.1
/** A note's level: this share of the way up its first `LEVEL_SECONDS`. */
const LEVEL_QUANTILE = 0.8
const LEVEL_SECONDS = 0.3
/** A start moves at most this much earlier, or this much later. */
const MAX_EARLIER_SECONDS = 0.06
const MAX_LATER_SECONDS = 0.14
/** The shortest a note may be left. */
const MIN_NOTE_SECONDS = 0.08

const quantile = (values: ReadonlyArray<number>, share: number): number => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))] ?? 0
}

/** A word as the pass needs it: when it starts and how many syllables it has. */
export interface TimedWord {
  readonly startSeconds: number
  readonly syllables: number
}

/**
 * Syllables a word is sung on, roughly: its groups of vowels, less an "e"
 * that isn't said ("late", "dates", "liked"; not "little", "wanted",
 * "roses"). At least one.
 */
export const sungSyllables = (word: string): number => {
  const letters = word
    .toLowerCase()
    .normalize("NFD")
    .replace(/[^a-z]/g, "")
  const groups = letters.match(/[aeiouy]+/g)?.length ?? 0
  const silent =
    /[^aeiouy]e$/.test(letters) && !/[^aeiouy]le$/.test(letters)
      ? 1
      : /[^aeiouytd]ed$/.test(letters) || (/[^aeiouy]es$/.test(letters) && !/(s|x|z|ch|sh|c|g)es$/.test(letters))
        ? 1
        : 0
  return Math.max(1, groups - silent)
}

/** The level `share` of the way up the vocals' frames from `from` to `to` (seconds). */
const levelOf = (track: PitchTrack, from: number, to: number, share: number): number => {
  const values: Array<number> = []
  for (let t = Math.round(from * track.frameRate); t < Math.round(to * track.frameRate); t++) {
    values.push(track.rms[t] ?? 0)
  }
  return quantile(values, share)
}

/**
 * Joins a scoop to the note it arrives on: a short note, then a note up to
 * `SCOOP_SEMITONES` above it in the same breath, the voice not dipping
 * between them (a dip is a consonant: a new syllable). The joined note has
 * the pitch it arrives on and starts where the scoop does.
 *
 * With `words`, a scoop is only joined inside a word, and only while the
 * word has more notes than syllables: "com-ing" sung on two rising notes
 * keeps both, "stay" slid up into keeps one.
 */
export const joinScoops = (
  notes: ReadonlyArray<ChartNote>,
  track: PitchTrack,
  words: ReadonlyArray<TimedWord> = []
): Array<ChartNote> => {
  // Each note's word: the last one starting before the note does, give or take `SYLLABLE_SECONDS`.
  const sorted = [...words].sort((a, b) => a.startSeconds - b.startSeconds)
  const wordOf = (seconds: number): number => {
    let low = 0
    let high = sorted.length
    while (low < high) {
      const middle = (low + high) >> 1
      if ((sorted[middle]?.startSeconds ?? 0) - SYLLABLE_SECONDS <= seconds) low = middle + 1
      else high = middle
    }
    return low - 1
  }
  const noteWords = notes.map((note) => wordOf(note.startSeconds))
  const spare = new Map<number, number>()
  for (const word of noteWords) spare.set(word, (spare.get(word) ?? 0) + 1)
  for (const [word, count] of spare) spare.set(word, count - (sorted[word]?.syllables ?? 0))
  // From the last note back, so a scoop cut in two is joined whole to the note it arrives on.
  const joined: Array<ChartNote> = []
  let arrivesAt = Number.NaN
  for (let i = notes.length - 1; i >= 0; i--) {
    const scoop = notes[i]
    const note = joined.at(-1)
    if (scoop === undefined) continue
    const word = noteWords[i + 1] ?? -1
    if (
      note !== undefined &&
      note.startSeconds - scoop.endSeconds <= LEGATO_SECONDS &&
      scoop.endSeconds - scoop.startSeconds <= SCOOP_SECONDS &&
      (Number.isNaN(arrivesAt) ? note.startSeconds : arrivesAt) - scoop.startSeconds <= WHOLE_SCOOP_SECONDS &&
      note.midi > scoop.midi &&
      note.midi - scoop.midi <= SCOOP_SEMITONES &&
      (sorted.length === 0 || (word === noteWords[i] && (spare.get(word) ?? 0) > 0)) &&
      !dipsAt(track, scoop, note)
    ) {
      if (Number.isNaN(arrivesAt)) arrivesAt = note.startSeconds
      joined[joined.length - 1] = { ...note, startSeconds: scoop.startSeconds }
      spare.set(word, (spare.get(word) ?? 0) - 1)
      continue
    }
    arrivesAt = Number.NaN
    joined.push(scoop)
  }
  return joined.reverse()
}

/** Whether the voice dips between two notes sung in one breath: a consonant between two syllables. */
const dipsAt = (track: PitchTrack, before: ChartNote, after: ChartNote): boolean => {
  const at = Math.round(after.startSeconds * track.frameRate)
  let low = Number.POSITIVE_INFINITY
  for (let t = at - DIP_FRAMES; t <= at + DIP_FRAMES; t++) low = Math.min(low, track.rms[t] ?? 0)
  const level = Math.min(
    levelOf(track, before.startSeconds, before.endSeconds, LEVEL_QUANTILE),
    levelOf(track, after.startSeconds, Math.min(after.endSeconds, after.startSeconds + LEVEL_SECONDS), LEVEL_QUANTILE)
  )
  return low < SCOOP_DIP_SHARE * level
}

/**
 * Where the vowel of the note that starts at `start` opens: the time the
 * vocals' level, coming up out of the dip nearest the note's start, passes
 * `RISE_SHARE` of the way to the level the note holds. The note's own start
 * when there is no dip to speak of (a note slid into on one vowel), or the
 * rise is too far from it to be this note's.
 */
export const vowelOnset = (
  track: PitchTrack,
  start: number,
  end: number,
  notBefore = Number.NEGATIVE_INFINITY
): number => {
  const rate = track.frameRate
  const rms = track.rms
  const s = Math.round(start * rate)
  const e = Math.min(rms.length, Math.round(end * rate))
  if (e - s < 2) return start
  const body: Array<number> = []
  for (let t = s; t < Math.min(e, s + Math.round(LEVEL_SECONDS * rate)); t++) body.push(rms[t] ?? 0)
  const level = quantile(body, LEVEL_QUANTILE)
  const reach = Math.round(DIP_SEARCH_SECONDS * rate)
  let bottom = s
  for (let t = Math.max(0, Math.ceil(notBefore * rate), s - reach); t <= Math.min(e - 2, s + reach); t++) {
    if ((rms[t] ?? 0) < (rms[bottom] ?? 0)) bottom = t
  }
  const low = rms[bottom] ?? 0
  if (!(low < DIP_SHARE * level)) return start
  const target = low + RISE_SHARE * (level - low)
  for (let t = bottom + 1; t < e; t++) {
    const here = rms[t] ?? 0
    if (here < target) continue
    const before = rms[t - 1] ?? 0
    const onset = (t - 1 + (target - before) / Math.max(1e-9, here - before)) / rate
    if (onset < start - MAX_EARLIER_SECONDS || onset > start + MAX_LATER_SECONDS) return start
    return Math.max(onset, notBefore)
  }
  return start
}

export interface RetimeOptions {
  /** The words sung, for telling a scoop from a new syllable. */
  readonly words?: ReadonlyArray<TimedWord>
  /** Whether scoops are joined to their notes first (default: yes). */
  readonly joinScoops?: boolean
}

/**
 * The notes, each started where a person would start it: scoops joined to
 * their notes, then each start moved to its vowel's onset, no earlier than
 * the note before it ends and no later than leaves it `MIN_NOTE_SECONDS`.
 * `notes` are in order and don't overlap, and so are the notes answered.
 */
export const retimeNotes = (
  notes: ReadonlyArray<ChartNote>,
  track: PitchTrack,
  options: RetimeOptions = {}
): Array<ChartNote> => {
  const joined = options.joinScoops === false ? notes : joinScoops(notes, track, options.words)
  const retimed: Array<ChartNote> = []
  for (const note of joined) {
    const before = retimed.at(-1)
    const onset = vowelOnset(track, note.startSeconds, note.endSeconds, before?.endSeconds)
    // Later only as far as leaves the note its shortest length.
    const startSeconds =
      onset <= note.startSeconds
        ? onset
        : Math.min(onset, Math.max(note.startSeconds, note.endSeconds - MIN_NOTE_SECONDS))
    retimed.push(startSeconds === note.startSeconds ? note : { ...note, startSeconds })
  }
  return retimed
}

/*
 * Hand-made UltraStar charts as a yardstick for ours: reading one, lining it
 * up with our copy of the song, and holding a chart's notes up against it.
 * `chart-vs-human.ts` is the command; this is what it is made of, kept apart
 * so it can be tested (`test/humanChart.test.ts`).
 *
 * Lining up (`fitHuman`). A hand-made chart was timed to its own copy of the
 * song: ours may start earlier or later, run a little faster or slower, and
 * lack or have a section (a single edit against an album cut, a video with
 * another ending). The fit is found from the vocals' pitch track alone,
 * never from our notes, so that changing how notes are made cannot move the
 * yardstick:
 *
 * 1. the key: the chart's pitches are tried in all twelve transpositions, and
 *    one other than the chart's own is taken only when it fits far better;
 * 2. the edits: the chart is cut into ten-second blocks, each block's
 *    agreement with the vocals (frames of its notes where the vocals are
 *    within a semitone, octaves aside) is worked out at every shift, and the
 *    best path through the blocks is taken, where the shift may creep from
 *    block to block (another speed) for nothing and jump (an edit) for a
 *    price. A run of blocks without a jump is a segment;
 * 3. each segment's shift at its start and end, straight between, where its
 *    notes agree with the vocals best: the middle of the shifts that are
 *    as good as the best, not the first of them;
 * 4. where two segments would land on the same stretch of our copy (the
 *    chart's copy has a section ours lacks), the notes of the later one that
 *    would are left out: they have nothing in our copy to be held against;
 * 5. the octave: the chart's notes are moved by whole octaves to where the
 *    vocals are.
 *
 * Scoring (`scoreNotes`, `moreScores`, `whyOf`) takes two lists of notes on
 * our copy's clock, so two hand-made charts can be held against each other
 * with the same code.
 */

import type { ChartNote } from "@karaoke/api"
import { type Chart, Scorer } from "@karaoke/dsp"

/** Frames a second, for laying notes out over time. */
export const GRID = 100
export const ONSET_SECONDS = 0.1
export const PITCH_SEMITONES = 1

// READING

export interface HumanNote extends ChartNote {
  /** The syllable sung on it, as the chart spells it. */
  readonly text: string
}

export interface HumanWord {
  readonly text: string
  readonly start: number
}

export interface Human {
  readonly notes: Array<HumanNote>
  readonly words: Array<HumanWord>
  /** The chart's grid: a note starts and ends on a multiple of this. */
  readonly beatSeconds: number
}

/**
 * An UltraStar chart's pitched notes and its words, in seconds of its own
 * copy. Freestyle, rap and golden-rap notes (`F`, `R`, `G`) have no pitch to
 * hold ours against: their words count, their notes don't. Of a duet, the
 * first singer's part (`P1`) is read.
 */
export const readUltrastar = (text: string): Human => {
  const lines = text.split(/\r?\n/)
  const header = new Map<string, string>()
  for (const line of lines) {
    const found = /^#([A-Z0-9]+):(.*)$/i.exec(line.trim())
    if (found !== null) header.set((found[1] ?? "").toUpperCase(), (found[2] ?? "").trim())
  }
  const number = (key: string, otherwise: number) => {
    const value = Number((header.get(key) ?? "").replace(",", "."))
    return Number.isFinite(value) && header.has(key) ? value : otherwise
  }
  const beat = 60 / (number("BPM", 120) * 4)
  const gap = number("GAP", 0) / 1000
  const relative = (header.get("RELATIVE") ?? "").toLowerCase() === "yes"
  let base = 0
  let lineStarts = true
  let wordEnded = false
  let skipping = false
  const notes: Array<HumanNote> = []
  const words: Array<HumanWord> = []
  for (const line of lines) {
    const part = /^P\s*(\d)/.exec(line)
    if (part !== null) {
      // A duet: the second singer's notes run over the first's, so only the first's are read.
      skipping = part[1] !== "1"
      base = 0
      lineStarts = true
      continue
    }
    if (line.trim() === "E") break
    if (skipping) continue
    const found = /^([:*FRG])\s*(-?\d+)\s+(\d+)\s+(-?\d+)\s?(.*)$/.exec(line)
    if (found === null) {
      if (line.startsWith("-")) {
        lineStarts = true
        const parts = line.slice(1).trim().split(/\s+/)
        if (relative) base += Number(parts.at(-1) ?? 0)
      }
      continue
    }
    const [, kind, at, length, pitch, syllable = ""] = found
    const start = gap + (base + Number(at)) * beat
    if (kind !== "F" && kind !== "R" && kind !== "G") {
      notes.push({
        startSeconds: start,
        endSeconds: start + Number(length) * beat,
        midi: Number(pitch) + 60,
        text: syllable.trim()
      })
    }
    // A word starts a line, or after a syllable that ends in a space, or with a space of its own.
    const sung = syllable.replace(/~/g, "")
    if (sung.trim() === "") continue
    const last = words.at(-1)
    if (lineStarts || wordEnded || syllable.startsWith(" ") || last === undefined) {
      words.push({ text: sung.trim(), start })
    } else words[words.length - 1] = { ...last, text: last.text + sung.trim() }
    lineStarts = false
    wordEnded = syllable.endsWith(" ")
  }
  return { notes, words, beatSeconds: beat }
}

// THE VOCALS

/** A pitch track as the fit reads it: frames a second and each frame's pitch in MIDI notes, NaN where unvoiced. */
export interface Vocals {
  readonly frameRate: number
  readonly midi: Float32Array
}

/** The vocals' pitch a frame each `1 / GRID` s. */
export const vocalsOn = (track: Vocals, frames: number): Float32Array =>
  Float32Array.from({ length: frames }, (_, t) => track.midi[Math.floor((t / GRID) * track.frameRate)] ?? Number.NaN)

export const framesOf = (track: Vocals): number => Math.ceil((track.midi.length / track.frameRate) * GRID)

/** How far apart two pitches are in semitones, octaves aside: 0 to 6. */
export const foldedGap = (a: number, b: number): number => Math.abs(((((a - b + 6) % 12) + 12) % 12) - 6)

export const median = (values: ReadonlyArray<number>): number => {
  const sorted = [...values].sort((x, y) => x - y)
  return sorted.length === 0 ? Number.NaN : (sorted[Math.floor(sorted.length / 2)] ?? Number.NaN)
}

/**
 * For each of the twelve pitch classes, how many frames up to each frame the
 * vocals sing within a semitone of it, octaves aside: a note's agreement at
 * any shift is then one subtraction.
 */
const agreeingSoFar = (vocals: Float32Array): Array<Int32Array> =>
  Array.from({ length: 12 }, (_, pitchClass) => {
    const sums = new Int32Array(vocals.length + 1)
    for (let t = 0; t < vocals.length; t++) {
      const sung = vocals[t] ?? Number.NaN
      sums[t + 1] = (sums[t] ?? 0) + (!Number.isNaN(sung) && foldedGap(sung, pitchClass) < 1 ? 1 : 0)
    }
    return sums
  })

const classOf = (midi: number): number => ((Math.round(midi) % 12) + 12) % 12

/** Frames of `note`, moved by `shift` seconds, where the vocals agree with its pitch. */
const agreeing = (sums: ReadonlyArray<Int32Array>, frames: number, note: ChartNote, shift: number, transpose = 0) => {
  const from = Math.max(0, Math.min(frames, Math.round((note.startSeconds + shift) * GRID)))
  const to = Math.max(0, Math.min(frames, Math.round((note.endSeconds + shift) * GRID)))
  if (to <= from) return 0
  const sum = sums[classOf(note.midi + transpose)]
  return sum === undefined ? 0 : (sum[to] ?? 0) - (sum[from] ?? 0)
}

// THE FIT

/** A stretch of the chart, in its own seconds, and the seconds added to its times: straight from start to end. */
export interface FitSegment {
  readonly from: number
  readonly to: number
  readonly startShift: number
  readonly endShift: number
}

export interface Fit {
  readonly version: 2
  /** Semitones added to the chart's pitches: its key against our copy's, and whole octaves. */
  readonly transpose: number
  /** In order. A note of the chart that starts in none of them has no place in our copy. */
  readonly segments: ReadonlyArray<FitSegment>
}

/** The fit as `chart-vs-human.ts` kept it before segments: one offset with a drift, and an octave. */
interface OldFit {
  readonly startShift: number
  readonly endShift: number
  readonly octave: number
}

/** A fit read from `ultrastar.fit.json`, in today's shape whichever shape it was kept in. */
export const fitFrom = (kept: unknown, human: Human): Fit => {
  const fit = kept as Fit | OldFit
  if ("segments" in fit) return fit
  return {
    version: 2,
    transpose: fit.octave,
    segments: [
      {
        from: human.notes[0]?.startSeconds ?? 0,
        to: human.notes.at(-1)?.endSeconds ?? 0,
        startShift: fit.startShift,
        endShift: fit.endShift
      }
    ]
  }
}

const shiftIn = (segment: FitSegment, seconds: number): number =>
  segment.to <= segment.from
    ? segment.startShift
    : segment.startShift +
      ((seconds - segment.from) / (segment.to - segment.from)) * (segment.endShift - segment.startShift)

/** Times this near a segment's ends still belong to it. */
const EDGE_SECONDS = 1e-6
/** Two segments whose shifts differ by more than this are either side of an edit. */
const EDIT_SECONDS = 0.5

/**
 * The segment a time of the chart's falls in, if any. A segment runs from its
 * first note's start to its last note's end, and a note belongs to it by its
 * start: one starting just as the last ends is past it.
 */
const segmentAt = (fit: Fit, seconds: number): FitSegment | undefined =>
  fit.segments.find((segment) => seconds >= segment.from - EDGE_SECONDS && seconds < segment.to - EDGE_SECONDS)

/**
 * The seconds to add to a time of the chart's that may lie outside every
 * segment (a word on a note without a pitch): the nearest segment's line,
 * carried on, unless the time lies in an edit, where nothing is known.
 */
const shiftAt = (fit: Fit, seconds: number): number | undefined => {
  const inside = segmentAt(fit, seconds)
  if (inside !== undefined) return shiftIn(inside, seconds)
  const before = fit.segments.findLast((segment) => segment.to < seconds)
  const after = fit.segments.find((segment) => segment.from > seconds)
  if (before === undefined) return after === undefined ? undefined : shiftIn(after, seconds)
  if (after === undefined) return shiftIn(before, seconds)
  return Math.abs(after.startShift - before.endShift) <= EDIT_SECONDS ? shiftIn(before, seconds) : undefined
}

/** The chart on our copy's clock: its notes and words, less those in no segment, and where our notes are judged. */
export interface Fitted {
  readonly notes: Array<HumanNote>
  readonly words: Array<HumanWord>
  /** Notes of the chart left out: sung where our copy has nothing. */
  readonly dropped: number
  /** Whether a note of ours is held against the chart: not before it, after it, or across an edit. */
  readonly judged: (note: ChartNote) => boolean
}

/** Our notes count this far before the chart's first note and after its last. */
const MARGIN_SECONDS = 1

export const applyFit = (human: Human, fit: Fit): Fitted => {
  const notes: Array<HumanNote> = []
  for (const note of human.notes) {
    const segment = segmentAt(fit, note.startSeconds)
    if (segment === undefined) continue
    const shift = shiftIn(segment, note.startSeconds)
    notes.push({
      startSeconds: note.startSeconds + shift,
      endSeconds: note.endSeconds + shift,
      midi: note.midi + fit.transpose,
      text: note.text
    })
  }
  const words: Array<HumanWord> = []
  for (const word of human.words) {
    const shift = shiftAt(fit, word.start)
    if (shift !== undefined) words.push({ text: word.text, start: word.start + shift })
  }
  // Stretches of our copy the chart speaks for: each segment's, joined across a gap that is no edit.
  const spans: Array<{ from: number; to: number }> = []
  fit.segments.forEach((segment, index) => {
    const from = segment.from + segment.startShift
    const to = segment.to + segment.endShift
    const before = fit.segments[index - 1]
    const last = spans.at(-1)
    if (last !== undefined && before !== undefined && Math.abs(segment.startShift - before.endShift) <= EDIT_SECONDS) {
      last.to = Math.max(last.to, to)
    } else spans.push({ from, to })
  })
  const judged = (note: ChartNote) =>
    spans.some((span) => note.endSeconds > span.from - MARGIN_SECONDS && note.startSeconds < span.to + MARGIN_SECONDS)
  return { notes, words, dropped: human.notes.length - notes.length, judged }
}

/** The chart is cut into blocks this long to find edits. */
const BLOCK_SECONDS = 10
/** The shifts tried: every hundredth of a second this far either way. */
const SHIFT_STEP = 0.01
const MAX_SHIFT_SECONDS = 180
/** The shift may creep this far from one block to the next for nothing: a copy up to 0.8% faster or slower. */
const CREEP_SECONDS = 0.08
/** What a jump costs, in frames of agreement: an edit must win this much singing back. */
const JUMP_FRAMES = 200
/** A jump stands only if each side's notes agree this many times more at their own shift than at the other side's, by this many notes. */
const PLAIN_TIMES = 2
const PLAIN_NOTES = 8
/** Another key than the chart's own must agree with this many times more of the singing. */
const KEY_MARGIN = 1.3
/** A segment's ends are tried this far from where the blocks put them. */
const FINE_SECONDS = 0.3
/** A segment shorter than this, or with fewer notes, has no drift to speak of: one shift. */
const DRIFT_MIN_SECONDS = 60
const DRIFT_MIN_NOTES = 40
/** Shifts agreeing with this share of the best's frames are as good as the best. */
const AS_GOOD = 0.995

interface Curves {
  /** Shifts tried: `first + index * SHIFT_STEP`. */
  readonly first: number
  readonly count: number
}

const shiftsFor = (human: Human, durationSeconds: number): Curves => {
  const start = human.notes[0]?.startSeconds ?? 0
  const end = human.notes.at(-1)?.endSeconds ?? 0
  // Every shift that leaves some of the chart on our copy, within reason.
  const first = Math.max(-MAX_SHIFT_SECONDS, -end)
  const last = Math.min(MAX_SHIFT_SECONDS, durationSeconds - start)
  return { first, count: Math.max(1, Math.round((last - first) / SHIFT_STEP) + 1) }
}

/** The key: semitones to add to the chart's pitches, 0 unless another key fits far better. */
const keyOf = (human: Human, sums: ReadonlyArray<Int32Array>, frames: number, shifts: Curves): number => {
  const best = Array.from({ length: 12 }, () => 0)
  for (let index = 0; index < shifts.count; index += 4) {
    const shift = shifts.first + index * SHIFT_STEP
    for (let key = 0; key < 12; key++) {
      let count = 0
      for (const note of human.notes) count += agreeing(sums, frames, note, shift, key)
      if (count > (best[key] ?? 0)) best[key] = count
    }
  }
  let key = 0
  for (let other = 1; other < 12; other++) if ((best[other] ?? 0) > (best[key] ?? 0)) key = other
  if (key !== 0 && (best[key] ?? 0) < KEY_MARGIN * (best[0] ?? 0)) key = 0
  return key > 6 ? key - 12 : key
}

/**
 * The shift of each block of the chart: the path through the blocks with
 * the most agreement, creeping for nothing and jumping at a price.
 */
const blockShifts = (
  blocks: ReadonlyArray<ReadonlyArray<HumanNote>>,
  sums: ReadonlyArray<Int32Array>,
  frames: number,
  shifts: Curves,
  key: number
): Array<number> => {
  const creep = Math.round(CREEP_SECONDS / SHIFT_STEP)
  const count = shifts.count
  let before = new Float64Array(count)
  const cameFrom: Array<Int32Array> = []
  for (const block of blocks) {
    const here = new Float64Array(count)
    const from = new Int32Array(count)
    let bestBefore = 0
    for (let index = 1; index < count; index++) if ((before[index] ?? 0) > (before[bestBefore] ?? 0)) bestBefore = index
    for (let index = 0; index < count; index++) {
      const shift = shifts.first + index * SHIFT_STEP
      let agreement = 0
      for (const note of block) agreement += agreeing(sums, frames, note, shift, key)
      // The best block before within a creep: nearest first, so a tie stays put.
      let near = index
      for (let step = 1; step <= creep; step++) {
        for (const other of [index - step, index + step]) {
          if (other >= 0 && other < count && (before[other] ?? 0) > (before[near] ?? 0)) near = other
        }
      }
      const jump = (before[bestBefore] ?? 0) - JUMP_FRAMES
      if (jump > (before[near] ?? 0)) {
        here[index] = agreement + jump
        from[index] = bestBefore
      } else {
        here[index] = agreement + (before[near] ?? 0)
        from[index] = near
      }
    }
    cameFrom.push(from)
    before = here
  }
  let at = 0
  for (let index = 1; index < count; index++) if ((before[index] ?? 0) > (before[at] ?? 0)) at = index
  const path: Array<number> = []
  for (let block = blocks.length - 1; block >= 0; block--) {
    path.unshift(shifts.first + at * SHIFT_STEP)
    at = cameFrom[block]?.[at] ?? at
  }
  return path
}

/** A run of blocks without a jump: its notes, and the shifts of its first and last blocks, at `from` and `to`. */
interface Run {
  notes: Array<HumanNote>
  readonly from: number
  to: number
  readonly startGuess: number
  endGuess: number
}

/** The shift a run's blocks put a time of the chart's at: their line, carried on past its ends. */
const runShift = (run: Run, seconds: number): number =>
  run.to - run.from < DRIFT_MIN_SECONDS
    ? (run.startGuess + run.endGuess) / 2
    : run.startGuess + ((seconds - run.from) / (run.to - run.from)) * (run.endGuess - run.startGuess)

interface Agreement {
  /** Frames of the notes where the vocals agree. */
  readonly frames: number
  /** Notes the vocals agree with for half their length or more. */
  readonly notes: number
}

const agreementOf = (
  note: HumanNote,
  run: Run,
  sums: ReadonlyArray<Int32Array>,
  frames: number,
  key: number
): Agreement => {
  const agreed = agreeing(sums, frames, note, runShift(run, note.startSeconds), key)
  return { frames: agreed, notes: agreed >= 0.5 * (note.endSeconds - note.startSeconds) * GRID ? 1 : 0 }
}

/** How well `notes` agree with the vocals, all at `run`'s shift. */
const agreementAt = (
  notes: ReadonlyArray<HumanNote>,
  run: Run,
  sums: ReadonlyArray<Int32Array>,
  frames: number,
  key: number
): Agreement => {
  let total = 0
  let agreed = 0
  for (const note of notes) {
    const one = agreementOf(note, run, sums, frames, key)
    total += one.frames
    agreed += one.notes
  }
  return { frames: total, notes: agreed }
}

/**
 * Where to cut between two runs, a jump apart: the index, in the two runs'
 * notes end to end, of the first note at the right run's shift, and how
 * well the notes then agree. Notes of the right run that would land where
 * the left run's already are (the jump is backward: their copy has a
 * section ours lacks) agree with nothing: they will be left out.
 */
const cutBetween = (
  left: Run,
  right: Run,
  sums: ReadonlyArray<Int32Array>,
  frames: number,
  key: number
): Agreement & { readonly cut: number } => {
  const both = [...left.notes, ...right.notes]
  const boundary = right.notes[0]?.startSeconds ?? 0
  const low = Math.max(
    1,
    both.findIndex((note) => note.startSeconds >= boundary - BLOCK_SECONDS)
  )
  const high = Math.max(low, both.findLastIndex((note) => note.startSeconds < boundary + BLOCK_SECONDS) + 1)
  const asLeft = both.map((note) => agreementOf(note, left, sums, frames, key))
  const asRight = both.map((note) => agreementOf(note, right, sums, frames, key))
  let best: (Agreement & { readonly cut: number }) | undefined
  for (let cut = low; cut <= high; cut++) {
    const last = both[cut - 1]
    const coveredTo =
      last === undefined ? Number.NEGATIVE_INFINITY : last.endSeconds + runShift(left, last.startSeconds)
    let total = 0
    let agreed = 0
    both.forEach((note, index) => {
      const lands = note.startSeconds + runShift(right, note.startSeconds) >= coveredTo
      const one = index < cut ? asLeft[index] : lands ? asRight[index] : undefined
      total += one?.frames ?? 0
      agreed += one?.notes ?? 0
    })
    const nearer = Math.abs(cut - left.notes.length) < Math.abs((best?.cut ?? cut) - left.notes.length)
    if (best === undefined || total > best.frames || (total === best.frames && nearer)) {
      best = { cut, frames: total, notes: agreed }
    }
  }
  return best ?? { cut: left.notes.length, frames: 0, notes: 0 }
}

/** A segment's shift at its first note's start and its last note's end: where its notes agree with the vocals best. */
const fineShifts = (
  notes: ReadonlyArray<HumanNote>,
  sums: ReadonlyArray<Int32Array>,
  frames: number,
  key: number,
  startGuess: number,
  endGuess: number
): { readonly startShift: number; readonly endShift: number } => {
  const from = notes[0]?.startSeconds ?? 0
  const to = notes.at(-1)?.endSeconds ?? from
  const drifts = to - from >= DRIFT_MIN_SECONDS && notes.length >= DRIFT_MIN_NOTES
  const steps = Math.round(FINE_SECONDS / SHIFT_STEP)
  const along = notes.map((note) => (to > from ? (note.startSeconds - from) / (to - from) : 0))
  const count = (startShift: number, endShift: number) => {
    let total = 0
    for (let k = 0; k < notes.length; k++) {
      const note = notes[k]
      if (note !== undefined) {
        total += agreeing(sums, frames, note, startShift + (along[k] ?? 0) * (endShift - startShift), key)
      }
    }
    return total
  }
  const tried: Array<{ readonly startShift: number; readonly endShift: number; readonly count: number }> = []
  const middle = (startGuess + endGuess) / 2
  for (let i = -steps; i <= steps; i++) {
    if (!drifts) {
      const shift = middle + i * SHIFT_STEP
      tried.push({ startShift: shift, endShift: shift, count: count(shift, shift) })
      continue
    }
    for (let j = -steps; j <= steps; j++) {
      const startShift = startGuess + i * SHIFT_STEP
      const endShift = endGuess + j * SHIFT_STEP
      tried.push({ startShift, endShift, count: count(startShift, endShift) })
    }
  }
  const best = tried.reduce((most, one) => Math.max(most, one.count), 0)
  // The middle of the shifts as good as the best: the best alone is the first of a plateau, or its luckiest corner.
  const good = tried.filter((one) => one.count >= AS_GOOD * best)
  const mean = (pick: (one: (typeof good)[number]) => number) =>
    good.reduce((sum, one) => sum + pick(one), 0) / Math.max(1, good.length)
  const startShift = mean((one) => one.startShift)
  const endShift = mean((one) => one.endShift)
  if (count(startShift, endShift) >= AS_GOOD * best) return { startShift, endShift }
  // Two plateaus with a dip between: the best itself.
  const top = tried.find((one) => one.count === best)
  return { startShift: top?.startShift ?? startShift, endShift: top?.endShift ?? endShift }
}

/** Lines a hand-made chart up with our copy of the song, from the vocals' pitch track. */
export const fitHuman = (human: Human, track: Vocals): Fit => {
  const frames = framesOf(track)
  const vocals = vocalsOn(track, frames)
  const sums = agreeingSoFar(vocals)
  const first = human.notes[0]?.startSeconds ?? 0
  if (human.notes.length === 0) return { version: 2, transpose: 0, segments: [] }
  const shifts = shiftsFor(human, frames / GRID)
  const key = keyOf(human, sums, frames, shifts)

  const blocks: Array<Array<HumanNote>> = []
  for (const note of human.notes) {
    const index = Math.floor((note.startSeconds - first) / BLOCK_SECONDS)
    while (blocks.length <= index) blocks.push([])
    blocks[index]?.push(note)
  }
  const path = blockShifts(blocks, sums, frames, shifts, key)

  // Runs of blocks without a jump.
  const runs: Array<Run> = []
  let lastShift = Number.NaN
  blocks.forEach((block, index) => {
    const shift = path[index] ?? 0
    const from = block[0]?.startSeconds
    const to = block.at(-1)?.endSeconds
    if (from === undefined || to === undefined) return
    const run = runs.at(-1)
    if (run === undefined || Math.abs(shift - lastShift) > EDIT_SECONDS) {
      runs.push({ notes: [...block], from, to, startGuess: shift, endGuess: shift })
    } else {
      run.notes.push(...block)
      run.to = to
      run.endGuess = shift
    }
    lastShift = shift
  })

  // A jump the notes don't plainly ask for is a repeat of the tune fitting by chance: undo it.
  const absorb = (index: number, into: number) => {
    const low = runs[Math.min(index, into)]
    const high = runs[Math.max(index, into)]
    const kept = runs[into]
    if (low === undefined || high === undefined || kept === undefined) return
    kept.notes = [...low.notes, ...high.notes]
    runs.splice(Math.min(index, into), 2, kept)
  }
  for (;;) {
    // A run between two at one shift: no copy has a section put in and the same length taken out again.
    const between = runs.findIndex((_, index) => {
      const before = runs[index - 1]
      const after = runs[index + 1]
      return before !== undefined && after !== undefined && Math.abs(after.startGuess - before.endGuess) <= EDIT_SECONDS
    })
    if (between !== -1) {
      absorb(between, between - 1)
      absorb(between, between - 1)
      continue
    }
    // Each side's notes must agree far better at their own shift than at the other side's.
    let undone = false
    for (let index = 0; index + 1 < runs.length && !undone; index++) {
      const left = runs[index]
      const right = runs[index + 1]
      if (left === undefined || right === undefined) continue
      const both = [...left.notes, ...right.notes]
      const { cut } = cutBetween(left, right, sums, frames, key)
      const last = both[cut - 1]
      const coveredTo = last === undefined ? 0 : last.endSeconds + runShift(left, last.startSeconds)
      const leftNotes = both.slice(0, cut)
      const rightNotes = both
        .slice(cut)
        .filter((note) => note.startSeconds + runShift(right, note.startSeconds) >= coveredTo)
      const plain = (notes: ReadonlyArray<HumanNote>, own: Run, other: Run) => {
        const mine = agreementAt(notes, own, sums, frames, key)
        const theirs = agreementAt(notes, other, sums, frames, key)
        return mine.frames >= PLAIN_TIMES * theirs.frames && mine.notes >= theirs.notes + PLAIN_NOTES
      }
      const leftPlain = plain(leftNotes, left, right)
      const rightPlain = plain(rightNotes, right, left)
      if (leftPlain && rightPlain) continue
      // One shift for both, then: the side's that more of their notes agree at.
      const leftGoes =
        agreementAt(both, right, sums, frames, key).frames > agreementAt(both, left, sums, frames, key).frames
      absorb(leftGoes ? index : index + 1, leftGoes ? index + 1 : index)
      undone = true
    }
    if (!undone) break
  }
  // Where a jump falls is known only to the block: move it note by note to where both sides agree best.
  for (let index = 0; index + 1 < runs.length; index++) {
    const left = runs[index]
    const right = runs[index + 1]
    if (left === undefined || right === undefined) continue
    const both = [...left.notes, ...right.notes]
    const { cut } = cutBetween(left, right, sums, frames, key)
    left.notes = both.slice(0, cut)
    right.notes = both.slice(cut)
  }

  const segments: Array<FitSegment> = []
  let coveredTo = Number.NEGATIVE_INFINITY
  for (const run of runs) {
    if (run.notes.length === 0) continue
    const { startShift, endShift } = fineShifts(run.notes, sums, frames, key, run.startGuess, run.endGuess)
    const from = run.notes[0]?.startSeconds ?? 0
    const to = run.notes.at(-1)?.endSeconds ?? from
    const whole: FitSegment = { from, to, startShift, endShift }
    // Notes that would land where the segment before already has the chart: our copy lacks them.
    // So do notes that would land before our copy starts or after it ends.
    const kept = run.notes.filter((note) => {
      const lands = note.startSeconds + shiftIn(whole, note.startSeconds)
      return lands >= Math.max(0, coveredTo) && lands < frames / GRID
    })
    const firstKept = kept[0]
    const lastKept = kept.at(-1)
    if (firstKept === undefined || lastKept === undefined) continue
    segments.push({
      from: firstKept.startSeconds,
      to: lastKept.endSeconds,
      startShift: shiftIn(whole, firstKept.startSeconds),
      endShift: shiftIn(whole, lastKept.endSeconds)
    })
    coveredTo = lastKept.endSeconds + shiftIn(whole, lastKept.endSeconds)
  }

  const untransposed: Fit = { version: 2, transpose: key, segments }
  const gaps: Array<number> = []
  for (const note of applyFit(human, untransposed).notes) {
    const from = Math.max(0, Math.round(note.startSeconds * GRID))
    const to = Math.min(frames, Math.round(note.endSeconds * GRID))
    for (let t = from; t < to; t++) {
      const sung = vocals[t] ?? Number.NaN
      if (!Number.isNaN(sung)) gaps.push(sung - note.midi)
    }
  }
  const octave = gaps.length === 0 ? 0 : 12 * Math.round(median(gaps) / 12)
  return { version: 2, transpose: key + octave, segments }
}

// WHAT THE FIT IS WORTH

export interface FitWindow {
  /** Our copy's seconds. */
  readonly from: number
  readonly notes: number
  /** The share of the notes' frames where the vocals are voiced, and where they agree, octaves aside. */
  readonly voiced: number
  readonly agree: number
  /** The shift, within 0.3 s, at which this window alone would agree best, and how well. */
  readonly bestShift: number
  readonly bestAgree: number
}

export interface FitReport {
  readonly agree: number
  /** The share of agreeing frames in the chart's own octave (after the fit's octaves), not one above or below. */
  readonly sameOctave: number
  readonly dropped: number
  /**
   * Where the voice starts against where the chart's notes do, for notes after a
   * rest in both: the median of voice minus chart in ms, and how many notes.
   */
  readonly onsetMs: number
  readonly onsets: number
  /** The same for where notes before a rest end. */
  readonly endMs: number
  readonly ends: number
  readonly windows: Array<FitWindow>
}

/** A rest this long before a note makes its start a clean one to time. */
const REST_SECONDS = 0.2
/** The voice's start is looked for this far from the chart's. */
const NEAR_SECONDS = 0.3

/** How well a fitted chart sits on the vocals, window by window, and whether its notes start where the voice does. */
export const fitReport = (human: Human, fit: Fit, track: Vocals): FitReport => {
  const frames = framesOf(track)
  const vocals = vocalsOn(track, frames)
  const fitted = applyFit(human, fit)
  const count = (notes: ReadonlyArray<ChartNote>, shift: number) => {
    let voiced = 0
    let agree = 0
    let same = 0
    let total = 0
    for (const note of notes) {
      const from = Math.max(0, Math.round((note.startSeconds + shift) * GRID))
      const to = Math.min(frames, Math.round((note.endSeconds + shift) * GRID))
      for (let t = from; t < to; t++) {
        total++
        const sung = vocals[t] ?? Number.NaN
        if (Number.isNaN(sung)) continue
        voiced++
        if (foldedGap(sung, note.midi) < 1) agree++
        if (Math.abs(sung - note.midi) < 1) same++
      }
    }
    return { voiced, agree, same, total: Math.max(1, total) }
  }
  const windows: Array<FitWindow> = []
  const end = fitted.notes.at(-1)?.endSeconds ?? 0
  for (let from = Math.floor((fitted.notes[0]?.startSeconds ?? 0) / 10) * 10; from < end; from += 10) {
    const part = fitted.notes.filter((note) => note.startSeconds >= from && note.startSeconds < from + 10)
    if (part.length === 0) continue
    const here = count(part, 0)
    let bestShift = 0
    let bestAgree = here.agree
    for (let step = -30; step <= 30; step++) {
      const agree = count(part, step * SHIFT_STEP).agree
      if (agree > bestAgree) {
        bestAgree = agree
        bestShift = step * SHIFT_STEP
      }
    }
    windows.push({
      from,
      notes: part.length,
      voiced: here.voiced / here.total,
      agree: here.agree / here.total,
      bestShift,
      bestAgree: bestAgree / here.total
    })
  }
  // Clean starts and ends: the chart rests, and so does the voice, just before the start (after the end).
  const rate = track.frameRate
  const voicedAt = (frame: number) => !Number.isNaN(track.midi[frame] ?? Number.NaN)
  const rest = Math.round(REST_SECONDS * rate)
  const near = Math.round(NEAR_SECONDS * rate)
  const onsets: Array<number> = []
  const ends: Array<number> = []
  fitted.notes.forEach((note, index) => {
    const before = fitted.notes[index - 1]
    const after = fitted.notes[index + 1]
    if (before === undefined || note.startSeconds - before.endSeconds >= REST_SECONDS) {
      const at = Math.round(note.startSeconds * rate)
      let found: number | undefined
      for (let frame = at - near; frame <= at + near; frame++) {
        if (!voicedAt(frame) || foldedGap(track.midi[frame] ?? 0, note.midi) > 2) continue
        let rested = true
        for (let k = 1; k <= rest; k++) if (voicedAt(frame - k)) rested = false
        if (rested && (found === undefined || Math.abs(frame - at) < Math.abs(found - at))) found = frame
      }
      if (found !== undefined) onsets.push(found / rate - note.startSeconds)
    }
    if (after === undefined || after.startSeconds - note.endSeconds >= REST_SECONDS) {
      const at = Math.round(note.endSeconds * rate)
      let found: number | undefined
      for (let frame = at - near; frame <= at + near; frame++) {
        if (!voicedAt(frame - 1) || foldedGap(track.midi[frame - 1] ?? 0, note.midi) > 2) continue
        let rested = true
        for (let k = 0; k < rest; k++) if (voicedAt(frame + k)) rested = false
        if (rested && (found === undefined || Math.abs(frame - at) < Math.abs(found - at))) found = frame
      }
      if (found !== undefined) ends.push(found / rate - note.endSeconds)
    }
  })
  const all = count(fitted.notes, 0)
  return {
    agree: all.agree / all.total,
    sameOctave: all.same / Math.max(1, all.agree),
    dropped: fitted.dropped,
    onsetMs: Math.round(1000 * median(onsets)),
    onsets: onsets.length,
    endMs: Math.round(1000 * median(ends)),
    ends: ends.length,
    windows
  }
}

// SCORING

/** `notes` laid out a frame a second `GRID` times: each frame its note's pitch, NaN where there is none. */
export const raster = (notes: ReadonlyArray<ChartNote>, frames: number): Float32Array => {
  const out = new Float32Array(frames).fill(Number.NaN)
  for (const note of notes) {
    const from = Math.max(0, Math.round(note.startSeconds * GRID))
    const to = Math.min(frames, Math.round(note.endSeconds * GRID))
    for (let t = from; t < to; t++) out[t] = note.midi
  }
  return out
}

export interface Matching {
  /** For each of our notes, the index of the note of theirs it is matched with, or -1. */
  readonly ofOurs: Int32Array
  /** For each of their notes, the index of the note of ours it is matched with, or -1. */
  readonly ofTheirs: Int32Array
  readonly hits: number
}

/**
 * Our notes matched with theirs one to one: each of ours, in order, takes the
 * nearest free note of theirs starting within `onsetSeconds` and within a
 * semitone (octaves aside when `anyOctave`).
 */
export const matchNotes = (
  ours: ReadonlyArray<ChartNote>,
  theirs: ReadonlyArray<ChartNote>,
  onsetSeconds = ONSET_SECONDS,
  anyOctave = false
): Matching => {
  const ofOurs = new Int32Array(ours.length).fill(-1)
  const ofTheirs = new Int32Array(theirs.length).fill(-1)
  let hits = 0
  ours.forEach((note, index) => {
    let best = -1
    for (let k = 0; k < theirs.length; k++) {
      const other = theirs[k]
      if (other === undefined || ofTheirs[k] !== -1) continue
      const gap = Math.abs(other.startSeconds - note.startSeconds)
      const apart = anyOctave ? foldedGap(other.midi, note.midi) : Math.abs(other.midi - note.midi)
      if (gap <= onsetSeconds && apart <= PITCH_SEMITONES) {
        if (best === -1 || gap < Math.abs((theirs[best]?.startSeconds ?? 0) - note.startSeconds)) best = k
      }
    }
    if (best !== -1) {
      ofTheirs[best] = index
      ofOurs[index] = best
      hits++
    }
  })
  return { ofOurs, ofTheirs, hits }
}

const f1Of = (hits: number, ours: number, theirs: number) => {
  const precision = ours === 0 ? 0 : hits / ours
  const recall = theirs === 0 ? 0 : hits / theirs
  return { precision, recall, f1: precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall) }
}

export const percent = (value: number) => `${(100 * value).toFixed(1)}`

/** The columns `chart-vs-human.ts` has always had, for notes: see its header. */
export const scoreNotes = (ours: ReadonlyArray<ChartNote>, theirs: ReadonlyArray<ChartNote>, frames: number) => {
  const { hits } = matchNotes(ours, theirs)
  const { precision, recall, f1 } = f1Of(hits, ours.length, theirs.length)
  const onsets = ours.map((note) =>
    theirs.reduce((nearest, other) => Math.min(nearest, Math.abs(other.startSeconds - note.startSeconds)), 9)
  )
  const ourFrames = raster(ours, frames)
  const theirFrames = raster(theirs, frames)
  let theirTime = 0
  let both = 0
  let right = 0
  let ourTime = 0
  let extra = 0
  for (let t = 0; t < frames; t++) {
    const mine = ourFrames[t] ?? Number.NaN
    const other = theirFrames[t] ?? Number.NaN
    if (!Number.isNaN(other)) theirTime++
    if (!Number.isNaN(mine)) ourTime++
    if (!Number.isNaN(other) && !Number.isNaN(mine)) {
      both++
      if (Math.abs(mine - other) <= PITCH_SEMITONES) right++
    }
    if (!Number.isNaN(mine) && Number.isNaN(other)) extra++
  }
  return {
    notes: ours.length,
    F1: percent(f1),
    P: percent(precision),
    R: percent(recall),
    onset: Math.round(1000 * median(onsets)),
    covered: percent(both / Math.max(1, theirTime)),
    pitch: percent(right / Math.max(1, both)),
    extra: percent(extra / Math.max(1, ourTime))
  }
}

const normal = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[’‘`]/g, "'")
    .replace(/[^a-z0-9]/g, "")
    .replace(/in$/, "ing")

/** Pairs of words with the same spelling, in order, within 3 s: the longest such run (LCS). */
export const matchWords = (
  ours: ReadonlyArray<HumanWord>,
  theirs: ReadonlyArray<HumanWord>
): Array<readonly [number, number]> => {
  const n = ours.length
  const m = theirs.length
  const a = ours.map((word) => normal(word.text))
  const b = theirs.map((word) => normal(word.text))
  const table = new Uint16Array((n + 1) * (m + 1))
  const at = (i: number, j: number) => i * (m + 1) + j
  const same = (i: number, j: number) =>
    a[i] !== "" && a[i] === b[j] && Math.abs((ours[i]?.start ?? 0) - (theirs[j]?.start ?? 0)) < 3
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[at(i, j)] = same(i, j)
        ? (table[at(i + 1, j + 1)] ?? 0) + 1
        : Math.max(table[at(i + 1, j)] ?? 0, table[at(i, j + 1)] ?? 0)
    }
  }
  const pairs: Array<readonly [number, number]> = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (same(i, j)) pairs.push([i++, j++])
    else if ((table[at(i + 1, j)] ?? 0) >= (table[at(i, j + 1)] ?? 0)) i++
    else j++
  }
  return pairs
}

/** The words' columns: the share of theirs we start within 150 ms and 300 ms of, and the median gap. */
export const scoreWords = (ours: ReadonlyArray<HumanWord>, theirs: ReadonlyArray<HumanWord>) => {
  const pairs = matchWords(ours, theirs)
  const signed = pairs.map(([i, j]) => (ours[i]?.start ?? 0) - (theirs[j]?.start ?? 0))
  const gaps = signed.map(Math.abs)
  return {
    "words ±0.15": percent(gaps.filter((gap) => gap <= 0.15).length / Math.max(1, theirs.length)),
    "words ±0.3": percent(gaps.filter((gap) => gap <= 0.3).length / Math.max(1, theirs.length)),
    "word gap": Math.round(1000 * median(gaps)),
    /** Not a column: ours minus theirs, the median in ms, to check a fit by. */
    wordBiasMs: Math.round(1000 * median(signed))
  }
}

// MORE COLUMNS

/** The mic's readings a second, as the app's scorer expects them. */
const READINGS_PER_SECOND = 1000 / 30
/** The lag the app's scorer first assumes: the simulated singer is heard this late, so it starts out right. */
const SINGER_LAG = 0.2

/**
 * What the app's own scorer (`@karaoke/dsp`) gives someone who sings
 * `sung` perfectly while `charted` is on screen: the share of the points.
 * The singer sings each note at its pitch (in the chart's tuning, since a
 * hand-made chart is in whole semitones), and nothing between notes.
 */
export const singScore = (charted: ReadonlyArray<ChartNote>, sung: ReadonlyArray<ChartNote>, tuning = 0): number => {
  if (charted.length === 0) return 0
  const chart: Chart = { tuning, low: 48, high: 72, notes: charted, lines: [] }
  const scorer = new Scorer(chart)
  const end = Math.max(charted.at(-1)?.endSeconds ?? 0, sung.at(-1)?.endSeconds ?? 0) + 1
  let index = 0
  for (let k = 0; k / READINGS_PER_SECOND < end; k++) {
    const seconds = k / READINGS_PER_SECOND
    while ((sung[index]?.endSeconds ?? Number.POSITIVE_INFINITY) <= seconds) index++
    const note = sung[index]
    const midi = note !== undefined && note.startSeconds <= seconds ? note.midi : null
    scorer.hear(seconds + SINGER_LAG, [[0, midi]])
  }
  return scorer.score() / 10_000
}

/** A note's end matches when it is this near the other's, or within this share of the other's length. */
const END_SECONDS = 0.1
const END_SHARE = 0.2

/**
 * Columns beside the old ones, for steering by:
 *
 * - `F1 50` / `F1 200`: the F1 with starts within 50 ms and 200 ms. Far
 *   apart, and the misses are near misses; close, and they are not about timing;
 * - `F1 oct`: the F1 with octaves aside, as the app scores a singer;
 * - `F1 len`: the F1 where the end must match too (within 100 ms or a fifth
 *   of their note's length);
 * - `game P`: the share of our chart's points the app gives someone singing
 *   their chart perfectly (our notes they wouldn't sing cost points);
 * - `game R`: the share of their chart's points it gives someone singing
 *   ours perfectly (their notes we lack cost points); `game F`: the two together.
 */
export const moreScores = (ours: ReadonlyArray<ChartNote>, theirs: ReadonlyArray<ChartNote>, tuning = 0) => {
  const f1At = (onsetSeconds: number, anyOctave = false) =>
    f1Of(matchNotes(ours, theirs, onsetSeconds, anyOctave).hits, ours.length, theirs.length).f1
  const matching = matchNotes(ours, theirs)
  let withEnds = 0
  matching.ofOurs.forEach((other, index) => {
    const mine = ours[index]
    const their = theirs[other]
    if (mine === undefined || their === undefined) return
    const allowed = Math.max(END_SECONDS, END_SHARE * (their.endSeconds - their.startSeconds))
    if (Math.abs(mine.endSeconds - their.endSeconds) <= allowed) withEnds++
  })
  // A hand-made chart is in whole semitones: its singer sings them in the recording's tuning.
  const inTune = (notes: ReadonlyArray<ChartNote>) => notes.map((note) => ({ ...note, midi: note.midi + tuning }))
  const gameP = singScore(ours, inTune(theirs), tuning)
  const gameR = singScore(inTune(theirs), ours, tuning)
  return {
    "F1 50": percent(f1At(0.05)),
    "F1 200": percent(f1At(0.2)),
    "F1 oct": percent(f1At(ONSET_SECONDS, true)),
    "F1 len": percent(f1Of(withEnds, ours.length, theirs.length).f1),
    "game P": percent(gameP),
    "game R": percent(gameR),
    "game F": percent(gameP + gameR === 0 ? 0 : (2 * gameP * gameR) / (gameP + gameR))
  }
}

// WHY

/** Why a note of theirs was missed, or a note of ours matched nothing. */
export type Cause =
  | "hit"
  /** A note of the other chart starts within 100 ms, at another pitch: an octave off, 1-2 semitones, or more. */
  | "pitch: octave"
  | "pitch: 1-2"
  | "pitch: more"
  /** The right pitch, starting 100-250 ms away: ours before theirs, or after. */
  | "ours early"
  | "ours late"
  /** It starts inside a note of the other chart (which started over 100 ms before), on its pitch or another. */
  | "inside, same pitch"
  | "inside, other pitch"
  /** The other chart has no note anywhere in it. */
  | "nothing there"
  | "other"

export const CAUSES: ReadonlyArray<Cause> = [
  "hit",
  "ours early",
  "ours late",
  "pitch: octave",
  "pitch: 1-2",
  "pitch: more",
  "inside, same pitch",
  "inside, other pitch",
  "nothing there",
  "other"
]

/** A start this far off, at the right pitch, is a note timed wrong rather than another note. */
const LATE_SECONDS = 0.25
/** A note starts inside another when the other still has this long to run. */
const INSIDE_SECONDS = 0.03
/** Pitches up to this far apart are a step out; further, another note altogether. */
const STEP_SEMITONES = 2.5

const pitchCause = (gap: number): Cause =>
  foldedGap(gap, 0) <= PITCH_SEMITONES
    ? "pitch: octave"
    : Math.abs(gap) <= STEP_SEMITONES
      ? "pitch: 1-2"
      : "pitch: more"

/**
 * Why `note` (unmatched) found no partner among `others`; `oursMinusTheirs`
 * turns a start gap (others minus note) into ours minus theirs.
 */
const causeOf = (note: ChartNote, others: ReadonlyArray<ChartNote>, oursMinusTheirs: 1 | -1): Cause => {
  let nearest: ChartNote | undefined
  let timedWrong: ChartNote | undefined
  let inside: ChartNote | undefined
  let overlaps = false
  for (const other of others) {
    const gap = Math.abs(other.startSeconds - note.startSeconds)
    const samePitch = Math.abs(other.midi - note.midi) <= PITCH_SEMITONES
    if (gap <= ONSET_SECONDS && !samePitch) {
      if (nearest === undefined || gap < Math.abs(nearest.startSeconds - note.startSeconds)) nearest = other
    }
    if (gap > ONSET_SECONDS && gap <= LATE_SECONDS && samePitch) {
      if (timedWrong === undefined || gap < Math.abs(timedWrong.startSeconds - note.startSeconds)) timedWrong = other
    }
    if (
      other.startSeconds < note.startSeconds - ONSET_SECONDS &&
      other.endSeconds > note.startSeconds + INSIDE_SECONDS
    ) {
      inside = other
    }
    if (other.startSeconds < note.endSeconds && other.endSeconds > note.startSeconds) overlaps = true
  }
  if (timedWrong !== undefined) {
    return oursMinusTheirs * (timedWrong.startSeconds - note.startSeconds) < 0 ? "ours early" : "ours late"
  }
  if (nearest !== undefined) return pitchCause(nearest.midi - note.midi)
  if (inside !== undefined) {
    return Math.abs(inside.midi - note.midi) <= PITCH_SEMITONES ? "inside, same pitch" : "inside, other pitch"
  }
  return overlaps ? "other" : "nothing there"
}

export interface Why {
  /** The cause of each of their notes, and of each of ours, in order. */
  readonly theirs: Array<Cause>
  readonly ours: Array<Cause>
  /** Among notes at the right pitch starting 100-250 ms off: ours minus theirs, the median in ms. */
  readonly offMs: number
  /** Among matched notes: ours minus theirs, the median in ms. */
  readonly hitMs: number
}

/**
 * Why each note of theirs was missed and why each of ours matched nothing.
 * `theirs`: "ours early/late" (we have it, timed wrong), "pitch: …" (we
 * have a note there at another pitch), "inside, …" (it starts inside a note
 * of ours: we held one note through two of theirs, or through a change of
 * pitch), "nothing there" (we have no note at all). `ours`: the same from
 * our side, where "inside, same pitch" is a note of theirs we cut in two,
 * "inside, other pitch" a wobble or slide we made a note of, and "nothing
 * there" a note where their chart is silent.
 */
export const whyOf = (ours: ReadonlyArray<ChartNote>, theirs: ReadonlyArray<ChartNote>): Why => {
  const matching = matchNotes(ours, theirs)
  const off: Array<number> = []
  const hit: Array<number> = []
  const theirCauses = theirs.map((note, index): Cause => {
    const mine = ours[matching.ofTheirs[index] ?? -1]
    if (mine !== undefined) {
      hit.push(mine.startSeconds - note.startSeconds)
      return "hit"
    }
    const cause = causeOf(note, ours, 1)
    if (cause === "ours early" || cause === "ours late") {
      const nearest = ours
        .filter((other) => Math.abs(other.midi - note.midi) <= PITCH_SEMITONES)
        .reduce(
          (best, other) =>
            Math.abs(other.startSeconds - note.startSeconds) < Math.abs(best)
              ? other.startSeconds - note.startSeconds
              : best,
          9
        )
      off.push(nearest)
    }
    return cause
  })
  const ourCauses = ours.map(
    (note, index): Cause => ((matching.ofOurs[index] ?? -1) !== -1 ? "hit" : causeOf(note, theirs, -1))
  )
  return {
    theirs: theirCauses,
    ours: ourCauses,
    offMs: Math.round(1000 * median(off)),
    hitMs: Math.round(1000 * median(hit))
  }
}

export const tally = (causes: ReadonlyArray<Cause>): Record<Cause, number> => {
  const counts = Object.fromEntries(CAUSES.map((cause) => [cause, 0])) as Record<Cause, number>
  for (const cause of causes) counts[cause]++
  return counts
}

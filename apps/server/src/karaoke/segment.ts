import type { ChartNote } from "@karaoke/api"
import type { PitchTrack } from "./track.ts"

/*
 * The song's notes from the vocals alone, without its lyrics: the pitch
 * track (`track.ts`) cut into notes all at once, not frame by frame.
 *
 * 1. Each frame's evidence (`evidenceOf`): how sure the tracker is of a
 *    voice there, and its pitch. Frames just under the tracker's voicing
 *    threshold count for a little, so a soft or breathy syllable with a
 *    steady pitch still makes a note and a held note isn't broken by an
 *    unsure frame; frames quieter than the gate count for nothing.
 *
 * 2. The held pitches (`heldOf`): the cheapest path through a small hidden
 *    Markov model, as pYIN's note tracking does (Mauch et al. 2015), with
 *    one state a semitone of the song's own tuning and one for silence. A
 *    frame costs a note the square of its distance from the note's
 *    semitone, up to a cap (a frame far off is the tracker hopping to a
 *    harmony or an octave, and says no more by being further), and costs
 *    less while the pitch is sliding; a note costs a fixed price to start.
 *    So vibrato, a scoop into a note and a hop to the octave for a few
 *    frames stay inside the note, because leaving it and coming back costs
 *    more than they do, while a step that is held is found where it
 *    happens. Nothing is decided until the whole song has been heard.
 *
 * 3. Where a syllable starts (`track.onset`, `onsetStrength.ts`):
 *    - a held pitch is cut at each strong onset inside it: the syllables
 *      sung on one pitch, which the pitch alone can't tell apart;
 *    - a change of pitch moves onto the onset near it. Going up, a singer
 *      starts the syllable and then reaches for the note, so the onset is
 *      up to `snapSeconds` before the pitch arrives; going down, the pitch
 *      falls away at the end of a syllable before the next starts, so the
 *      onset comes after.
 *
 * `chart.ts` judges the notes against the melody around them afterwards
 * (`fixStrays`). The `sync-review` skill says how this is held up against
 * hand-made charts.
 */

export interface SegmentCosts {
  /** Frames quieter than this share of the vocals' loud frames are silence. */
  readonly gateShare: number
  /** The tracker's confidence at which a frame starts to count as voice, and at which it counts in full. */
  readonly faintConfidence: number
  readonly sureConfidence: number
  /**
   * What a frame of voice costs silence, and a frame without one costs a
   * note. A voiced frame costs silence more than a note it slides through
   * (so a scoop stays with its note), less than a note it sits far off (so
   * a stray frame at a note's edge is left out).
   */
  readonly voice: number
  readonly unvoiced: number
  /** What a frame a semitone off costs a note; it grows with the square of the distance. */
  readonly pitch: number
  /** Semitones past which a frame is no further off: an outlier. */
  readonly capSemitones: number
  /** What a frame an octave off costs on top, in semitones squared: the tracker's slip. */
  readonly octave: number
  /** Semitones a second the pitch moves at which a frame counts half: a slide. */
  readonly slideSpeed: number
  /** Semitones a second past which a move is the tracker's leap, not a slide: it counts in full. */
  readonly leapSpeed: number
  /** What a note costs to start after silence, and straight after another note. */
  readonly start: number
  readonly change: number
  /** Notes shorter than this are dropped: a breath, a consonant. */
  readonly minSeconds: number
  /** A held pitch is cut where the onset strength peaks at this or more... */
  readonly cutOnset: number
  /** ...no nearer its ends, or another cut, than this. */
  readonly cutEdgeSeconds: number
  /** A change of pitch moves onto an onset of this strength or more... */
  readonly snapOnset: number
  /** ...up to this long before it when the pitch goes up, or after it either way. */
  readonly snapSeconds: number
  /** A note after a rest starts this long after its first frame: the tracker hears a voice a frame early. */
  readonly startLagSeconds: number
}

export const SEGMENT_COSTS: SegmentCosts = {
  gateShare: 0.08,
  faintConfidence: 0.2,
  sureConfidence: 0.5,
  voice: 1.5,
  unvoiced: 1,
  pitch: 1,
  capSemitones: 1.5,
  octave: 0.5,
  slideSpeed: 30,
  leapSpeed: 90,
  start: 4.5,
  change: 5,
  minSeconds: 0.08,
  cutOnset: 0.8,
  cutEdgeSeconds: 0.1,
  snapOnset: 0.4,
  snapSeconds: 0.15,
  startLagSeconds: 0.016
}

/** The frame rate the costs a frame are given at (SwiftF0's): another rate's frames cost in proportion. */
const COST_FRAME_RATE = 62.5

const median = (values: ReadonlyArray<number>): number => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}

/**
 * What each frame says: how much of a voice it holds, 0 to 1, and its pitch
 * (NaN where the tracker heard none), sure or not.
 */
export const evidenceOf = (
  track: PitchTrack,
  costs: SegmentCosts = SEGMENT_COSTS
): { readonly voice: Float32Array; readonly pitch: Float32Array } => {
  const frames = track.midi.length
  const loud = Float32Array.from(track.rms).sort()
  const gate = Math.max(costs.gateShare * (loud[Math.floor(loud.length * 0.95)] ?? 0), 1e-4)
  const voice = new Float32Array(frames)
  const pitch = new Float32Array(frames).fill(Number.NaN)
  for (let t = 0; t < frames; t++) {
    const sure = track.midi[t] ?? Number.NaN
    const midi = Number.isNaN(sure) ? (track.faint?.[t] ?? Number.NaN) : sure
    if (Number.isNaN(midi)) continue
    pitch[t] = midi
    // A track without the tracker's confidence is voiced or not, as it says.
    const heard =
      track.confidence === undefined
        ? Number.isNaN(sure)
          ? 0
          : 1
        : ((track.confidence[t] ?? 0) - costs.faintConfidence) / (costs.sureConfidence - costs.faintConfidence)
    // Quieter than half the gate is no voice; from there to one and a half times it, some.
    const level = (track.rms[t] ?? 0) / gate - 0.5
    voice[t] = Math.max(0, Math.min(1, heard)) * Math.max(0, Math.min(1, level))
  }
  return { voice, pitch }
}

/**
 * How far the sure frames sit from concert pitch, in semitones, -0.5 to
 * 0.5: the mean of their pitches' fractions, around the circle.
 */
export const tuningOfFrames = (pitch: Float32Array, voice: Float32Array): number => {
  let sine = 0
  let cosine = 0
  for (let t = 0; t < pitch.length; t++) {
    const midi = pitch[t] ?? Number.NaN
    if (Number.isNaN(midi) || (voice[t] ?? 0) < 1) continue
    const angle = 2 * Math.PI * (midi - Math.round(midi))
    sine += Math.sin(angle)
    cosine += Math.cos(angle)
  }
  return sine === 0 && cosine === 0 ? 0 : Math.atan2(sine, cosine) / (2 * Math.PI)
}

/** A stretch of frames held on one pitch: from `start` up to `end`. */
export interface Held {
  start: number
  end: number
  /** The median of its frames near the semitone it was heard on. */
  readonly midi: number
}

/** The frames' held pitches: the cheapest path through the model, cut where its state changes. */
export const heldOf = (track: PitchTrack, costs: SegmentCosts = SEGMENT_COSTS): Array<Held> => {
  const frames = track.midi.length
  const { voice, pitch } = evidenceOf(track, costs)
  const tuning = tuningOfFrames(pitch, voice)
  let low = Number.POSITIVE_INFINITY
  let high = Number.NEGATIVE_INFINITY
  for (let t = 0; t < frames; t++) {
    const midi = pitch[t] ?? Number.NaN
    if (Number.isNaN(midi) || (voice[t] ?? 0) <= 0) continue
    low = Math.min(low, midi)
    high = Math.max(high, midi)
  }
  if (low > high) return []
  // State 0 is silence; state k + 1 the semitone `first + k` of the song's tuning.
  const first = Math.floor(low - tuning)
  const width = Math.ceil(high - tuning) - first + 2
  const perFrame = COST_FRAME_RATE / track.frameRate
  const cap = costs.capSemitones * costs.capSemitones
  const slide = costs.slideSpeed / track.frameRate
  const leap = costs.leapSpeed / track.frameRate
  const cameFrom = new Uint16Array(frames * width)
  let cost = new Float64Array(width).fill(Number.POSITIVE_INFINITY)
  let next = new Float64Array(width)
  cost[0] = 0
  for (let t = 0; t < frames; t++) {
    const voiced = voice[t] ?? 0
    const midi = pitch[t] ?? Number.NaN
    // How much the frame says of its note's pitch: less in a slide.
    let weight = voiced
    if (!Number.isNaN(midi)) {
      const before = pitch[t - 1] ?? Number.NaN
      const after = pitch[t + 1] ?? Number.NaN
      const moved =
        !Number.isNaN(before) && !Number.isNaN(after)
          ? Math.abs(after - before) / 2
          : !Number.isNaN(before)
            ? Math.abs(midi - before)
            : !Number.isNaN(after)
              ? Math.abs(after - midi)
              : 0
      const speed = moved > leap ? 0 : moved / slide
      weight = voiced / (1 + speed * speed)
    }
    let cheapest = 0
    let cheapestCost = Number.POSITIVE_INFINITY
    for (let s = 1; s < width; s++) {
      const here = cost[s] ?? Number.POSITIVE_INFINITY
      if (here < cheapestCost) {
        cheapestCost = here
        cheapest = s
      }
    }
    const silence = cost[0] ?? Number.POSITIVE_INFINITY
    next[0] = Math.min(silence, cheapestCost) + perFrame * costs.voice * voiced
    cameFrom[t * width] = silence <= cheapestCost ? 0 : cheapest
    for (let s = 1; s < width; s++) {
      let from = s
      let least = cost[s] ?? Number.POSITIVE_INFINITY
      if (silence + costs.start < least) {
        least = silence + costs.start
        from = 0
      }
      if (cheapestCost + costs.change < least) {
        least = cheapestCost + costs.change
        from = cheapest
      }
      let off = 0
      if (!Number.isNaN(midi)) {
        const distance = midi - (first + s - 1 + tuning)
        const octaveOff = Math.min((distance - 12) ** 2, (distance + 12) ** 2) + costs.octave
        off = Math.min(distance * distance, cap, octaveOff)
      }
      next[s] = least + perFrame * (costs.unvoiced * (1 - voiced) + costs.pitch * weight * off)
      cameFrom[t * width + s] = from
    }
    const swap = cost
    cost = next
    next = swap
  }
  let state = 0
  for (let s = 1; s < width; s++) {
    if ((cost[s] ?? Number.POSITIVE_INFINITY) < (cost[state] ?? Number.POSITIVE_INFINITY)) state = s
  }
  const path = new Uint16Array(frames)
  for (let t = frames - 1; t >= 0; t--) {
    path[t] = state
    state = cameFrom[t * width + state] ?? 0
  }
  const held: Array<Held> = []
  let start = 0
  while (start < frames) {
    const s = path[start] ?? 0
    let end = start + 1
    while (end < frames && path[end] === s) end++
    if (s !== 0) {
      const semitone = first + s - 1 + tuning
      const near: Array<number> = []
      for (let t = start; t < end; t++) {
        const midi = pitch[t] ?? Number.NaN
        if (!Number.isNaN(midi) && (voice[t] ?? 0) > 0 && Math.abs(midi - semitone) <= 1) near.push(midi)
      }
      held.push({ start, end, midi: near.length > 0 ? median(near) : semitone })
    }
    start = end
  }
  return held
}

/**
 * Moves each change of pitch onto the strongest onset near it, where the
 * syllable starts: before it or after it when the pitch goes up, after it
 * when it goes down. Leaves each side at least the shortest note long.
 */
const snapChanges = (held: Array<Held>, onset: Float32Array, rate: number, costs: SegmentCosts): void => {
  const least = Math.max(1, Math.round(costs.minSeconds * rate))
  const reach = Math.round(costs.snapSeconds * rate)
  for (let i = 1; i < held.length; i++) {
    const before = held[i - 1]
    const note = held[i]
    if (before === undefined || note === undefined || before.end !== note.start) continue
    const from = Math.max(before.start + least, note.start - (note.midi > before.midi ? reach : 0))
    const to = Math.min(note.end - least, note.start + reach)
    let best = -1
    for (let t = from; t <= to; t++) {
      const strength = onset[t] ?? 0
      if (strength >= costs.snapOnset && (best === -1 || strength > (onset[best] ?? 0))) best = t
    }
    if (best === -1) continue
    before.end = best
    note.start = best
  }
}

/** The frames to cut a held pitch at: where the onset strength peaks inside it. */
const cutsOf = (note: Held, onset: Float32Array, rate: number, costs: SegmentCosts): Array<number> => {
  const edge = Math.max(1, Math.round(costs.cutEdgeSeconds * rate))
  const around = Math.max(1, Math.round(0.032 * rate))
  const cuts: Array<number> = []
  for (let t = note.start + edge; t <= note.end - edge; t++) {
    const strength = onset[t] ?? 0
    if (strength < costs.cutOnset || t - (cuts.at(-1) ?? Number.NEGATIVE_INFINITY) < edge) continue
    let peak = true
    for (let k = t - around; k <= t + around && peak; k++) {
      const other = onset[k] ?? 0
      if (other > strength || (other === strength && k < t)) peak = false
    }
    if (peak) cuts.push(t)
  }
  return cuts
}

/** The song's notes, from its pitch track alone. */
export const segmentNotes = (track: PitchTrack, costs: SegmentCosts = SEGMENT_COSTS): Array<ChartNote> => {
  const rate = track.frameRate
  const held = heldOf(track, costs).filter((note) => (note.end - note.start) / rate >= costs.minSeconds - 1e-9)
  const onset = track.onset
  if (onset !== undefined) snapChanges(held, onset, rate, costs)
  const notes: Array<ChartNote> = []
  held.forEach((note, i) => {
    const afterRest = held[i - 1]?.end !== note.start
    let startSeconds = note.start / rate + (afterRest ? costs.startLagSeconds : 0)
    for (const cut of onset === undefined ? [] : cutsOf(note, onset, rate, costs)) {
      notes.push({ startSeconds, endSeconds: cut / rate, midi: note.midi })
      startSeconds = cut / rate
    }
    notes.push({ startSeconds, endSeconds: note.end / rate, midi: note.midi })
  })
  return notes
}

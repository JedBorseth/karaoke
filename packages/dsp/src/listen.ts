// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

/*
 * The singer's mic front-end: what it hears, every 30 ms or so, turned into
 * a reading of their pitch and how loud they are. The microphone's samples
 * are brought down to about 16 kHz first (a voice's pitch lies far below
 * that), which makes YIN several times cheaper.
 *
 * The mic also hears the speakers, so a reading only counts as singing when
 * it is well above the room's level and clearly pitched. The room's level is
 * the quietest moments of the last fifteen seconds: the breaths between
 * lines and the gaps between verses. A shorter memory, or a less quiet share
 * of it, ends up measuring the singer's own voice in a long, busy phrase and
 * then mutes them for singing steadily.
 *
 * This can run inside an AudioWorklet's `process`, where a garbage collection
 * is an audible glitch: all working buffers are allocated once in
 * `makeListener`, and passing a reusable `out` reading to `listen` makes the
 * hot path completely zero-allocation.
 */

import { makePitchTracker, type PitchEstimate, type PitchTracker } from "./pitch.ts"

const TARGET_RATE = 16_000
/** Readings the room's level is judged from: about the last fifteen seconds. */
const FLOOR_READINGS = 450
/** The room's level: this share of the way up the recent readings. */
const FLOOR_SHARE = 0.05
/** Singing is at least this many times the floor (6 dB over it), and at least `MIN_LEVEL`. */
const ABOVE_FLOOR = 2
const MIN_LEVEL = 0.008

export interface Reading {
  /** The singer's pitch as a fractional MIDI note, or null when they are not singing. */
  midi: number | null
  /** How loud they are, 0 to 1, for a meter. */
  level: number
}

/**
 * One stamped reading of the singer: `[msAgo, midi, level]`.
 * `midi` is their pitch (fractional), null when no pitch is clear; `level`
 * is 0 to 1. Matches `packages/shared/src/karaoke.ts` in `joshborseth/music`.
 */
export type MicSample = readonly [msAgo: number, midi: number | null, level: number]

export interface Listener {
  /** How many samples a reading takes, from the end of the buffer. */
  readonly samplesNeeded: number
  /**
   * A reading from the latest samples (the end of `buffer`).
   * Pass a reusable `out` object on hot paths (e.g. an AudioWorklet) to
   * perform zero heap allocations; otherwise a fresh object is returned.
   */
  readonly listen: (buffer: Float32Array, out?: Reading) => Reading
}

export const makeListener = (sampleRate: number): Listener => {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new RangeError(`sampleRate must be a positive finite number, got ${sampleRate}`)
  }
  const factor = Math.max(1, Math.round(sampleRate / TARGET_RATE))
  const tracker: PitchTracker = makePitchTracker(sampleRate / factor)
  const reduced = new Float32Array(tracker.span)
  const samplesNeeded = tracker.span * factor
  // The level of each recent reading, oldest overwritten first, and a
  // scratch buffer sorted in place to find the room's noise floor.
  const recent = new Float64Array(FLOOR_READINGS)
  let recentIndex = 0
  let recentCount = 0
  const ordered = new Float64Array(FLOOR_READINGS)
  const estimateOut: PitchEstimate = { midi: Number.NaN, clarity: 0 }

  const roomLevel = (): number => {
    if (recentCount === 0) return 0
    for (let i = 0; i < FLOOR_READINGS; i++) {
      ordered[i] = i < recentCount ? (recent[i] ?? 0) : Number.POSITIVE_INFINITY
    }
    // A typed array sorts numerically in place without a comparator.
    ordered.sort()
    return ordered[Math.floor(recentCount * FLOOR_SHARE)] ?? 0
  }

  const write = (out: Reading | undefined, midi: number | null, level: number): Reading => {
    if (out !== undefined) {
      out.midi = midi
      out.level = level
      return out
    }
    return { midi, level }
  }

  const listen = (buffer: Float32Array, out?: Reading): Reading => {
    const start = buffer.length - samplesNeeded
    if (start < 0) return write(out, null, 0)
    let energy = 0
    for (let i = 0; i < reduced.length; i++) {
      let sum = 0
      for (let k = 0; k < factor; k++) sum += buffer[start + i * factor + k] ?? 0
      const sample = sum / factor
      reduced[i] = sample
      energy += sample * sample
    }
    const rms = Math.sqrt(energy / reduced.length)
    const level = Math.min(1, rms * 8)
    const loudEnough = rms >= Math.max(MIN_LEVEL, roomLevel() * ABOVE_FLOOR)
    recent[recentIndex] = rms
    recentIndex = (recentIndex + 1) % FLOOR_READINGS
    if (recentCount < FLOOR_READINGS) recentCount++
    if (!loudEnough) return write(out, null, level)
    tracker.estimate(reduced, 0, estimateOut)
    const midi = Number.isNaN(estimateOut.midi) ? null : Math.round(estimateOut.midi * 100) / 100
    return write(out, midi, level)
  }

  return { samplesNeeded, listen }
}

/** Readings waiting to be sent, each stamped with when it was heard. */
export interface Batch {
  readonly add: (reading: Readonly<Reading>, at: number) => void
  /** The readings as samples for a message sent at `now`, emptied. */
  readonly take: (now: number) => Array<MicSample>
}

export const makeBatch = (): Batch => {
  let readings: Array<{ readonly midi: number | null; readonly level: number; readonly at: number }> = []
  return {
    add: (reading, at) => {
      readings.push({ midi: reading.midi, level: reading.level, at })
      // A socket that can't send for a while keeps only the last few seconds.
      if (readings.length > 100) readings = readings.slice(-100)
    },
    take: (now) => {
      const samples = readings.map(
        ({ midi, level, at }): MicSample => [Math.max(0, Math.round(now - at)), midi, Math.round(level * 100) / 100]
      )
      readings = []
      return samples
    }
  }
}

const NOTE_NAMES = ["C", "C♯", "D", "D♯", "E", "F", "F♯", "G", "G♯", "A", "A♯", "B"]

/** A pitch as the UI shows it: "A4". */
export const noteName = (midi: number): string => {
  const nearest = Math.round(midi)
  return `${NOTE_NAMES[((nearest % 12) + 12) % 12] ?? ""}${Math.floor(nearest / 12) - 1}`
}

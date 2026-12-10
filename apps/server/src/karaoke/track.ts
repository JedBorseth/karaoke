// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { makePitchTracker } from "@karaoke/dsp"
import { Option, Schema } from "effect"

/*
 * The separated vocals' pitch, worked out by the runner once the vocals are
 * out and kept beside the track as `pitch.json`, for the melody chart. It
 * comes from SwiftF0 (`swiftF0.ts`) when its model is there; YIN, here, is
 * the fallback, a hundred times a second.
 *
 * For YIN, a voice's pitch lies far below 5 kHz, so the vocals are mixed to mono and
 * brought down to a quarter of their rate first (low-passed, then every
 * fourth sample), which makes YIN sixteen times cheaper: a few seconds a
 * song.
 */

const DECIMATION = 4
/** Samples between estimates at the reduced rate: about 10 ms. */
const HOP = 110
/** Taps of the low-pass before decimating: a windowed sinc. */
const TAPS = 63

export interface PitchTrack {
  readonly frameRate: number
  /** The pitch each frame in MIDI notes, NaN where the voice has none. */
  readonly midi: Float32Array
  /** How loud the vocals are each frame (RMS, linear). */
  readonly rms: Float32Array
  /** How sure the tracker is of a voice each frame, 0 to 1 (SwiftF0 only; absent in older tracks). */
  readonly confidence?: Float32Array
  /** The pitch heard in the frames too unsure for `midi`, NaN elsewhere (SwiftF0 only; absent in older tracks). */
  readonly faint?: Float32Array
  /** How strongly something new starts in the vocals each frame (`onsetStrength.ts`; absent in older tracks). */
  readonly onset?: Float32Array
  /** What heard the pitch: SwiftF0 (`swiftF0.ts`), or YIN when absent (tracks from before it). */
  readonly tracker?: "swiftf0"
}

/** The tracker new pitch tracks come from: a track by another is tracked again before it is charted. */
export const PITCH_TRACKER = "swiftf0"

/**
 * Whether `track` was heard by `PITCH_TRACKER` as it hears now: with its
 * confidence and the onset strength, which the notes are cut with.
 */
export const isCurrentTracker = (track: PitchTrack): boolean =>
  track.tracker === PITCH_TRACKER && track.confidence !== undefined && track.onset !== undefined

/** A low-pass for decimating by `DECIMATION`: cut at 80% of the new Nyquist. */
const lowPass = (() => {
  const cutoff = 0.8 / (2 * DECIMATION)
  const taps = new Float64Array(TAPS)
  const middle = (TAPS - 1) / 2
  let sum = 0
  for (let i = 0; i < TAPS; i++) {
    const x = i - middle
    const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x)
    const blackman =
      0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (TAPS - 1)) + 0.08 * Math.cos((4 * Math.PI * i) / (TAPS - 1))
    taps[i] = sinc * blackman
    sum += taps[i] ?? 0
  }
  return taps.map((tap) => tap / sum)
})()

/** Stereo to mono at a quarter of the rate. */
export const decimate = (left: Float32Array, right: Float32Array): Float32Array => {
  const length = Math.floor(left.length / DECIMATION)
  const out = new Float32Array(length)
  const middle = (TAPS - 1) / 2
  for (let i = 0; i < length; i++) {
    const center = i * DECIMATION
    let sum = 0
    for (let k = 0; k < TAPS; k++) {
      const at = center + k - middle
      if (at < 0 || at >= left.length) continue
      sum += (lowPass[k] ?? 0) * 0.5 * ((left[at] ?? 0) + (right[at] ?? 0))
    }
    out[i] = sum
  }
  return out
}

/** The vocals' pitch track, from the stereo vocals at `sampleRate`. */
export const pitchTrack = (left: Float32Array, right: Float32Array, sampleRate: number): PitchTrack => {
  const mono = decimate(left, right)
  const rate = sampleRate / DECIMATION
  const tracker = makePitchTracker(rate)
  const frames = Math.floor(mono.length / HOP)
  const midi = new Float32Array(frames).fill(Number.NaN)
  const rms = new Float32Array(frames)
  const estimate = { midi: Number.NaN, clarity: 0 }
  for (let t = 0; t < frames; t++) {
    // Each frame's estimate centered on its time.
    const start = t * HOP - Math.floor(tracker.span / 2)
    let energy = 0
    for (let j = 0; j < HOP; j++) {
      const sample = mono[t * HOP + j] ?? 0
      energy += sample * sample
    }
    rms[t] = Math.sqrt(energy / HOP)
    midi[t] = tracker.estimate(mono, start, estimate).midi
  }
  return { frameRate: rate / HOP, midi, rms }
}

// ON DISK

const StoredTrack = Schema.Struct({
  frameRate: Schema.Number,
  tracker: Schema.optional(Schema.Literal("swiftf0")),
  /** Hundredths of a semitone; null where unvoiced. */
  cents: Schema.Array(Schema.NullOr(Schema.Number)),
  /** RMS in millionths. */
  rms: Schema.Array(Schema.Number),
  /** Hundredths, 0 to 100. */
  confidence: Schema.optional(Schema.Array(Schema.Number)),
  /** Hundredths of a semitone in the frames `cents` has none for; null elsewhere. */
  faint: Schema.optional(Schema.Array(Schema.NullOr(Schema.Number))),
  /** Hundredths. */
  onset: Schema.optional(Schema.Array(Schema.Number))
})
const StoredJson = Schema.fromJsonString(Schema.toCodecJson(StoredTrack))
const decodeStored = Schema.decodeUnknownOption(StoredJson)
const encodeStored = Schema.encodeSync(StoredJson)

/** `pitch.json`'s text: whole numbers, so it stays small (about 300 kB a song from SwiftF0). */
export const pitchTrackText = (track: PitchTrack): string =>
  encodeStored({
    frameRate: track.frameRate,
    ...(track.tracker === undefined ? {} : { tracker: track.tracker }),
    cents: Array.from(track.midi, (midi) => (Number.isNaN(midi) ? null : Math.round(midi * 100))),
    rms: Array.from(track.rms, (value) => Math.round(value * 1e6)),
    ...(track.confidence === undefined
      ? {}
      : { confidence: Array.from(track.confidence, (value) => Math.round(value * 100)) }),
    ...(track.faint === undefined
      ? {}
      : { faint: Array.from(track.faint, (midi) => (Number.isNaN(midi) ? null : Math.round(midi * 100))) }),
    ...(track.onset === undefined ? {} : { onset: Array.from(track.onset, (value) => Math.round(value * 100)) })
  })

/** A pitch track back from `pitch.json`'s text. */
export const pitchTrackOf = (text: string): Option.Option<PitchTrack> =>
  Option.map(decodeStored(text), ({ frameRate, tracker, cents, rms, confidence, faint, onset }) => ({
    frameRate,
    ...(tracker === undefined ? {} : { tracker }),
    midi: Float32Array.from(cents, (value) => (value === null ? Number.NaN : value / 100)),
    rms: Float32Array.from(rms, (value) => value / 1e6),
    ...(confidence === undefined ? {} : { confidence: Float32Array.from(confidence, (value) => value / 100) }),
    ...(faint === undefined
      ? {}
      : { faint: Float32Array.from(faint, (value) => (value === null ? Number.NaN : value / 100)) }),
    ...(onset === undefined ? {} : { onset: Float32Array.from(onset, (value) => value / 100) })
  }))

import { makeListener, type Reading } from "@karaoke/dsp"

/*
 * Follows a singer's pitch from a stream of mic samples: the part of live
 * scoring that runs in the pitch AudioWorklet (`worklets/pitch-processor.ts`),
 * kept free of Web Audio so it is tested in Node.
 *
 * Every block of samples goes into a sliding window as long as one reading
 * needs (`@karaoke/dsp`'s `makeListener`, about 43 ms), and about thirty
 * times a second the window is read: the singer's pitch, if they are
 * singing, and how loud they are. A pitch is smoothed by the median of the
 * last three, which drops the odd reading an octave or a fifth off without
 * slowing a real change of note by more than one reading.
 *
 * Nothing here allocates once made: `push` runs inside `process()`, where a
 * garbage collection is an audible glitch.
 */

/** Pitch readings a second, as `@karaoke/dsp`'s scorer expects them. */
export const READINGS_PER_SECOND = 1000 / 30

/**
 * A pitch frame is a `Float64Array` of `FRAME_LENGTH`: when the reading was
 * heard (the middle of its window, in AudioContext seconds), the pitch as a
 * fractional MIDI note (NaN when the singer isn't singing), and the level, 0
 * to 1.
 */
export const FRAME_TIME = 0
export const FRAME_MIDI = 1
export const FRAME_LEVEL = 2
export const FRAME_LENGTH = 3

/** The last two pitches, for the median of three. NaN where there was none. */
export interface PitchSmoothing {
  previous: number
  beforePrevious: number
}

export const makePitchSmoothing = (): PitchSmoothing => ({ previous: Number.NaN, beforePrevious: Number.NaN })

/**
 * The pitch to report for a new reading (`midi`, or null when unvoiced): the
 * median of it and the two before it while all three are voiced, else the
 * reading itself (NaN when unvoiced). Updates `state`.
 */
export const smoothPitch = (state: PitchSmoothing, midi: number | null): number => {
  const current = midi === null ? Number.NaN : midi
  const a = state.beforePrevious
  const b = state.previous
  state.beforePrevious = b
  state.previous = current
  if (Number.isNaN(current) || Number.isNaN(a) || Number.isNaN(b)) return current
  return Math.max(Math.min(a, b), Math.min(Math.max(a, b), current))
}

export interface PitchFollower {
  /** Samples between readings. */
  readonly hopSamples: number
  /** Samples each reading looks at, ending with the latest. */
  readonly windowSamples: number
  /**
   * Adds a block of samples whose last sample is heard at `endTime`
   * (AudioContext seconds). When a reading is due, writes it into `frame`
   * (see `FRAME_TIME`) and returns true.
   */
  readonly push: (block: Float32Array, endTime: number, frame: Float64Array) => boolean
}

export const makePitchFollower = (sampleRate: number): PitchFollower => {
  const listener = makeListener(sampleRate)
  const windowSamples = listener.samplesNeeded
  const hopSamples = Math.max(1, Math.round(sampleRate / READINGS_PER_SECOND))
  const window = new Float32Array(windowSamples)
  const reading: Reading = { midi: null, level: 0 }
  const smoothing = makePitchSmoothing()
  // The window's middle, behind its last sample.
  const middleSeconds = windowSamples / 2 / sampleRate
  let filled = 0
  let sinceReading = 0

  const push = (block: Float32Array, endTime: number, frame: Float64Array): boolean => {
    const length = block.length
    if (length >= windowSamples) {
      const from = length - windowSamples
      for (let i = 0; i < windowSamples; i++) window[i] = block[from + i] ?? 0
    } else {
      window.copyWithin(0, length)
      window.set(block, windowSamples - length)
    }
    filled = Math.min(windowSamples, filled + length)
    sinceReading += length
    if (filled < windowSamples || sinceReading < hopSamples) return false
    // Keep the cadence; a stall (a suspended context) doesn't make up readings.
    sinceReading = sinceReading - hopSamples >= hopSamples ? 0 : sinceReading - hopSamples
    listener.listen(window, reading)
    frame[FRAME_TIME] = endTime - middleSeconds
    frame[FRAME_MIDI] = smoothPitch(smoothing, reading.midi)
    frame[FRAME_LEVEL] = reading.level
    return true
  }

  return { hopSamples, windowSamples, push }
}

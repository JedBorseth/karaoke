import { onsetStrength } from "./onsetStrength.ts"
import type { PitchTrack } from "./track.ts"

/*
 * The vocals' pitch by SwiftF0 (lars76/swift-f0, MIT): a small network that
 * reads 16 kHz mono audio and answers a pitch and a voicing confidence every
 * 256 samples (16 ms). It is far steadier than YIN on separated vocals:
 * against CREPE on the same vocals it agrees within half a semitone on 98%
 * of the sung frames (YIN 83%), with almost no octave errors (YIN 9%), and
 * it hears pitch through 93% of the singing (YIN 82%), so a word's note is
 * rarely lost. A four-minute song takes about two seconds on the CPU.
 *
 * The model does its own spectrogram, so it takes samples as they are. It
 * reads 2815 samples either side of a frame, so a long song is run in
 * windows of `WINDOW_FRAMES`, each with `LEFT_FRAMES` before it and
 * `LOOKAHEAD_FRAMES` after it for context, which gives the same answer as a
 * single run. This follows the package's own Python (`swift_f0/core.py`).
 *
 * A frame is voiced at the confidence the model is calibrated for, but the
 * track keeps what it heard below that too: each frame's confidence, and
 * the pitch of the unsure frames (`faint`). A singer's soft, breathy or
 * short syllables often sit just under the threshold with a steady pitch,
 * and the notes are cut with them in view (`segment.ts`). It also keeps
 * each frame's onset strength (`onsetStrength.ts`), for the syllables sung
 * on one pitch.
 */

export const SWIFT_F0_SAMPLE_RATE = 16_000
export const SWIFT_F0_HOP = 256
const WINDOW_FRAMES = 1875
const LEFT_FRAMES = 11
const LOOKAHEAD_FRAMES = 10
/** A frame is voiced at this confidence, as the model is calibrated. */
const VOICED = 0.5
/** Digital silence makes the model answer at random: frames quieter than this peak are unvoiced. */
const SILENCE_PEAK = 1e-3
/** The voice's range, as YIN's (`@karaoke/dsp`): a low bass to a high soprano's top. */
export const SWIFT_F0_MIN_HZ = 65
export const SWIFT_F0_MAX_HZ = 1100

/** Runs the model on 16 kHz mono audio: a pitch (Hz) and a confidence for each frame. */
export type RunSwiftF0 = (
  audio: Float32Array
) => Promise<{ readonly pitch: ArrayLike<number>; readonly confidence: ArrayLike<number> }>

const hzToMidi = (hz: number) => 69 + 12 * Math.log2(hz / 440)

/** The pitch track of `audio` (16 kHz mono), window by window. */
export const swiftF0Track = async (audio: Float32Array, run: RunSwiftF0): Promise<PitchTrack> => {
  const frames = Math.max(1, Math.floor(audio.length / SWIFT_F0_HOP))
  const midi = new Float32Array(frames).fill(Number.NaN)
  const faint = new Float32Array(frames).fill(Number.NaN)
  const heard = new Float32Array(frames)
  const rms = new Float32Array(frames)
  for (let start = 0; start < frames; start += WINDOW_FRAMES) {
    const end = Math.min(start + WINDOW_FRAMES, frames)
    const left = Math.max(0, start - LEFT_FRAMES)
    const to = end < frames ? Math.min(audio.length, (end + LOOKAHEAD_FRAMES) * SWIFT_F0_HOP) : audio.length
    const { pitch, confidence } = await run(audio.subarray(left * SWIFT_F0_HOP, to))
    for (let t = start; t < end; t++) {
      const hz = pitch[t - left] ?? 0
      const sure = confidence[t - left] ?? 0
      heard[t] = Math.max(0, Math.min(1, sure))
      if (!(hz > 0)) continue
      if (sure >= VOICED) midi[t] = hzToMidi(hz)
      else faint[t] = hzToMidi(hz)
    }
  }
  // Each frame's level: the RMS of its hop and the one before (32 ms), as the package measures it.
  let before = 0
  for (let t = 0; t < frames; t++) {
    let power = 0
    let peak = 0
    for (let i = t * SWIFT_F0_HOP; i < Math.min(audio.length, (t + 1) * SWIFT_F0_HOP); i++) {
      const sample = audio[i] ?? 0
      power += sample * sample
      peak = Math.max(peak, Math.abs(sample))
    }
    rms[t] = Math.sqrt((before + power) / (2 * SWIFT_F0_HOP))
    before = power
    if (peak < SILENCE_PEAK) {
      midi[t] = Number.NaN
      faint[t] = Number.NaN
      heard[t] = 0
    }
  }
  return {
    frameRate: SWIFT_F0_SAMPLE_RATE / SWIFT_F0_HOP,
    midi,
    rms,
    confidence: heard,
    faint,
    onset: onsetStrength(audio, SWIFT_F0_SAMPLE_RATE, SWIFT_F0_HOP, frames),
    tracker: "swiftf0"
  }
}

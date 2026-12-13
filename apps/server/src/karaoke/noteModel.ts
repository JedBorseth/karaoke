import { fileURLToPath } from "node:url"
import type { ChartNote } from "@karaoke/api"
import { Option, Schema } from "effect"
import { BLANK, LABELS, type Letters, WORD_GAP } from "./letters.ts"
import type { PitchTrack } from "./track.ts"

/*
 * The song's notes as a person would chart them, by a small model trained
 * on hand-made UltraStar charts (`scripts/notes/`): a bidirectional GRU over
 * each pitch frame's features (the vocals' pitch and its changes, how loud
 * they are, and what the alignment model hears: silence, a word's gap, a
 * vowel, a consonant). For every frame it answers how likely a note starts
 * there, how likely one is sounding, and how far the note's pitch sits above
 * the frame's own (a charter writes the pitch a scoop arrives at, not the
 * scoop). It learns what rules over the pitch track can't see: one note a
 * syllable, vibrato and slides left alone, breaths and backing vocals left
 * out.
 *
 * This module is the part without the model: the features that go in
 * (`noteFeatures`), what comes out as it is kept beside the track
 * (`notes.json`), and the notes read off it (`notesFrom`). The model runs
 * in a process of its own (`noteRunner.ts`, `noteOnnx.ts`), so the server
 * never loads onnxruntime-node. `scripts/notes/notes_data.py` computes the
 * same features and reads off the same notes for training: change both
 * together (`test/noteModel.test.ts` holds this side up against a song made
 * up there).
 */

/** The model in the repository (`apps/server/models/`), and the name `notes.json` records. */
export const NOTE_MODEL = {
  name: "notes-1",
  fileName: "notes-1.onnx"
} as const

/** The model's file in the repository: half a megabyte, so it is kept there, not fetched. */
export const NOTE_MODEL_PATH = fileURLToPath(new URL(`../../models/${NOTE_MODEL.fileName}`, import.meta.url))

export const NOTES_FILE = "notes.json"

/** Features a frame: seven of pitch, three of level, five of letters. */
export const NOTE_FEATURES = 15

/** A note starts where the model is at least this sure of it, and surer than `PEAK_REACH` frames either side. */
const ONSET_THRESHOLD = 0.35
const PEAK_REACH = 3
/** A note sounds while the model is at least this sure of it. */
const ACTIVE_THRESHOLD = 0.5
/** A note ends once it hasn't sounded for more than this many frames. */
const QUIET_FRAMES = 2
/** Notes shorter than this are dropped. */
const MIN_NOTE_SECONDS = 0.06
/** How far the voice's start and stop are counted, in seconds. */
const RUN_SECONDS = 0.5
/** Frames quieter than this share of the vocals' loud frames are silence (as `voicedFrames` in chart.ts). */
const GATE_SHARE = 0.08
/** The furthest a note's pitch is kept from its frame's, in semitones. */
const ABOVE_RANGE = 4

const VOWELS = ["A", "E", "I", "O", "U", "Y"].map((letter) => LABELS.indexOf(letter as (typeof LABELS)[number]))

/** What the model heard, a frame of the pitch track each. */
export interface HeardNotes {
  readonly frameRate: number
  /** How likely a note starts in each frame, 0 to 1. */
  readonly onset: Float32Array
  /** How likely a note is sounding in each frame, 0 to 1. */
  readonly active: Float32Array
  /** How far the note's pitch sits above the frame's own, in semitones. */
  readonly above: Float32Array
}

const clip = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))

const medianOf = (values: ReadonlyArray<number> | Float32Array): number => {
  const sorted = Float64Array.from(values).sort()
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}

/**
 * Each frame's features, `frames × NOTE_FEATURES`, all relative to the song
 * (no absolute pitch or level): voiced, the pitch from the song's median
 * (octaves), its change over 1, 2 and 4 frames, how long the voice has been
 * going and how long it goes on; the level against the song's loud frames,
 * its change, and whether it passes the gate; and the letters heard at the
 * frame's time (blank, word gap, vowels, consonants, and the blank's
 * change). Without letters every frame hears a blank.
 */
export const noteFeatures = (track: PitchTrack, letters: Letters | null): Float32Array => {
  const frames = track.midi.length
  const rate = track.frameRate
  const out = new Float32Array(frames * NOTE_FEATURES)
  const midi = track.midi
  const voiced = Uint8Array.from(midi, (value) => (Number.isNaN(value) ? 0 : 1))
  const sung: Array<number> = []
  for (let t = 0; t < frames; t++) if (voiced[t] === 1) sung.push(midi[t] ?? 0)
  const centre = sung.length > 0 ? medianOf(sung) : 60

  const loud = Float32Array.from(track.rms).sort()
  const reference = Math.max(loud[Math.floor(loud.length * 0.95)] ?? 0, 1e-6)
  const gate = Math.max(GATE_SHARE * reference, 1e-4)
  const levelOf = (t: number) => clip(Math.log10(Math.max(track.rms[t] ?? 0, 1e-7) / reference), -3, 0.5) / 3 + 0.5

  const cap = Math.round(RUN_SECONDS * rate)
  const delta = (t: number, lag: number) =>
    t >= lag && voiced[t] === 1 && voiced[t - lag] === 1 ? clip((midi[t] ?? 0) - (midi[t - lag] ?? 0), -4, 4) / 4 : 0

  // The letters, a frame every 20 ms, read off at each pitch frame's time (straight between frames).
  const width = LABELS.length
  const heardAt = (t: number): readonly [number, number, number, number] => {
    if (letters === null || letters.frames < 2) return [1, 0, 0, 0]
    const at = t * (letters.frameRate / rate)
    if (at > letters.frames - 1) return [1, 0, 0, 0]
    const low = Math.min(Math.floor(at), letters.frames - 1)
    const high = Math.min(low + 1, letters.frames - 1)
    const part = at - Math.floor(at)
    const read = (frame: number): readonly [number, number, number] => {
      const blank = Math.exp(letters.logProbs[frame * width + BLANK] ?? Number.NEGATIVE_INFINITY)
      const gap = Math.exp(letters.logProbs[frame * width + WORD_GAP] ?? Number.NEGATIVE_INFINITY)
      let vowel = 0
      for (const index of VOWELS) vowel += Math.exp(letters.logProbs[frame * width + index] ?? Number.NEGATIVE_INFINITY)
      return [blank, gap, vowel]
    }
    const [blankLow, gapLow, vowelLow] = read(low)
    const [blankHigh, gapHigh, vowelHigh] = read(high)
    const blank = blankLow * (1 - part) + blankHigh * part
    const gap = gapLow * (1 - part) + gapHigh * part
    const vowel = vowelLow * (1 - part) + vowelHigh * part
    return [blank, gap, vowel, 1 - blank - gap - vowel]
  }

  let run = 0
  let levelBefore = 0
  let blankBefore = 0
  for (let t = 0; t < frames; t++) {
    const at = t * NOTE_FEATURES
    run = voiced[t] === 1 ? run + 1 : 0
    const level = levelOf(t)
    const [blank, gap, vowel, consonant] = heardAt(t)
    out[at] = voiced[t] ?? 0
    out[at + 1] = voiced[t] === 1 ? ((midi[t] ?? 0) - centre) / 12 : 0
    out[at + 2] = delta(t, 1)
    out[at + 3] = delta(t, 2)
    out[at + 4] = delta(t, 4)
    out[at + 5] = Math.min(run, cap) / cap
    out[at + 7] = level
    out[at + 8] = t === 0 ? 0 : clip(level - levelBefore, -0.3, 0.3) / 0.3
    out[at + 9] = voiced[t] === 1 && (track.rms[t] ?? 0) >= gate ? 1 : 0
    out[at + 10] = blank
    out[at + 11] = gap
    out[at + 12] = vowel
    out[at + 13] = consonant
    out[at + 14] = t === 0 ? 0 : blank - blankBefore
    levelBefore = level
    blankBefore = blank
  }
  run = 0
  for (let t = frames - 1; t >= 0; t--) {
    run = voiced[t] === 1 ? run + 1 : 0
    out[t * NOTE_FEATURES + 6] = Math.min(run, cap) / cap
  }
  return out
}

/**
 * The notes the model heard. A note starts at each peak of `onset` (placed
 * between frames by the parabola through the peak), sounds while `active`
 * says so, up to the next note's start, and is dropped when it is too short
 * or the voice has no pitch in it. Its pitch is the middle of what its
 * voiced frames say: each frame's own pitch, plus how far above it the model
 * puts the note.
 */
export const notesFrom = (heard: HeardNotes, track: PitchTrack): Array<ChartNote> => {
  const frames = Math.min(heard.onset.length, track.midi.length)
  const rate = track.frameRate
  const onset = heard.onset
  const peaks: Array<number> = []
  for (let t = 0; t < frames; t++) {
    const here = onset[t] ?? 0
    if (here < ONSET_THRESHOLD) continue
    let highest = 0
    for (let k = Math.max(0, t - PEAK_REACH); k < Math.min(frames, t + PEAK_REACH + 1); k++) {
      highest = Math.max(highest, onset[k] ?? 0)
    }
    if (here < highest) continue
    const last = peaks.at(-1)
    if (last === undefined || t - last > PEAK_REACH) peaks.push(t)
    else if (here > (onset[last] ?? 0)) peaks[peaks.length - 1] = t
  }
  const notes: Array<ChartNote> = []
  peaks.forEach((start, i) => {
    const limit = peaks[i + 1] ?? frames
    let fine = start
    if (start > 0 && start < frames - 1) {
      const before = onset[start - 1] ?? 0
      const at = onset[start] ?? 0
      const after = onset[start + 1] ?? 0
      const bend = before - 2 * at + after
      if (bend < -1e-6) fine = start + clip((0.5 * (before - after)) / bend, -0.5, 0.5)
    }
    let end = start + 1
    let quiet = 0
    for (let t = start + 1; t < limit; t++) {
      if ((heard.active[t] ?? 0) >= ACTIVE_THRESHOLD) {
        end = t + 1
        quiet = 0
      } else {
        quiet++
        if (quiet > QUIET_FRAMES && t - start > 2) break
      }
    }
    if ((end - fine) / rate < MIN_NOTE_SECONDS) return
    const said: Array<number> = []
    for (let t = start; t < end; t++) {
      const midi = track.midi[t] ?? Number.NaN
      if (!Number.isNaN(midi)) said.push(midi + (heard.above[t] ?? 0))
    }
    if (said.length === 0) return
    notes.push({ startSeconds: fine / rate, endSeconds: end / rate, midi: medianOf(said) })
  })
  return notes
}

/** `above` as a byte: 127 is none, and each step `ABOVE_RANGE / 127` of a semitone. */
const aboveByte = (above: number) => Math.round((clip(above, -ABOVE_RANGE, ABOVE_RANGE) / ABOVE_RANGE) * 127) + 127
const aboveOf = (byte: number) => ((byte - 127) / 127) * ABOVE_RANGE

/** The model's answers (`frames × 3`: onset, active, above) as they are kept and read: a byte each. */
export const heardNotesOf = (answers: Float32Array, frameRate: number): HeardNotes => {
  const frames = Math.floor(answers.length / 3)
  const byte = (value: number) => Math.round(clip(value, 0, 1) * 255) / 255
  return {
    frameRate,
    onset: Float32Array.from({ length: frames }, (_, t) => byte(answers[3 * t] ?? 0)),
    active: Float32Array.from({ length: frames }, (_, t) => byte(answers[3 * t + 1] ?? 0)),
    above: Float32Array.from({ length: frames }, (_, t) => aboveOf(aboveByte(answers[3 * t + 2] ?? 0)))
  }
}

// ON DISK

/**
 * What `track` and `letters` were when the model heard them: `notes.json`
 * is only good for the pitch track and letters it was made from.
 */
export const noteSourceOf = (track: PitchTrack, letters: Letters | null): string => {
  let sum = 0
  for (let t = 0; t < track.midi.length; t++) {
    const midi = track.midi[t] ?? Number.NaN
    sum = (sum * 31 + (Number.isNaN(midi) ? 7 : Math.round(midi * 100))) % 1_000_000_007
  }
  return `${track.midi.length}:${sum}:${letters?.frames ?? 0}`
}

const StoredNotes = Schema.Struct({
  /** The note model that heard them (`NOTE_MODEL.name`). */
  model: Schema.String,
  /** The pitch track and letters it heard (`noteSourceOf`). */
  source: Schema.String,
  frameRate: Schema.Finite,
  frames: Schema.Int,
  /** Onset, active and above for each frame, a byte each, base64. */
  data: Schema.String
})
const StoredJson = Schema.fromJsonString(Schema.toCodecJson(StoredNotes))
const decodeStored = Schema.decodeUnknownOption(StoredJson)
const encodeStored = Schema.encodeSync(StoredJson)

/** `notes.json`'s text: three bytes a frame, about 60 kB for a four-minute song. */
export const heardNotesText = (heard: HeardNotes, source: string): string => {
  const frames = heard.onset.length
  const bytes = new Uint8Array(frames * 3)
  for (let t = 0; t < frames; t++) {
    bytes[3 * t] = Math.round(clip(heard.onset[t] ?? 0, 0, 1) * 255)
    bytes[3 * t + 1] = Math.round(clip(heard.active[t] ?? 0, 0, 1) * 255)
    bytes[3 * t + 2] = aboveByte(heard.above[t] ?? 0)
  }
  return encodeStored({
    model: NOTE_MODEL.name,
    source,
    frameRate: heard.frameRate,
    frames,
    data: Buffer.from(bytes).toString("base64")
  })
}

/** What the model heard, back from `notes.json`'s text, when this model heard it from `source`. */
export const heardNotesFrom = (text: string, source: string): Option.Option<HeardNotes> =>
  Option.flatMap(decodeStored(text), (stored) => {
    if (stored.model !== NOTE_MODEL.name || stored.source !== source || stored.frameRate <= 0) return Option.none()
    const bytes = Buffer.from(stored.data, "base64")
    if (bytes.length !== stored.frames * 3) return Option.none()
    return Option.some({
      frameRate: stored.frameRate,
      onset: Float32Array.from({ length: stored.frames }, (_, t) => (bytes[3 * t] ?? 0) / 255),
      active: Float32Array.from({ length: stored.frames }, (_, t) => (bytes[3 * t + 1] ?? 0) / 255),
      above: Float32Array.from({ length: stored.frames }, (_, t) => aboveOf(bytes[3 * t + 2] ?? 127))
    })
  })

import type { Show, ShowHitKind, ShowMoment, ShowSection } from "@karaoke/api"
import { Result } from "effect"
import { Base64 } from "effect/encoding"

/*
 * A song's show (`GET /karaoke/:videoId/show`), unpacked to be read 60
 * times a second: each envelope as bytes, each kind of drum hit as sorted
 * times, and the harmony as a color. Every read here is a lookup or a
 * binary search; nothing allocates.
 */

export const ENVELOPES = ["mix", "drums", "kick", "snare", "hat", "bass", "other", "vocals", "brightness"] as const
export type EnvelopeName = (typeof ENVELOPES)[number]

export interface Hits {
  readonly times: Float64Array
  readonly strengths: Float32Array
}

export interface Cues {
  readonly duration: number
  /** Beats a minute; 0 when the song has no steady beat. */
  readonly tempo: number
  /** Seconds a beat, from the tempo (0.5 without one). */
  readonly beatSeconds: number
  readonly beats: Float64Array
  readonly downbeats: Float64Array
  readonly frameRate: number
  readonly envelopes: Readonly<Record<EnvelopeName, Uint8Array>>
  readonly hits: Readonly<Record<ShowHitKind, Hits>>
  readonly sections: ReadonlyArray<ShowSection>
  readonly moments: ReadonlyArray<ShowMoment>
  readonly chromaRate: number
  /**
   * The harmony's color, a frame per chroma frame: where its pitches sit
   * round the circle of fifths (0 to 1, so related keys get related
   * colors), smoothed over a few seconds.
   */
  readonly keyHue: Float32Array
  /** How clearly the harmony points one way round the circle, 0 to 1. */
  readonly keyStrength: Float32Array
}

const bytesOf = (base64: string): Uint8Array => {
  const decoded = Base64.decode(base64)
  return Result.isSuccess(decoded) ? decoded.success : new Uint8Array()
}

/** Seconds either side the harmony's color is averaged over. */
const KEY_WINDOW_SECONDS = 3

/** The harmony's hue and how sure it is, from 12 bytes a frame (C first). */
export const keyColors = (
  chroma: Uint8Array,
  rate: number
): { readonly hue: Float32Array; readonly strength: Float32Array } => {
  const frames = Math.floor(chroma.length / 12)
  const xs = new Float64Array(frames)
  const ys = new Float64Array(frames)
  const weights = new Float64Array(frames)
  for (let f = 0; f < frames; f++) {
    for (let pc = 0; pc < 12; pc++) {
      const value = (chroma[f * 12 + pc] ?? 0) / 255
      // Squared, so the strongest pitches lead; placed by fifths (C, G, D…).
      const angle = (((pc * 7) % 12) / 12) * 2 * Math.PI
      const w = value * value
      xs[f] = (xs[f] ?? 0) + w * Math.cos(angle)
      ys[f] = (ys[f] ?? 0) + w * Math.sin(angle)
      weights[f] = (weights[f] ?? 0) + w
    }
  }
  const hue = new Float32Array(frames)
  const strength = new Float32Array(frames)
  const half = Math.max(1, Math.round(KEY_WINDOW_SECONDS * rate))
  let x = 0
  let y = 0
  let w = 0
  // A sliding window: add the frame coming in, drop the one going out.
  for (let f = -half; f < frames; f++) {
    const incoming = f + half
    if (incoming < frames) {
      x += xs[incoming] ?? 0
      y += ys[incoming] ?? 0
      w += weights[incoming] ?? 0
    }
    const outgoing = f - half - 1
    if (outgoing >= 0) {
      x -= xs[outgoing] ?? 0
      y -= ys[outgoing] ?? 0
      w -= weights[outgoing] ?? 0
    }
    if (f < 0) continue
    const turn = Math.atan2(y, x) / (2 * Math.PI)
    hue[f] = turn < 0 ? turn + 1 : turn
    strength[f] = w > 1e-6 ? Math.min(1, Math.hypot(x, y) / w) : 0
  }
  return { hue, strength }
}

export const cuesOf = (show: Show): Cues => {
  const envelopes = Object.fromEntries(ENVELOPES.map((name) => [name, bytesOf(show.envelopes[name])])) as Record<
    EnvelopeName,
    Uint8Array
  >
  const hitsOf = (kind: ShowHitKind): Hits => {
    const mine = show.hits.filter((hit) => hit.kind === kind).sort((a, b) => a.at - b.at)
    return {
      times: Float64Array.from(mine, (hit) => hit.at),
      strengths: Float32Array.from(mine, (hit) => hit.strength)
    }
  }
  const { hue, strength } = keyColors(bytesOf(show.chroma), show.chromaRate)
  return {
    duration: show.duration,
    tempo: show.tempo,
    beatSeconds: show.tempo > 0 ? 60 / show.tempo : 0.5,
    beats: Float64Array.from(show.beats),
    downbeats: Float64Array.from(show.downbeats),
    frameRate: show.frameRate,
    envelopes,
    hits: { Kick: hitsOf("Kick"), Snare: hitsOf("Snare"), Hat: hitsOf("Hat") },
    sections: show.sections,
    moments: [...show.moments].sort((a, b) => a.at - b.at),
    chromaRate: show.chromaRate,
    keyHue: hue,
    keyStrength: strength
  }
}

/** The index of the last of `sorted` at or before `t`; -1 when none is. */
export const lastAtOrBefore = (sorted: ArrayLike<number>, t: number): number => {
  let low = 0
  let high = sorted.length - 1
  let found = -1
  while (low <= high) {
    const middle = (low + high) >> 1
    if ((sorted[middle] ?? Number.POSITIVE_INFINITY) <= t) {
      found = middle
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return found
}

/** An envelope at `t` seconds, 0 to 1, between its frames. */
export const envelopeAt = (cues: Cues, name: EnvelopeName, t: number): number => {
  const values = cues.envelopes[name]
  if (values.length === 0) return 0
  const at = Math.max(0, t * cues.frameRate)
  const i = Math.min(values.length - 1, Math.floor(at))
  const next = Math.min(values.length - 1, i + 1)
  const k = at - i
  return ((values[i] ?? 0) * (1 - k) + (values[next] ?? 0) * k) / 255
}

/** How hard the last hit of a kind still rings at `t`: its strength, fading by `decay` seconds. */
export const pulseAt = (hits: Hits, t: number, decay: number): number => {
  const i = lastAtOrBefore(hits.times, t)
  if (i < 0) return 0
  const age = t - (hits.times[i] ?? 0)
  return (hits.strengths[i] ?? 0) * Math.exp(-age / decay)
}

/** Where `t` falls between marks: the last mark's index and how far on to the next (0 to 1). */
export interface Phase {
  readonly index: number
  readonly phase: number
}

/** Where `t` falls between `marks`, keeping `period` before the first and after the last. */
export const phaseAt = (marks: Float64Array, t: number, period: number): Phase => {
  const i = lastAtOrBefore(marks, t)
  if (marks.length === 0 || period <= 0) return { index: 0, phase: 0 }
  if (i < 0) {
    // Before the first: count back from it.
    const back = ((marks[0] ?? 0) - t) / period
    return { index: -Math.ceil(back), phase: Math.ceil(back) - back }
  }
  const from = marks[i] ?? 0
  const to = i + 1 < marks.length ? (marks[i + 1] ?? from + period) : from + period
  const span = Math.max(1e-3, to - from)
  const ahead = (t - from) / span
  if (ahead < 1) return { index: i, phase: ahead }
  // After the last mark: keep counting at its spacing.
  const extra = Math.floor(ahead)
  return { index: i + extra, phase: ahead - extra }
}

/** The section playing at `t`, by index; the last one after the end. */
export const sectionIndexAt = (cues: Cues, t: number): number => {
  let found = 0
  cues.sections.forEach((section, i) => {
    if (section.start <= t) found = i
  })
  return found
}

/** The harmony's hue and how sure it is at `t`. */
export const keyAt = (cues: Cues, t: number): { readonly hue: number; readonly strength: number } => {
  const i = Math.min(cues.keyHue.length - 1, Math.max(0, Math.floor(t * cues.chromaRate)))
  return { hue: cues.keyHue[i] ?? 0, strength: cues.keyStrength[i] ?? 0 }
}

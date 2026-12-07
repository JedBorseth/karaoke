import type { Chart } from "@karaoke/dsp"

/*
 * Where things go on the TV's 3D singing track (`trackScene.ts` draws it
 * with three.js). The song comes at the audience down a neon runway: a note
 * is a glowing block, as high as its pitch and as long as it is held, that
 * reaches the sing gate (the plane z = 0) the moment it is sung. Each mic's
 * pitch is a saber across the gate; a note sung well is sliced in two and
 * thrown aside.
 *
 * World units are about a metre. +x is right, +y up, and the audience looks
 * down -z: the song's future is far away (negative z), its past behind the
 * gate (positive z), towards the camera.
 *
 * Pure, so it is tested without WebGL.
 */

/** How fast the song comes down the track, in units a second. */
export const TRACK_SPEED = 6
/** Seconds of song in view ahead of the gate. */
export const TRACK_AHEAD_SECONDS = 5.2
/** Seconds a note's sung part stays in view behind the gate. */
export const TRACK_PAST_SECONDS = 0.3
/** The heights of the top lane and the bottom one, at the gate. */
export const PITCH_TOP = 3.1
export const PITCH_BOTTOM = 0.5
/** The runway's surface, under the lowest notes. */
export const FLOOR_Y = -0.2
/** Half the width of a note block, and of the runway. */
export const NOTE_HALF_WIDTH = 1.8
export const RUNWAY_HALF_WIDTH = 2.9
/** How far the camera sits back from the gate. */
export const CAMERA_DISTANCE = 10

/** Where song second `seconds` is down the track when the song is at `now`: 0 at the gate, negative ahead. */
export const zAt = (now: number, seconds: number): number => -(seconds - now) * TRACK_SPEED

/** The height of a place in the lanes: 0 the top lane, 1 the bottom one. */
export const yOfPlace = (place: number): number => PITCH_TOP - place * (PITCH_TOP - PITCH_BOTTOM)

/** A note block's height, from the lane count: a little taller than a lane, so neighbouring notes touch. */
export const noteHeightFor = (laneCount: number): number => {
  const lane = (PITCH_TOP - PITCH_BOTTOM) / Math.max(1, laneCount - 1)
  return Math.min(0.32, Math.max(0.12, lane * 1.45))
}

/**
 * A note's block at one moment, split at the gate: the part still to sing
 * (`aheadNear` to `aheadFar`, both ≤ 0) and the part already sung, which
 * runs on past the gate (`pastNear` to `pastFar`, both ≥ 0). A part that
 * isn't there is null.
 */
export interface NoteSpan {
  readonly ahead: { readonly near: number; readonly far: number } | null
  readonly past: { readonly near: number; readonly far: number } | null
}

const MIN_SPAN = 0.02

export const noteSpan = (now: number, startSeconds: number, endSeconds: number): NoteSpan => {
  const near = zAt(now, startSeconds)
  const far = zAt(now, endSeconds)
  const aheadNear = Math.min(near, 0)
  const ahead = far < 0 && aheadNear - far > MIN_SPAN ? { near: aheadNear, far } : null
  const pastFar = Math.max(far, 0)
  const pastNear = Math.min(near, TRACK_PAST_SECONDS * TRACK_SPEED)
  const past = near > 0 && pastNear - pastFar > MIN_SPAN ? { near: pastNear, far: pastFar } : null
  return { ahead, past }
}

/** A box on the screen, in CSS pixels from the viewport's top left. */
export interface ScreenBox {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}

/**
 * How the camera sees the track. It looks straight down -z from
 * (`x`, `y`, `CAMERA_DISTANCE`), and its lens is shifted (an off-centre
 * frustum, as on an architect's camera) so that the lanes at the gate fill
 * `aim` on the screen while the track runs off to a horizon above it.
 * `frustum` is the lens at a unit distance, as three.js's `makePerspective`
 * takes it.
 */
export interface CameraFit {
  readonly x: number
  readonly y: number
  readonly frustum: { readonly left: number; readonly right: number; readonly top: number; readonly bottom: number }
}

/**
 * Where the horizon sits, as a share of the lanes' height on screen down
 * from their top: inside the lanes, so the notes come straight at the
 * audience, the high ones seen a little from below and the rest from above.
 */
const HORIZON_DOWN = 0.2

export const fitCamera = (view: { readonly width: number; readonly height: number }, aim: ScreenBox): CameraFit => {
  const span = Math.max(1, aim.bottom - aim.top)
  // Pixels per unit at the gate's distance, and the focal length that gives it.
  const focal = (CAMERA_DISTANCE * span) / (PITCH_TOP - PITCH_BOTTOM)
  const horizon = aim.top + span * HORIZON_DOWN
  const centerX = (aim.left + aim.right) / 2
  return {
    x: 0,
    // The top lane sits `aim.top - horizon` pixels under the horizon at the gate.
    y: PITCH_TOP + ((aim.top - horizon) * CAMERA_DISTANCE) / focal,
    frustum: {
      left: -centerX / focal,
      right: (view.width - centerX) / focal,
      top: horizon / focal,
      bottom: -(view.height - horizon) / focal
    }
  }
}

/**
 * Where each mic's saber spans across the gate: the full width for one
 * mic; for two, mic 1 takes the left half and mic 2 the right (where their
 * scores are).
 */
export const saberSpan = (slot: number, mics: number): { readonly left: number; readonly right: number } => {
  if (mics <= 1) return { left: -NOTE_HALF_WIDTH, right: NOTE_HALF_WIDTH }
  return slot === 0 ? { left: -NOTE_HALF_WIDTH, right: 0 } : { left: 0, right: NOTE_HALF_WIDTH }
}

/** How much of a note must be hit for it to keep a combo going, and to be sliced. */
export const COMBO_HIT = 0.5
/** A note is judged this long after it ends, once its last readings are in (they arrive a mic round trip late). */
export const JUDGE_AFTER_SECONDS = 0.3

/** How a note went, once judged: sliced (hit well enough) or missed. */
export type Judgement = "Sliced" | "Missed"

/**
 * One mic's run of notes hit in a row. Each note is judged once it is over
 * (`JUDGE_AFTER_SECONDS` after its end): hit at least `COMBO_HIT`, the
 * combo grows; less, it breaks. `judge` answers the notes judged this time.
 */
export class Combo {
  private next = 0
  current = 0
  best = 0

  judge(
    chart: Chart,
    now: number,
    hitOf: (index: number) => number
  ): ReadonlyArray<{ readonly index: number; readonly judgement: Judgement }> {
    const judged: Array<{ index: number; judgement: Judgement }> = []
    while (this.next < chart.notes.length) {
      const note = chart.notes[this.next]
      if (note === undefined || note.endSeconds + JUDGE_AFTER_SECONDS > now) break
      const sliced = hitOf(this.next) >= COMBO_HIT
      this.current = sliced ? this.current + 1 : 0
      this.best = Math.max(this.best, this.current)
      judged.push({ index: this.next, judgement: sliced ? "Sliced" : "Missed" })
      this.next++
    }
    return judged
  }

  /** Starts judging from `now` on, after a seek: notes already over are skipped, not missed. */
  skipTo(chart: Chart, now: number): void {
    this.next = 0
    while (this.next < chart.notes.length) {
      const note = chart.notes[this.next]
      if (note === undefined || note.endSeconds + JUDGE_AFTER_SECONDS > now) break
      this.next++
    }
  }
}

/** A particle in the track's space: a spark, or a shard of a sliced note. */
export interface Particle {
  x: number
  y: number
  z: number
  vx: number
  vy: number
  vz: number
  /** Seconds it has left, and had to begin with. */
  life: number
  readonly lifespan: number
  readonly hue: number
}

/** Units a second squared that sparks fall. */
export const GRAVITY = 9
/** Sparks kept at most; the oldest go first. */
export const MAX_SPARKS = 700

/**
 * The sparks flying on the track. `random` is injected so the motion can be
 * tested; the scene passes `Math.random`.
 */
export class Sparks3D {
  private readonly flying: Array<Particle> = []
  private readonly random: () => number

  constructor(random: () => number = Math.random) {
    this.random = random
  }

  get all(): ReadonlyArray<Particle> {
    return this.flying
  }

  /** Throws `count` sparks from (`x`, `y`, `z`): out and up off the gate, towards the camera. */
  burst(x: number, y: number, z: number, count: number, hue: number, power = 1): void {
    for (let i = 0; i < count; i++) {
      const angle = this.random() * Math.PI * 2
      const spread = (1.5 + this.random() * 3.5) * power
      const lifespan = 0.35 + this.random() * 0.5
      this.flying.push({
        x,
        y,
        z,
        vx: Math.cos(angle) * spread,
        vy: Math.abs(Math.sin(angle)) * spread * 0.9 + 1.2 * power,
        vz: (0.5 + this.random() * 2.5) * power,
        life: lifespan,
        lifespan,
        hue
      })
    }
    if (this.flying.length > MAX_SPARKS) this.flying.splice(0, this.flying.length - MAX_SPARKS)
  }

  /** Moves every spark on by `dt` seconds, falling, and drops the spent ones. */
  step(dt: number): void {
    let kept = 0
    for (const spark of this.flying) {
      spark.life -= dt
      if (spark.life <= 0) continue
      spark.vy -= GRAVITY * dt
      spark.x += spark.vx * dt
      spark.y += spark.vy * dt
      spark.z += spark.vz * dt
      this.flying[kept++] = spark
    }
    this.flying.length = kept
  }

  clear(): void {
    this.flying.length = 0
  }
}

/** A half of a sliced note, tumbling away. */
export interface Shard {
  x: number
  y: number
  z: number
  vx: number
  vy: number
  vz: number
  /** Its spin about z, and how fast it spins. */
  roll: number
  readonly spin: number
  life: number
  readonly lifespan: number
  readonly width: number
  readonly height: number
  readonly depth: number
  readonly hue: number
  readonly golden: boolean
}

/** Shards kept at most; the oldest go first. */
export const MAX_SHARDS = 24
/** How long a shard tumbles before it has gone. */
export const SHARD_SECONDS = 0.55

/**
 * The halves of sliced notes: each slice throws a left half and a right
 * half apart, spinning away from the cut, falling and fading.
 */
export class Shards {
  private readonly flying: Array<Shard> = []
  private readonly random: () => number

  constructor(random: () => number = Math.random) {
    this.random = random
  }

  get all(): ReadonlyArray<Shard> {
    return this.flying
  }

  /** Slices a block `width` × `height` × `depth` centred at (`x`, `y`, `z`) into two halves flying apart. */
  slice(
    x: number,
    y: number,
    z: number,
    size: { width: number; height: number; depth: number },
    hue: number,
    golden: boolean
  ) {
    for (const side of [-1, 1]) {
      const half = size.width / 2
      this.flying.push({
        x: x + (side * half) / 2,
        y,
        z,
        vx: side * (1.2 + this.random() * 0.9),
        vy: 1.6 + this.random() * 1.2,
        vz: 0.6 + this.random() * 0.8,
        roll: 0,
        spin: side * -(3 + this.random() * 4),
        life: SHARD_SECONDS,
        lifespan: SHARD_SECONDS,
        width: half,
        height: size.height,
        depth: size.depth,
        hue,
        golden
      })
    }
    if (this.flying.length > MAX_SHARDS) this.flying.splice(0, this.flying.length - MAX_SHARDS)
  }

  step(dt: number): void {
    let kept = 0
    for (const shard of this.flying) {
      shard.life -= dt
      if (shard.life <= 0) continue
      shard.vy -= GRAVITY * dt
      shard.x += shard.vx * dt
      shard.y += shard.vy * dt
      shard.z += shard.vz * dt
      shard.roll += shard.spin * dt
      this.flying[kept++] = shard
    }
    this.flying.length = kept
  }

  clear(): void {
    this.flying.length = 0
  }
}

/** The octave lines' lanes (every C) between the bottom lane and the top one, in semitones from the tuning. */
export const octaveLanes = (bottom: number, top: number): ReadonlyArray<number> => {
  const lanes: Array<number> = []
  // `+ 0` turns -0 (the C at the tuning, from below) into 0.
  for (let lane = Math.ceil(bottom / 12) * 12 + 0; lane <= top; lane += 12) lanes.push(lane)
  return lanes
}

/** A value that eases towards its target, closing `rate` of the gap a second: smooth whatever the frame rate. */
export const approach = (current: number, target: number, dt: number, rate: number): number => {
  if (!Number.isFinite(current)) return target
  return current + (target - current) * (1 - Math.exp(-rate * dt))
}

/** Words riding the track closer together than this, in seconds, would be written over each other. */
export const WORD_GAP_SECONDS = 0.6

/**
 * Which of the words (by their start seconds, in sung order) to write on
 * the track at `now`: always the one being sung (the last to have started),
 * then each further one only once it's `WORD_GAP_SECONDS` clear of the last
 * one kept, either way, so none is written over another.
 */
export const spacedWords = (starts: ReadonlyArray<number>, now: number): ReadonlyArray<number> => {
  let anchor = 0
  for (let i = 0; i < starts.length; i++) if ((starts[i] ?? 0) <= now) anchor = i
  if (starts.length === 0) return []
  const kept = [anchor]
  let edge = starts[anchor] ?? 0
  for (let i = anchor - 1; i >= 0; i--) {
    const start = starts[i] ?? 0
    if (edge - start >= WORD_GAP_SECONDS) {
      kept.unshift(i)
      edge = start
    }
  }
  edge = starts[anchor] ?? 0
  for (let i = anchor + 1; i < starts.length; i++) {
    const start = starts[i] ?? 0
    if (start - edge >= WORD_GAP_SECONDS) {
      kept.push(i)
      edge = start
    }
  }
  return kept
}

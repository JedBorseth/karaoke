import type { Chart } from "@karaoke/dsp"

/*
 * Where things go on the TV's neon highway (`highwayScene.ts` draws it with
 * three.js). The song scrolls from right to left past a sing line: a note
 * is a glowing bar, as high as its pitch and as long as it is held, that
 * reaches the line the moment it is sung, so the shape of the tune coming
 * up is always in view. Each mic's voice draws a trail of light back from
 * the line over what was just sung.
 *
 * World units are about a metre. +x is the song's future (x = 0 the sing
 * line, the past to the left), +y is up, and +z comes out towards the
 * audience. The camera stands a little to the left of the sing line,
 * turned towards the future (so the highway runs off into the distance on
 * the right) but level, so the sing line and every note stand upright.
 *
 * Pure, so it is tested without WebGL.
 */

/** How fast the song scrolls along the highway, in units a second. */
export const HIGHWAY_SPEED = 2
/** Seconds of song drawn ahead of the sing line, coming up. */
export const AHEAD_SECONDS = 6
/** Seconds of song drawn behind it, just sung. */
export const PAST_SECONDS = 1.8
/** The heights of the top lane and the bottom one. */
export const PITCH_TOP = 3.1
export const PITCH_BOTTOM = 0.5
/** The highway's surface, under the lowest notes. */
export const FLOOR_Y = -0.15
/** How far a note bar reaches out of the lanes' plane, towards the audience and away. */
export const NOTE_HALF_DEPTH = 0.3
/** Half the highway's width, front to back. */
export const HIGHWAY_HALF_DEPTH = 1.1

/** The camera: how far it is turned towards the future, how far back it stands, and how far above the lanes' middle. */
export const CAMERA_YAW = (14 * Math.PI) / 180
export const CAMERA_DISTANCE = 12
export const CAMERA_RISE = 0.6
/** Where the sing line sits across the aim, from its left edge. */
export const SING_AT = 0.27

/** Where song second `seconds` is along the highway when the song is at `now`: 0 on the sing line, the future to the right. */
export const xAt = (now: number, seconds: number): number => (seconds - now) * HIGHWAY_SPEED

/** The height of a place in the lanes: 0 the top lane, 1 the bottom one. */
export const yOfPlace = (place: number): number => PITCH_TOP - place * (PITCH_TOP - PITCH_BOTTOM)

/** A note bar's height, from the lane count: a little thinner than a lane, so neighbouring notes stay apart. */
export const noteHeightFor = (laneCount: number): number => {
  const lane = (PITCH_TOP - PITCH_BOTTOM) / Math.max(1, laneCount - 1)
  return Math.min(0.26, Math.max(0.1, lane * 0.9))
}

/** A stretch along the highway, from `from` to `to` (left to right). */
export interface Stretch {
  readonly from: number
  readonly to: number
}

/**
 * A note's bar at one moment, split at the sing line: the part already
 * sung (left of it) and the part still to sing (right of it), each cut to
 * what's drawn. A part that isn't there is null.
 */
export interface NoteBar {
  readonly sung: Stretch | null
  readonly coming: Stretch | null
}

const MIN_STRETCH = 0.02

export const noteBar = (now: number, startSeconds: number, endSeconds: number): NoteBar => {
  const from = Math.max(xAt(now, startSeconds), -PAST_SECONDS * HIGHWAY_SPEED)
  const to = Math.min(xAt(now, endSeconds), AHEAD_SECONDS * HIGHWAY_SPEED)
  const sungTo = Math.min(to, 0)
  const comingFrom = Math.max(from, 0)
  return {
    sung: sungTo - from > MIN_STRETCH ? { from, to: sungTo } : null,
    coming: to - comingFrom > MIN_STRETCH ? { from: comingFrom, to } : null
  }
}

/** A box on the screen, in CSS pixels from the viewport's top left. */
export interface ScreenBox {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}

/**
 * How the camera sees the highway: where it stands, its turn about the
 * vertical (`yaw`, towards the future), and its lens. The lens is shifted
 * (an off-centre frustum, as on an architect's camera) rather than the
 * camera tilted, so upright lines stay upright. `frustum` is the lens at a
 * unit distance, as three.js's `makePerspective` takes it.
 */
export interface CameraFit {
  readonly position: { readonly x: number; readonly y: number; readonly z: number }
  readonly yaw: number
  readonly frustum: { readonly left: number; readonly right: number; readonly top: number; readonly bottom: number }
}

/** Where a point is through a camera at `position` turned `yaw`: across and up, at a unit distance. */
export const throughLens = (
  position: CameraFit["position"],
  yaw: number,
  point: { readonly x: number; readonly y: number; readonly z: number }
): { readonly u: number; readonly v: number } => {
  const dx = point.x - position.x
  const dy = point.y - position.y
  const dz = point.z - position.z
  // Looking down -z turned `yaw` towards +x.
  const depth = dx * Math.sin(yaw) - dz * Math.cos(yaw)
  const across = dx * Math.cos(yaw) + dz * Math.sin(yaw)
  return { u: across / depth, v: dy / depth }
}

/**
 * The camera that shows the lanes on the sing line filling `aim` from top
 * to bottom, with the sing line `SING_AT` across it, and the highway
 * running off to the right.
 */
export const fitCamera = (view: { readonly width: number; readonly height: number }, aim: ScreenBox): CameraFit => {
  const middle = (PITCH_TOP + PITCH_BOTTOM) / 2
  // It looks at a point a little way into the future, from up and to the left.
  const target = { x: AHEAD_SECONDS * HIGHWAY_SPEED * 0.18, y: middle, z: 0 }
  const position = {
    x: target.x - Math.sin(CAMERA_YAW) * CAMERA_DISTANCE,
    y: middle + CAMERA_RISE,
    z: target.z + Math.cos(CAMERA_YAW) * CAMERA_DISTANCE
  }
  const top = throughLens(position, CAMERA_YAW, { x: 0, y: PITCH_TOP, z: 0 })
  const bottom = throughLens(position, CAMERA_YAW, { x: 0, y: PITCH_BOTTOM, z: 0 })
  // Pixels per unit of lens, and where the lens's axis meets the screen.
  const focal = Math.max(1, aim.bottom - aim.top) / (top.v - bottom.v)
  const axisY = aim.top + focal * top.v
  const axisX = aim.left + (aim.right - aim.left) * SING_AT - focal * top.u
  return {
    position,
    yaw: CAMERA_YAW,
    frustum: {
      left: -axisX / focal,
      right: (view.width - axisX) / focal,
      top: axisY / focal,
      bottom: -(view.height - axisY) / focal
    }
  }
}

/** Where on the screen (CSS pixels) the camera `fit` shows `point`. */
export const onScreen = (
  view: { readonly width: number; readonly height: number },
  fit: CameraFit,
  point: { readonly x: number; readonly y: number; readonly z: number }
): { readonly x: number; readonly y: number } => {
  const { u, v } = throughLens(fit.position, fit.yaw, point)
  const { left, right, top, bottom } = fit.frustum
  return {
    x: ((u - left) / (right - left)) * view.width,
    y: ((top - v) / (top - bottom)) * view.height
  }
}

/**
 * How far in front of the lanes' plane each mic's voice is drawn, so two
 * singers on the same note show side by side in depth rather than one over
 * the other: one mic in the plane; two either side of it.
 */
export const voiceDepth = (slot: number, mics: number): number => (mics <= 1 ? 0 : slot === 0 ? -0.12 : 0.12)

/** How much of a note must be hit for it to keep a combo going, and to burst. */
export const COMBO_HIT = 0.5
/** A note is judged this long after it ends, once its last readings are in (they arrive a mic round trip late). */
export const JUDGE_AFTER_SECONDS = 0.3

/** How a note went, once judged: hit (well enough) or missed. */
export type Judgement = "Hit" | "Missed"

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
      const hit = hitOf(this.next) >= COMBO_HIT
      this.current = hit ? this.current + 1 : 0
      this.best = Math.max(this.best, this.current)
      judged.push({ index: this.next, judgement: hit ? "Hit" : "Missed" })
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

/** A spark in the highway's space. */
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
export const GRAVITY = 7
/** Sparks kept at most; the oldest go first. */
export const MAX_SPARKS = 700

/**
 * The sparks flying off the sing line. `random` is injected so the motion
 * can be tested; the scene passes `Math.random`.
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

  /**
   * Throws `count` sparks from (`x`, `y`, `z`): up and out, carried off to
   * the left with the song, some towards the audience.
   */
  burst(x: number, y: number, z: number, count: number, hue: number, power = 1): void {
    for (let i = 0; i < count; i++) {
      const angle = this.random() * Math.PI * 2
      const spread = (0.8 + this.random() * 2.2) * power
      const lifespan = 0.35 + this.random() * 0.45
      this.flying.push({
        x,
        y,
        z,
        vx: Math.cos(angle) * spread - HIGHWAY_SPEED * 0.6,
        vy: Math.abs(Math.sin(angle)) * spread * 0.9 + 0.8 * power,
        vz: (this.random() - 0.3) * 2 * power,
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

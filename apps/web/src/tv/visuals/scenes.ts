import { hash, unit } from "./noise.ts"
import type { Rgb } from "./palette.ts"

/*
 * Pure choices the engine makes: which scene a song without a show gets,
 * how big the picture is drawn, and how the colors ease from one song to
 * the next.
 */

/**
 * Every scene. `silk` and `aurora` are the music app's calm scenes; the
 * rest were made for the karaoke TV's shows (`show/choreography.ts` says
 * which plays when).
 */
export const SCENES = ["silk", "aurora", "liquid", "tunnel", "lasers", "grid", "warp", "kaleido"] as const
export type SceneName = (typeof SCENES)[number]

/** The scenes a song without a show gets, one a song. */
export const IDLE_SCENES: ReadonlyArray<SceneName> = ["silk", "aurora", "liquid"]

/** 0 to 1 from any string, the same every time: one song always looks alike. */
export const seedValue = (seed: string): number => {
  let state = 0x811c9dc5
  for (let i = 0; i < seed.length; i++) state = hash((state ^ seed.charCodeAt(i)) >>> 0)
  return unit(state)
}

/** The scene a song without a show gets, from its seed. */
export const sceneFor = (seed: string): SceneName =>
  IDLE_SCENES[Math.floor(seedValue(`scene:${seed}`) * IDLE_SCENES.length) % IDLE_SCENES.length] ?? "silk"

/**
 * The most pixels the picture is drawn at (1920 × 1080), whatever the
 * screen's size or pixel ratio, stretched to the screen beyond that: a 4K
 * TV costs what a 1080p one does. The engine draws smaller still when the
 * GPU can't keep up (`nextScale`).
 */
export const MAX_RENDER_PIXELS = 1920 * 1080

/** The size to draw a `width` × `height` (CSS pixels) box at: its shape kept, within `maxPixels`. */
export const renderSize = (
  width: number,
  height: number,
  maxPixels: number = MAX_RENDER_PIXELS
): { readonly width: number; readonly height: number } => {
  if (!(width > 0 && height > 0)) return { width: 1, height: 1 }
  const scale = Math.min(1, Math.sqrt(maxPixels / (width * height)))
  return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) }
}

/** How long a song's colors take to come in, in seconds (to about 95%). */
export const COLOR_EASE_SECONDS = 1.5

/** `from` eased toward `to` over `seconds`, as `COLOR_EASE_SECONDS` sets. */
export const easeColor = (from: Rgb, to: Rgb, seconds: number): Rgb => {
  const k = 1 - Math.exp((-3 * Math.max(0, seconds)) / COLOR_EASE_SECONDS)
  return [from[0] + (to[0] - from[0]) * k, from[1] + (to[1] - from[1]) * k, from[2] + (to[2] - from[2]) * k]
}

/** The smallest share of `MAX_RENDER_PIXELS`'s sides the engine will draw at. */
export const MIN_SCALE = 0.4

/**
 * How big to draw next, as a share of each side, from the last second's
 * average time between frames (ms): smaller when frames come slower than
 * about 50 a second, bigger again (slowly) once they come at the screen's
 * full 60.
 */
/** The middle of some numbers (0 for none). */
export const medianOf = (values: ReadonlyArray<number>): number => {
  if (values.length === 0) return 0
  const sorted = values.toSorted((a, b) => a - b)
  const middle = sorted.length >> 1
  return sorted.length % 2 === 1 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}

export const nextScale = (scale: number, frameMs: number): number => {
  if (frameMs > 20) return Math.max(MIN_SCALE, scale * 0.85)
  if (frameMs < 17.5) return Math.min(1, scale * 1.05)
  return scale
}

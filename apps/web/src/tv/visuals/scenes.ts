import { hash, unit } from "./noise.ts"
import type { Rgb } from "./palette.ts"

/*
 * Pure choices the engine makes: which scene a song gets, how big the
 * picture is drawn, and how the colors ease from one song to the next.
 */

/** The calm scenes from the music app's TV: no last frame to keep, a few reads a pixel. */
export const SCENES = ["silk", "aurora"] as const
export type SceneName = (typeof SCENES)[number]

/** 0 to 1 from any string, the same every time: one song always looks alike. */
export const seedValue = (seed: string): number => {
  let state = 0x811c9dc5
  for (let i = 0; i < seed.length; i++) state = hash((state ^ seed.charCodeAt(i)) >>> 0)
  return unit(state)
}

/** The scene a song gets, from its seed. */
export const sceneFor = (seed: string): SceneName =>
  SCENES[Math.floor(seedValue(`scene:${seed}`) * SCENES.length) % SCENES.length] ?? "silk"

/**
 * The scenes are soft all over, so they are drawn small and stretched to
 * the screen: at most this many pixels (640 × 360), whatever the screen's
 * size or pixel ratio. A 4K TV costs what a small window does.
 */
export const MAX_RENDER_PIXELS = 640 * 360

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

/*
 * Whether a video's picture moves. Plenty of uploads that sound exactly like
 * the song are a still: the album cover for its whole length (an "art
 * track"), or a few stills one after another. Those line up perfectly and
 * show nothing, so the TV is better off with its own visuals.
 *
 * The picture is looked at in a few places across the video, two frames
 * half a second apart at each, shrunk to a few hundred grey pixels; how
 * much they differ is the motion there (`frameMotion`). A music video
 * moves almost everywhere; a still moves nowhere, a slideshow only where
 * one still gives way to the next.
 */

/** Places looked at, spread across the video. */
export const MOTION_SAMPLES = 12
/** The shrunk frames' size: grey, this many pixels across and down. */
export const MOTION_WIDTH = 32
export const MOTION_HEIGHT = 18
/** Seconds between the two frames looked at in each place. */
export const MOTION_GAP_SECONDS = 0.5
/** A place moves when its frames differ by this much on average (of 255). */
export const MOVING = 2
/** The share of places that must move for the picture to count as moving. */
export const MOVING_SHARE = 0.4

/** When to look: `MOTION_SAMPLES` places from 5% to 90% of the video. */
export const motionTimes = (seconds: number): Array<number> =>
  Array.from({ length: MOTION_SAMPLES }, (_, i) => {
    const at = seconds * (0.05 + (0.85 * i) / Math.max(1, MOTION_SAMPLES - 1))
    return Math.round(Math.max(0, Math.min(seconds - 1, at)) * 100) / 100
  })

/** How much two grey frames (one byte a pixel) differ, on average, 0 to 255. */
export const frameMotion = (first: Uint8Array, second: Uint8Array): number => {
  const length = Math.min(first.length, second.length)
  if (length === 0) return 0
  let total = 0
  for (let i = 0; i < length; i++) total += Math.abs((first[i] ?? 0) - (second[i] ?? 0))
  return total / length
}

/** Whether a picture with these motions (one per place looked at) is a still or a slideshow of stills. */
export const isStillPicture = (motions: ReadonlyArray<number>): boolean => {
  if (motions.length === 0) return false
  const moving = motions.filter((motion) => motion >= MOVING).length
  return moving < Math.max(2, Math.ceil(motions.length * MOVING_SHARE))
}

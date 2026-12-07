import type { VideoSegment } from "@karaoke/api"

/*
 * Keeping a muted music video in step with the song the room hears. The
 * server says where the video lines up (`MusicVideo.segments`); these
 * work out, from the song's clock, which frame of the video belongs on
 * screen and what to tell the <video> element to get there. Pure, so the
 * TV's player (`visuals/musicVideo.ts`) only carries them out.
 */

/** How long the video takes to come in and go out at the edges of a lined-up stretch. */
export const EDGE_SECONDS = 0.6

export interface VideoAt {
  /** Where the video should be, in its own seconds: in the stretch, or where the next one starts. Null past the last. */
  readonly time: number | null
  /** How much of it may show: 0 outside the stretches, easing to 1 inside. */
  readonly level: number
}

const smoothstep = (from: number, to: number, x: number) => {
  const k = Math.min(1, Math.max(0, (x - from) / (to - from)))
  return k * k * (3 - 2 * k)
}

/** The video's place and level at `t` seconds into the song. */
export const videoAt = (segments: ReadonlyArray<VideoSegment>, t: number): VideoAt => {
  for (const segment of segments) {
    if (t < segment.start) return { time: segment.start + segment.offset, level: 0 }
    if (t < segment.end) {
      const edge = Math.min(EDGE_SECONDS, (segment.end - segment.start) / 3)
      const level =
        smoothstep(segment.start, segment.start + edge, t) * (1 - smoothstep(segment.end - edge, segment.end, t))
      return { time: t + segment.offset, level }
    }
  }
  return { time: null, level: 0 }
}

/** Off by more than this, the video jumps; less, it catches up by playing a touch faster or slower. */
export const SEEK_SECONDS = 0.35
/** The most the video's speed is nudged from 1 to catch up. */
export const MAX_NUDGE = 0.04
/** Close enough to call it in step. */
export const IN_STEP_SECONDS = 0.05

export interface SyncStep {
  /** Where to jump to; null to stay. */
  readonly seek: number | null
  readonly rate: number
}

/** What to tell the video, at `current` seconds, to be at `target`. */
export const syncStep = (current: number, target: number): SyncStep => {
  const behind = target - current
  if (Math.abs(behind) > SEEK_SECONDS) return { seek: target, rate: 1 }
  if (Math.abs(behind) < IN_STEP_SECONDS) return { seek: null, rate: 1 }
  // Make up the gap over about two seconds.
  return { seek: null, rate: 1 + Math.max(-MAX_NUDGE, Math.min(MAX_NUDGE, behind / 2)) }
}

/** Whether the video is close enough to where it should be to show. */
export const inStep = (current: number, target: number): boolean => Math.abs(target - current) <= SEEK_SECONDS

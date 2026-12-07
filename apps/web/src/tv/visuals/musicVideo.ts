import type { VideoSegment } from "@karaoke/api"
import { inStep, syncStep, videoAt } from "../show/videoSync.ts"

/*
 * The song's music video, muted, kept in step with the song the room
 * hears (`show/videoSync.ts` works out where it should be). The element is
 * never seen: the visuals draw its frames (`engine.ts`). Browser-only.
 */

/** The video for a song: where its picture is, and where it lines up. */
export interface LoadedVideo {
  readonly url: string
  readonly segments: ReadonlyArray<VideoSegment>
}

export interface MusicVideoPlayer {
  readonly element: HTMLVideoElement
  /** Plays this video from now on, or none. */
  readonly load: (video: LoadedVideo | null) => void
  /**
   * Follows the song at `seconds` (playing or not), at a
   * `performance.now()`; answers how much of the video may show, 0 to 1:
   * none where it doesn't line up, or while it is off its mark.
   */
  readonly follow: (seconds: number, playing: boolean, now: number) => number
  /** Stops it while no song plays. */
  readonly rest: () => void
  readonly dispose: () => void
}

/** The least time between two jumps, so a slow network doesn't make it thrash. */
const SEEK_EVERY_MS = 800
/** How long the video takes to come in or go out when it gets on or off its mark, in seconds. */
const SHOW_SECONDS = 0.25

/** `/video/:musicVideoId`: the video's picture (H.264 in MP4), served by the karaoke server. */
export const musicVideoUrl = (musicVideoId: string): string => `/video/${encodeURIComponent(musicVideoId)}`

export const makeMusicVideoPlayer = (host: HTMLElement): MusicVideoPlayer => {
  const element = document.createElement("video")
  element.muted = true
  element.playsInline = true
  element.preload = "auto"
  element.setAttribute("aria-hidden", "true")
  // Kept on the page (some browsers stop decoding a video that isn't), but never seen.
  Object.assign(element.style, {
    position: "absolute",
    left: "0",
    top: "0",
    width: "2px",
    height: "2px",
    opacity: "0",
    pointerEvents: "none"
  })
  host.append(element)

  let loaded: LoadedVideo | null = null
  let lastSeek = Number.NEGATIVE_INFINITY
  let shown = 0
  let lastFollow: number | null = null

  const pause = () => {
    if (!element.paused) element.pause()
  }
  const play = () => {
    if (element.paused) {
      // Muted video may always play; a refusal only means it tries again next frame.
      element.play().catch(() => {})
    }
  }
  const seek = (to: number, now: number) => {
    if (element.seeking || now - lastSeek < SEEK_EVERY_MS) return
    lastSeek = now
    element.currentTime = to
  }
  const ease = (goal: number, now: number) => {
    const dt = lastFollow === null ? 0 : Math.min(0.1, Math.max(0, (now - lastFollow) / 1000))
    lastFollow = now
    shown = goal > shown ? Math.min(goal, shown + dt / SHOW_SECONDS) : Math.max(goal, shown - dt / SHOW_SECONDS)
    return shown
  }

  return {
    element,
    load: (video) => {
      if (video?.url === loaded?.url && video?.segments === loaded?.segments) return
      loaded = video
      shown = 0
      lastSeek = Number.NEGATIVE_INFINITY
      pause()
      if (video === null) {
        element.removeAttribute("src")
        element.load()
      } else {
        element.src = video.url
      }
    },
    follow: (seconds, playing, now) => {
      if (loaded === null) return ease(0, now)
      const at = videoAt(loaded.segments, seconds)
      if (at.time === null || Number.isNaN(element.duration) || at.time >= element.duration) {
        pause()
        return ease(0, now)
      }
      const target = at.time
      if (playing && at.level > 0) {
        play()
        const step = syncStep(element.currentTime, target)
        if (step.seek !== null) seek(step.seek, now)
        if (Math.abs(element.playbackRate - step.rate) > 0.002) element.playbackRate = step.rate
      } else {
        // Paused, or waiting for the next stretch: hold its frame there.
        pause()
        if (Math.abs(element.currentTime - target) > 0.1) seek(target, now)
      }
      const ready =
        element.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
        !element.seeking &&
        inStep(element.currentTime, target)
      // The stretch's own edges ease it already; `shown` eases getting on and off the mark.
      return ease(ready ? 1 : 0, now) * at.level
    },
    rest: () => {
      pause()
      shown = 0
      lastFollow = null
    },
    dispose: () => {
      pause()
      element.removeAttribute("src")
      element.load()
      element.remove()
    }
  }
}

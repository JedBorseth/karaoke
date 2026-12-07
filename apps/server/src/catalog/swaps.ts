/*
 * The music videos the catalog swapped for their songs' audio tracks: a
 * search that found "Anti-Hero (Official Music Video)" offers the album
 * track to sing instead (the lyrics are timed to it). The video is kept
 * here, by the track's id, so the TV can still show it (`../video/`).
 */

/** A music video, as the catalog found it. */
export interface SwappedVideo {
  readonly videoId: string
  readonly title: string
}

/** The most swaps kept; the oldest go first. */
const CAPACITY = 4096

const swaps = new Map<string, SwappedVideo>()

/** Remembers that the catalog offered `trackId` in place of `video`. */
export const rememberSwap = (trackId: string, video: SwappedVideo): void => {
  if (trackId === video.videoId) return
  swaps.delete(trackId)
  swaps.set(trackId, video)
  if (swaps.size > CAPACITY) {
    const oldest = swaps.keys().next()
    if (oldest.done !== true) swaps.delete(oldest.value)
  }
}

/** The music video the catalog swapped for `trackId`, if it did. */
export const swappedVideoOf = (trackId: string): SwappedVideo | undefined => swaps.get(trackId)

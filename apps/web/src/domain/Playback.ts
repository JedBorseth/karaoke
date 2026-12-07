import { KeyShift, SongId } from "@karaoke/api"
import { Schema } from "effect"

/*
 * What the TV's audio engine plays and what it reports. The engine knows
 * nothing about singers or the queue: a caller names each track with its own
 * `trackId` (the queue entry's id, today) and follows the status to learn
 * when it starts, ends or fails.
 */

/**
 * Which recording of a song to play. `instrumental` is the backing track the
 * server separates from the original (`/karaoke/:videoId/instrumental.m4a`);
 * until it exists the engine falls back to the `original`.
 */
export const TrackSource = Schema.Literals(["instrumental", "original"])
export type TrackSource = typeof TrackSource.Type

/** A request to play one song. */
export const TrackRequest = Schema.Struct({
  /** The caller's name for this play, echoed in every status. */
  trackId: Schema.String,
  videoId: SongId,
  /** The recording to try first. Defaults to `instrumental`. */
  prefer: Schema.optional(TrackSource),
  /**
   * The key to play it in, in semitones from the song's own. Defaults to 0.
   * Falls back to the song's own key when the server hasn't rendered it.
   */
  keyShift: Schema.optional(KeyShift),
  /** Where to start, in seconds into the song. Defaults to the start. */
  startAtSeconds: Schema.optional(Schema.Finite),
  /**
   * When to start (epoch ms), for a song cued during a count-in: it loads
   * now and starts then, so the count-in hides the download. Defaults to as
   * soon as it loads.
   */
  startsAtEpochMs: Schema.optional(Schema.Finite)
})
export type TrackRequest = typeof TrackRequest.Type

/** Where the engine is with its current track. */
export const PlaybackState = Schema.TaggedUnion({
  Idle: {},
  /** Fetching and decoding the audio. */
  Loading: { trackId: Schema.String, videoId: SongId },
  /** `keyShift`: the key it really plays in (0 when the asked-for key wasn't there), for the melody chart. */
  Playing: {
    trackId: Schema.String,
    videoId: SongId,
    source: TrackSource,
    keyShift: KeyShift,
    durationSeconds: Schema.Number
  },
  Paused: {
    trackId: Schema.String,
    videoId: SongId,
    source: TrackSource,
    keyShift: KeyShift,
    durationSeconds: Schema.Number,
    positionSeconds: Schema.Number
  },
  /** The track played to its end. */
  Ended: { trackId: Schema.String, videoId: SongId },
  Failed: { trackId: Schema.String, videoId: SongId, reason: Schema.String }
})
export type PlaybackState = typeof PlaybackState.Type

/** The engine's whole status, pushed on every change. */
export const EngineStatus = Schema.Struct({
  playback: PlaybackState,
  /**
   * The browser is holding the sound back until someone interacts with the
   * page (autoplay policy). Any key or click lets it go.
   */
  suspended: Schema.Boolean,
  /** The A/V offset calibration in effect, in milliseconds. */
  avOffsetMs: Schema.Number
})
export type EngineStatus = typeof EngineStatus.Type

/** The `trackId` the state is about, if any. */
export const trackIdOf = (state: PlaybackState): string | undefined =>
  state._tag === "Idle" ? undefined : state.trackId

/** The `videoId` the state is about, if any. */
export const videoIdOf = (state: PlaybackState): SongId | undefined =>
  state._tag === "Idle" ? undefined : state.videoId

/** One place the audio for a track can come from. */
export interface TrackUrl {
  readonly source: TrackSource
  /** Semitones from the song's own key. */
  readonly keyShift: number
  readonly url: string
}

/**
 * Where to fetch a song's audio from, in the order to try: in the asked-for
 * key first (`/karaoke/:videoId/keys/:keyShift/…`), then in its own key.
 */
export const trackUrls = (
  videoId: SongId,
  prefer: TrackSource = "instrumental",
  keyShift = 0
): ReadonlyArray<TrackUrl> => {
  const id = encodeURIComponent(videoId)
  const original: TrackUrl = { source: "original", keyShift: 0, url: `/audio/${id}` }
  const own: ReadonlyArray<TrackUrl> =
    prefer === "instrumental"
      ? [{ source: "instrumental", keyShift: 0, url: `/karaoke/${id}/instrumental.m4a` }, original]
      : [original]
  if (keyShift === 0) return own
  const shifted = (source: TrackSource): TrackUrl => ({
    source,
    keyShift,
    url: `/karaoke/${id}/keys/${keyShift}/${source}.m4a`
  })
  return [...(prefer === "instrumental" ? [shifted("instrumental")] : []), shifted("original"), ...own]
}

/** `GET /audio/:videoId/loudness`: the song's measured loudness and playback gain. */
export const loudnessUrl = (videoId: SongId): string => `/audio/${encodeURIComponent(videoId)}/loudness`

/** Bounds on the loudness gain, so a bad measurement can't blast or mute the room. */
export const maxGainDb = 18
export const minGainDb = -24

/** A gain in decibels as the linear factor a `GainNode` takes, within the bounds above. */
export const linearGain = (gainDb: number): number =>
  Number.isFinite(gainDb) ? 10 ** (Math.min(maxGainDb, Math.max(minGainDb, gainDb)) / 20) : 1

/** How far the A/V offset calibration may go either way, in milliseconds. */
export const maxAvOffsetMs = 500

/** Keeps an A/V offset within bounds, rounded to a whole millisecond. */
export const clampAvOffset = (ms: number): number =>
  Number.isFinite(ms) ? Math.round(Math.min(maxAvOffsetMs, Math.max(-maxAvOffsetMs, ms))) : 0

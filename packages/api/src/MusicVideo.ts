import { Schema } from "effect"
import { SongId } from "./Song.ts"

/*
 * A song's official music video, for the TV to play (muted) behind the
 * lyrics while the backing track plays. The server finds it on YouTube,
 * hears where its audio lines up with the song's, and serves its picture
 * alone at `GET /video/:musicVideoId` (H.264 in MP4, byte ranges).
 *
 * A video rarely lines up end to end: most have an intro of their own, some
 * stop for a skit or cut a verse. So the match comes in segments: from
 * `start` to `end` seconds into the song, the video shows the frame at song
 * time + `offset`. Song time outside every segment has no matching picture,
 * and the TV shows its own visuals there.
 */

const Seconds = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const Unit = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))

export const VideoSegment = Schema.Struct({
  /** Seconds into the song where the stretch starts, and where it ends. */
  start: Seconds,
  end: Seconds,
  /** Video seconds = song seconds + `offset`. */
  offset: Schema.Finite
})
export type VideoSegment = typeof VideoSegment.Type

export const MusicVideo = Schema.Struct({
  /** The song it goes with (the queued song's id). */
  videoId: SongId,
  /** The YouTube music video whose picture is played: `GET /video/:musicVideoId`. */
  musicVideoId: SongId,
  title: Schema.String,
  /** The video's length in seconds. */
  duration: Seconds,
  /** Sorted by `start`, never overlapping. */
  segments: Schema.Array(VideoSegment),
  /** How sure the match is, 0 to 1, over the song as a whole. */
  confidence: Unit
})
export type MusicVideo = typeof MusicVideo.Type

/** The server is still finding the song's music video, or lining it up. Ask again later. */
export class MusicVideoNotReady extends Schema.TaggedError<MusicVideoNotReady>()(
  "MusicVideoNotReady",
  { videoId: SongId },
  { httpApiStatus: 404 }
) {}

/** The song has no music video the TV can use: none was found, or none lined up with the song. */
export class NoMusicVideo extends Schema.TaggedError<NoMusicVideo>()(
  "NoMusicVideo",
  { videoId: SongId, reason: Schema.String },
  { httpApiStatus: 404 }
) {}

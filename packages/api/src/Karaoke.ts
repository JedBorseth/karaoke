import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import { SongId } from "./Song.ts"

/*
 * Karaoke tracks: each queued song's vocals taken out on the server (HT-Demucs),
 * leaving an instrumental backing track, with the vocals kept as a guide.
 */

/**
 * How far a queued song is from having its karaoke track:
 *
 * - `Downloading`: its audio is not on the server yet.
 * - `Queued`: downloaded, waiting its turn for vocal separation (one song at a time).
 * - `Separating`: the vocals are coming out; `progress` goes from 0 to 1.
 * - `Ready`: `/karaoke/:videoId/instrumental.m4a` and `/vocals.m4a` are there.
 * - `Failed`: separating or downloading it failed; `message` says why.
 * - `Unavailable`: this server can't separate vocals (no separation model);
 *   the song plays with its original vocals.
 */
export const PrepStatus = Schema.Union([
  Schema.TaggedStruct("Downloading", {}),
  Schema.TaggedStruct("Queued", {}),
  Schema.TaggedStruct("Separating", {
    progress: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))
  }),
  Schema.TaggedStruct("Ready", {}),
  Schema.TaggedStruct("Failed", { message: Schema.String }),
  Schema.TaggedStruct("Unavailable", { message: Schema.String })
])
export type PrepStatus = typeof PrepStatus.Type

/** The song has no karaoke track yet: its prep status is not `Ready`. */
export class KaraokeTrackNotReady extends Schema.TaggedError<KaraokeTrackNotReady>()(
  "KaraokeTrackNotReady",
  { videoId: SongId },
  { httpApiStatus: 404 }
) {}

const trackEndpoint = <const Name extends string>(name: Name, path: `/${string}`, description: string) =>
  HttpApiEndpoint.get(name, path, {
    params: { videoId: SongId },
    // Browsers ask for byte ranges to seek; the answer is then 206 (or 416).
    headers: { range: Schema.optional(Schema.String) },
    success: HttpApiSchema.StreamUint8Array({ contentType: "audio/mp4" }),
    error: KaraokeTrackNotReady
  }).annotate(OpenApi.Description, description)

export class KaraokeApi extends HttpApiGroup.make("karaoke")
  .add(
    trackEndpoint(
      "instrumental",
      "/:videoId/instrumental.m4a",
      "The song without its vocals (AAC in MP4), with byte ranges. 404 until its prep status is Ready."
    ),
    trackEndpoint(
      "vocals",
      "/:videoId/vocals.m4a",
      "The song's vocals alone (AAC in MP4), with byte ranges. 404 until its prep status is Ready."
    )
  )
  .prefix("/karaoke")
  .annotateMerge(OpenApi.annotations({ title: "Karaoke", description: "Backing tracks with the vocals taken out" })) {}

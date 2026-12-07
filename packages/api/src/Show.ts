import { Schema } from "effect"
import { SongId } from "./Song.ts"

/*
 * A song's show: everything the TV's visuals are cued from, worked out on
 * the server once the song's backing track is made, so the picture can see
 * a chorus coming and hit with it. Its beats and bars, its drums' hits,
 * each stem's energy over time, its harmony, and its sections and big
 * moments.
 */

const Seconds = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const Unit = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))

/** Bytes (each 0 to 255, read as 0 to 1), base64. */
export const ShowBytes = Schema.String.check(Schema.isBase64())

/**
 * Energy over time, `frameRate` frames a second from 0 s, each 0 (silent)
 * to 255 (as loud as this song gets it):
 *
 * - `mix`: the whole song;
 * - `drums`, `bass`, `other`, `vocals`: each stem (HT-Demucs), lower when
 *   the stem is barely in the song;
 * - `kick`, `snare`, `hat`: the drums' low, middle and high bands;
 * - `brightness`: the mix's spectral centroid, 0 dull (300 Hz) to 255
 *   bright (6 kHz).
 */
export const ShowEnvelopes = Schema.Struct({
  mix: ShowBytes,
  drums: ShowBytes,
  kick: ShowBytes,
  snare: ShowBytes,
  hat: ShowBytes,
  bass: ShowBytes,
  other: ShowBytes,
  vocals: ShowBytes,
  brightness: ShowBytes
})
export type ShowEnvelopes = typeof ShowEnvelopes.Type

export const ShowHitKind = Schema.Literals(["Kick", "Snare", "Hat"])
export type ShowHitKind = typeof ShowHitKind.Type

/** A drum hit: when it lands, and how hard against this song's hardest of its kind. */
export const ShowHit = Schema.Struct({ at: Seconds, kind: ShowHitKind, strength: Unit })
export type ShowHit = typeof ShowHit.Type

/** `Instrumental`: the band plays on with nobody singing, between sung parts. `Break`: the drums drop out. */
export const ShowSectionKind = Schema.Literals([
  "Intro",
  "Verse",
  "Build",
  "Chorus",
  "Bridge",
  "Break",
  "Instrumental",
  "Outro"
])
export type ShowSectionKind = typeof ShowSectionKind.Type

/** A stretch of the song, its kind guessed, and how big it is against the rest of the song (0 to 1). */
export const ShowSection = Schema.Struct({ start: Seconds, end: Seconds, kind: ShowSectionKind, energy: Unit })
export type ShowSection = typeof ShowSection.Type

/**
 * A moment to hit:
 *
 * - `Drop`: the song lands somewhere bigger (a chorus starts);
 * - `Finale`: the last chorus starts;
 * - `Stop`: the band cuts out after playing hard.
 */
export const ShowMomentKind = Schema.Literals(["Drop", "Finale", "Stop"])
export type ShowMomentKind = typeof ShowMomentKind.Type

export const ShowMoment = Schema.Struct({ at: Seconds, kind: ShowMomentKind, strength: Unit })
export type ShowMoment = typeof ShowMoment.Type

export const Show = Schema.Struct({
  videoId: SongId,
  duration: Seconds,
  /** Beats a minute; 0 when the song has no steady beat. */
  tempo: Seconds,
  beats: Schema.Array(Seconds),
  /** The beats that start a bar. */
  downbeats: Schema.Array(Seconds),
  frameRate: Schema.Finite.check(Schema.isGreaterThan(0)),
  envelopes: ShowEnvelopes,
  chromaRate: Schema.Finite.check(Schema.isGreaterThan(0)),
  /** 12 bytes a frame, `chromaRate` frames a second: how strongly each pitch class (C first) sounds in the harmony. */
  chroma: ShowBytes,
  hits: Schema.Array(ShowHit),
  /** End to end from 0 to `duration`. */
  sections: Schema.Array(ShowSection),
  moments: Schema.Array(ShowMoment)
})
export type Show = typeof Show.Type

/** The song has no show yet: its backing track isn't made, or its show is still being worked out. */
export class ShowNotReady extends Schema.TaggedError<ShowNotReady>()(
  "ShowNotReady",
  { videoId: SongId },
  { httpApiStatus: 404 }
) {}

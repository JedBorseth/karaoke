import { ShowEnvelopes, ShowHit } from "@karaoke/api"
import { Option, Schema } from "effect"
import { Base64 } from "effect/encoding"
import { ENVELOPES, type EnvelopeName, type ShowFeatures } from "./features.ts"

/*
 * A song's show analysis on disk, `show.json` in its track's folder: what
 * the show runner (`runner.ts`) heard in it (beats, envelopes, chroma,
 * hits). Its sections are worked out from it and the song's lyrics when
 * the show is asked for (`compose.ts`), so better lyrics change them
 * without running the models again.
 */

/** Changes when shows come out differently, so old ones are made again. */
export const SHOW_VERSION = 1

export const SHOW_FILE = "show.json"

const Seconds = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

export const ShowAnalysis = Schema.Struct({
  duration: Seconds,
  beats: Schema.Array(Seconds),
  downbeats: Schema.Array(Seconds),
  frameRate: Schema.Finite,
  envelopes: ShowEnvelopes,
  chromaRate: Schema.Finite,
  chroma: Schema.String,
  hits: Schema.Array(ShowHit)
})
export type ShowAnalysis = typeof ShowAnalysis.Type

const StoredShow = Schema.Struct({
  version: Schema.Number,
  madeAt: Schema.Number,
  /** What ran the models: `cpu` or `cuda:<n>`. */
  device: Schema.String,
  analysis: ShowAnalysis
})
const StoredJson = Schema.fromJsonString(Schema.toCodecJson(StoredShow))
const decodeStored = Schema.decodeUnknownOption(StoredJson)
const encodeStored = Schema.encodeSync(StoredJson)

const round = (value: number) => Math.round(value * 1000) / 1000

/** The analysis of a song's features, beats and downbeats. */
export const analysisOf = (
  features: ShowFeatures,
  beats: ReadonlyArray<number>,
  downbeats: ReadonlyArray<number>,
  frameRate: number,
  chromaRate: number
): ShowAnalysis => {
  const envelopes = Object.fromEntries(
    ENVELOPES.map((name: EnvelopeName) => [name, Base64.encode(features.envelopes[name])])
  ) as Record<EnvelopeName, string>
  return {
    duration: round(features.duration),
    beats: beats.map(round),
    downbeats: downbeats.map(round),
    frameRate,
    envelopes,
    chromaRate,
    chroma: Base64.encode(features.chroma),
    hits: features.hits.map((hit) => ({
      at: round(hit.at),
      kind: hit.kind,
      strength: Math.round(hit.strength * 100) / 100
    }))
  }
}

/** `show.json`'s text. */
export const showText = (analysis: ShowAnalysis, device: string, madeAt: number): string =>
  encodeStored({ version: SHOW_VERSION, madeAt, device, analysis })

/** The analysis in `text`, when it is `show.json` of this version. */
export const keptAnalysis = (text: string): Option.Option<ShowAnalysis> =>
  Option.map(
    Option.filter(decodeStored(text), (stored) => stored.version === SHOW_VERSION),
    (stored) => stored.analysis
  )

/** The analysis the runner prints, as JSON. */
export const AnalysisJson = Schema.fromJsonString(Schema.toCodecJson(ShowAnalysis))

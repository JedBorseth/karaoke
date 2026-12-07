import type { ChartLine, Show, SongId } from "@karaoke/api"
import { Result } from "effect"
import { Base64 } from "effect/encoding"
import type { ShowAnalysis } from "./analysis.ts"
import { shapeOf } from "./sections.ts"

/*
 * A song's show from its analysis (`show.json`) and its chart's lyric
 * lines: the analysis as it is, with the song's tempo, sections and big
 * moments worked out (`sections.ts`).
 */

const unitBytes = (base64: string): Float32Array => {
  const decoded = Base64.decode(base64)
  const bytes = Result.isSuccess(decoded) ? decoded.success : new Uint8Array()
  return Float32Array.from(bytes, (byte) => byte / 255)
}

const round = (value: number) => Math.round(value * 1000) / 1000

export const composeShow = (
  videoId: SongId,
  analysis: ShowAnalysis,
  lines: ReadonlyArray<ChartLine>,
  title?: string
): Show => {
  const shape = shapeOf({
    duration: analysis.duration,
    beats: analysis.beats,
    downbeats: analysis.downbeats,
    envelopes: {
      rate: analysis.frameRate,
      mix: unitBytes(analysis.envelopes.mix),
      drums: unitBytes(analysis.envelopes.drums),
      bass: unitBytes(analysis.envelopes.bass),
      vocals: unitBytes(analysis.envelopes.vocals)
    },
    lines: lines.map((line) => ({
      start: line.startSeconds,
      end: line.endSeconds,
      text: line.words.map((word) => word.text).join(" ")
    })),
    title
  })
  return {
    videoId,
    duration: analysis.duration,
    tempo: Math.round(shape.tempo * 10) / 10,
    beats: analysis.beats,
    downbeats: analysis.downbeats,
    frameRate: analysis.frameRate,
    envelopes: analysis.envelopes,
    chromaRate: analysis.chromaRate,
    chroma: analysis.chroma,
    hits: analysis.hits,
    sections: shape.sections.map((section) => ({
      start: round(section.start),
      end: round(section.end),
      kind: section.kind,
      energy: Math.round(section.energy * 100) / 100
    })),
    moments: shape.moments.map((moment) => ({
      at: round(moment.at),
      kind: moment.kind,
      strength: Math.round(moment.strength * 100) / 100
    }))
  }
}

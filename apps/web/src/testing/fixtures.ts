import {
  type PrepStatus,
  QueueEntry,
  QueueEntryId,
  QueueState,
  SessionState,
  type Show,
  Song,
  SongId,
  type Stage,
  scoreWord,
  TakeScore
} from "@karaoke/api"
import { DateTime } from "effect"

// Sample data for component tests. Only this file builds `Song`s by hand.
export const song = (videoId: string, title: string, artist: string, artworkUrl?: string) =>
  new Song({
    videoId: SongId.make(videoId),
    title,
    artists: [{ name: artist }],
    durationSeconds: 240,
    ...(artworkUrl !== undefined ? { artworkUrl } : {})
  })

export const africa = song("FTQbiNvZqaY", "Africa", "Toto")
export const believin = song("1k8craCGpgs", "Don't Stop Believin'", "Journey")
export const prayer = song("lDK9QqIzhwk", "Livin' on a Prayer", "Bon Jovi")

export const entry = (id: string, singer: string, forSong: Song, prep?: PrepStatus, keyShift = 0) =>
  new QueueEntry({
    id: QueueEntryId.make(id),
    singer,
    song: forSong,
    queuedAt: DateTime.makeUnsafe("2026-12-06T20:00:00Z"),
    keyShift,
    ...(prep !== undefined ? { prep } : {})
  })

/** The queue and session as the live stream sends them; the stage defaults to idle. */
export const queueState = (entries: ReadonlyArray<QueueEntry>, stage: Stage = { _tag: "Idle" }, revision = 1) =>
  new QueueState({ entries, session: new SessionState({ revision, stage }), serverTime: 0 })

/** `entries` with the first one counted in, the song starting at `startsAt`. */
export const countingIn = (entries: ReadonlyArray<QueueEntry>, startsAt = 8_000) => {
  const [first] = entries
  if (first === undefined) throw new Error("Nobody to count in")
  return queueState(entries, { _tag: "CountIn", entry: first, take: 1, startsAt })
}

/** `entries` with the first one singing, at `seconds` at time 0. */
export const singing = (entries: ReadonlyArray<QueueEntry>, seconds = 0, paused = false) => {
  const [first] = entries
  if (first === undefined) throw new Error("Nobody to sing")
  return queueState(entries, { _tag: "Singing", entry: first, take: 1, position: { seconds, at: 0, paused } })
}

/** A take the score book kept: `singer` sang `forSong` on mic 1 for `score`. */
export const takeScore = (entryId: string, singer: string, forSong: Song, score: number, take = 1) =>
  new TakeScore({
    entryId: QueueEntryId.make(entryId),
    take,
    singer,
    song: forSong,
    score,
    word: scoreWord(score),
    parts: [{ mic: 1, score, perfectLines: 2, lines: 10 }],
    sungAt: DateTime.makeUnsafe("2026-12-06T21:00:00Z")
  })

const base64Of = (bytes: ArrayLike<number>) => btoa(String.fromCharCode(...Array.from(bytes)))

/**
 * A made-up song's show: 60 s at 120 bpm, a kick on every beat and a snare
 * on two and four, an intro, a verse, a build, a chorus that drops at 32 s
 * (also the finale) and stops dead at 47.5 s, and an outro. The mix is as
 * loud as its section, the chroma an A minor chord all through.
 */
export const madeUpShow = (videoId = "FTQbiNvZqaY"): Show => {
  const rate = 50
  const duration = 60
  const level = (t: number) => (t < 8 ? 0.2 : t < 24 ? 0.5 : t < 32 ? 0.7 : t < 47.5 ? 1 : t < 48 ? 0 : 0.3)
  const envelope = (scale = 1) =>
    base64Of(Array.from({ length: duration * rate }, (_, i) => Math.round(level(i / rate) * scale * 255)))
  const chord = [0, 0, 0, 0, 200, 0, 0, 0, 0, 255, 0, 0] // A, C, E
  chord[0] = 220
  return {
    videoId: SongId.make(videoId),
    duration,
    tempo: 120,
    beats: Array.from({ length: duration * 2 }, (_, i) => i / 2),
    downbeats: Array.from({ length: duration / 2 }, (_, i) => i * 2),
    frameRate: rate,
    envelopes: {
      mix: envelope(),
      drums: envelope(),
      kick: envelope(),
      snare: envelope(),
      hat: envelope(0.5),
      bass: envelope(),
      other: envelope(),
      vocals: envelope(0.8),
      brightness: envelope(0.6)
    },
    chromaRate: 10,
    chroma: base64Of(Array.from({ length: duration * 10 }, () => chord).flat()),
    hits: Array.from({ length: duration * 2 }, (_, i) => [
      { at: i / 2, kind: "Kick" as const, strength: 1 },
      ...(i % 2 === 1 ? [{ at: i / 2, kind: "Snare" as const, strength: 0.9 }] : [])
    ]).flat(),
    sections: [
      { start: 0, end: 8, kind: "Intro", energy: 0.1 },
      { start: 8, end: 24, kind: "Verse", energy: 0.5 },
      { start: 24, end: 32, kind: "Build", energy: 0.7 },
      { start: 32, end: 48, kind: "Chorus", energy: 1 },
      { start: 48, end: 60, kind: "Outro", energy: 0.2 }
    ],
    moments: [
      { at: 32, kind: "Drop", strength: 0.9 },
      { at: 32, kind: "Finale", strength: 1 },
      { at: 47.5, kind: "Stop", strength: 1 }
    ]
  }
}

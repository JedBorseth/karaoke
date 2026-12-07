import {
  type PrepStatus,
  QueueEntry,
  QueueEntryId,
  QueueState,
  SessionState,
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

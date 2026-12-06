import { QueueEntry, QueueEntryId, Song, SongId } from "@karaoke/api"
import { DateTime } from "effect"

// Sample data for component tests. Only this file builds `Song`s by hand.
export const song = (id: string, title: string, artist: string) =>
  new Song({ id: SongId.make(id), title, artist, durationSeconds: 240 })

export const africa = song("africa", "Africa", "Toto")
export const believin = song("believin", "Don't Stop Believin'", "Journey")
export const prayer = song("prayer", "Livin' on a Prayer", "Bon Jovi")

export const entry = (id: string, singer: string, forSong: Song) =>
  new QueueEntry({
    id: QueueEntryId.make(id),
    singer,
    song: forSong,
    queuedAt: DateTime.makeUnsafe("2026-12-06T20:00:00Z")
  })

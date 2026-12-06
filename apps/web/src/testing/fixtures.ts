import { QueueEntry, QueueEntryId, Song, SongId } from "@karaoke/api"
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

export const entry = (id: string, singer: string, forSong: Song) =>
  new QueueEntry({
    id: QueueEntryId.make(id),
    singer,
    song: forSong,
    queuedAt: DateTime.makeUnsafe("2026-12-06T20:00:00Z")
  })

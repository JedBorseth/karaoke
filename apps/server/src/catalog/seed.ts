import { Song, SongId } from "@karaoke/api"

/**
 * Default seed catalog for empty search results, local memory mode
 * (`KARAOKE_CATALOG=memory`), and tests. Video IDs are real YouTube IDs.
 */
export const SEED_SONGS: ReadonlyArray<Song> = [
  new Song({
    videoId: SongId.make("fJ9rUzIMcZQ"),
    title: "Bohemian Rhapsody",
    artists: [{ name: "Queen", id: "UCiMhD4jzUqG-IgPzUmmytRQ" }],
    album: { name: "A Night at the Opera" },
    durationSeconds: 355
  }),
  new Song({
    videoId: SongId.make("1k8craCGpgs"),
    title: "Don't Stop Believin'",
    artists: [{ name: "Journey", id: "UC1l7wYrva1qCH-wgqcHaaRg" }],
    album: { name: "Escape" },
    durationSeconds: 251
  }),
  new Song({
    videoId: SongId.make("lDK9QqIzhwk"),
    title: "Livin' on a Prayer",
    artists: [{ name: "Bon Jovi", id: "UCkBwnm7GOfYxnacYmr3UBxp" }],
    album: { name: "Slippery When Wet" },
    durationSeconds: 249
  }),
  new Song({
    videoId: SongId.make("FTQbiNvZqaY"),
    title: "Africa",
    artists: [{ name: "Toto", id: "UCbW18JZRgko_mOGm5er8Yzg" }],
    album: { name: "Toto IV" },
    durationSeconds: 295
  }),
  new Song({
    videoId: SongId.make("J7p4bzqLvCw"),
    title: "Blinding Lights",
    artists: [{ name: "The Weeknd", id: "UCF_fDSgPpBQuh1MsUTgIARQ" }],
    album: { name: "After Hours" },
    durationSeconds: 200
  })
]

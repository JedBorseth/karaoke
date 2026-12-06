import { Context, Effect, Layer } from "effect"
import { type CreateSong, Song, SongId, SongNotFound } from "../domain/Song.ts"

export class Songs extends Context.Service<
  Songs,
  {
    list(search: string | undefined): Effect.Effect<ReadonlyArray<Song>>
    getById(id: SongId): Effect.Effect<Song, SongNotFound>
    create(input: CreateSong): Effect.Effect<Song>
  }
>()("karaoke/Songs") {
  /** In-memory catalog. Swap for a SQL-backed layer once we pick a database. */
  static readonly layerMemory = Layer.sync(Songs, () => {
    const songs = new Map<SongId, Song>()
    const add = (input: CreateSong) => {
      const song = new Song({ id: SongId.make(crypto.randomUUID()), ...input })
      songs.set(song.id, song)
      return song
    }

    // Seed data so the API isn't empty during development.
    add({ title: "Bohemian Rhapsody", artist: "Queen", durationSeconds: 355 })
    add({ title: "Don't Stop Believin'", artist: "Journey", durationSeconds: 251 })
    add({ title: "Livin' on a Prayer", artist: "Bon Jovi", durationSeconds: 249 })

    return Songs.of({
      list: (search) =>
        Effect.sync(() => {
          const all = Array.from(songs.values())
          if (!search) return all
          const q = search.toLowerCase()
          return all.filter((s) => s.title.toLowerCase().includes(q) || s.artist.toLowerCase().includes(q))
        }),
      getById: Effect.fn("Songs.getById")(function* (id) {
        const song = songs.get(id)
        if (song === undefined) return yield* new SongNotFound({ id })
        return song
      }),
      create: (input) => Effect.sync(() => add(input))
    })
  })
}

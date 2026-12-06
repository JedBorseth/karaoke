/*
 * How often a song people queue gets timed lyrics. Needs the network: it
 * searches the real YouTube Music catalog and asks LRCLIB directly (no
 * cache), the way `GET /lyrics/:videoId` does for the song that would be
 * queued.
 *
 *   pnpm --filter @karaoke/server lyrics:hit-rate
 *
 * Four groups: the top search result for popular karaoke songs as queued,
 * the seed list the phone shows before anything is typed, official music
 * videos queued by id (queueing swaps them for their audio track), and the
 * same videos as they are (what `GET /lyrics/:videoId` answers for a video
 * already in someone's queue).
 */

import { NodeRuntime } from "@effect/platform-node"
import { type Song, SongId } from "@karaoke/api"
import { Console, Effect, Layer, Option } from "effect"
import { FetchHttpClient } from "effect/http"
import { Catalog, SEED_SONGS } from "../src/catalog/index.ts"
import { Lrclib, queryOf } from "../src/lyrics/lrclib.ts"

const SEARCHES: ReadonlyArray<string> = [
  "bohemian rhapsody queen",
  "don't stop believin journey",
  "livin on a prayer bon jovi",
  "africa toto",
  "blinding lights the weeknd",
  "sweet caroline neil diamond",
  "i will survive gloria gaynor",
  "dancing queen abba",
  "mr brightside the killers",
  "wonderwall oasis",
  "total eclipse of the heart bonnie tyler",
  "i wanna dance with somebody whitney houston",
  "shallow lady gaga bradley cooper",
  "take on me a-ha",
  "billie jean michael jackson",
  "girls just want to have fun cyndi lauper",
  "let it go idina menzel",
  "hey jude the beatles",
  "rolling in the deep adele",
  "uptown funk mark ronson bruno mars",
  "no scrubs tlc",
  "bad romance lady gaga",
  "somebody to love queen",
  "friends in low places garth brooks",
  "dancing in the dark bruce springsteen"
]

/** Official music videos of popular karaoke songs. */
const MUSIC_VIDEOS: ReadonlyArray<string> = [
  "fJ9rUzIMcZQ", // Queen - Bohemian Rhapsody
  "1k8craCGpgs", // Journey - Don't Stop Believin'
  "lDK9QqIzhwk", // Bon Jovi - Livin' On A Prayer
  "FTQbiNvZqaY", // Toto - Africa
  "dQw4w9WgXcQ", // Rick Astley - Never Gonna Give You Up
  "djV11Xbc914", // a-ha - Take On Me
  "YQHsXMglC9A", // Adele - Hello
  "gGdGFtwCNBE", // The Killers - Mr. Brightside
  "JGwWNGJdvx8", // Ed Sheeran - Shape of You
  "hT_nvWreIhg" // OneRepublic - Counting Stars
]

/** Whether LRCLIB had timed lyrics for the song, or could not be asked. */
type Outcome = "HIT" | "MISS" | "ERROR"

type Row = Readonly<{ group: string; asked: string; outcome: Outcome; note: string }>

const describe = (song: Song) =>
  `${song.videoId} ${song.artists[0]?.name ?? "?"} - ${song.title} (${song.durationSeconds ?? "?"} s)`

const program = Effect.gen(function* () {
  const catalog = yield* Catalog
  const lrclib = yield* Lrclib

  // LRCLIB sometimes drops a request under load: one retry, then it counts as an error, not a miss.
  const lyricsOf = (song: Song): Effect.Effect<Outcome> =>
    Option.match(queryOf(song), {
      onNone: () => Effect.succeed<Outcome>("MISS"),
      onSome: (query) =>
        lrclib.fetchTimedLines(query).pipe(
          Effect.retry({ times: 1 }),
          Effect.map((found): Outcome => (Option.isSome(found) ? "HIT" : "MISS")),
          Effect.orElseSucceed((): Outcome => "ERROR")
        )
    })

  const check = (group: string, asked: string, find: Effect.Effect<Option.Option<Song>>) =>
    Effect.gen(function* () {
      const song = yield* find
      const outcome = Option.isSome(song) ? yield* lyricsOf(song.value) : "MISS"
      const note = Option.match(song, { onNone: () => "no song", onSome: describe })
      return { group, asked, outcome, note } satisfies Row
    })

  const rows = yield* Effect.all(
    [
      ...SEARCHES.map((query) =>
        check(
          "search",
          query,
          catalog.search(query).pipe(
            Effect.map((songs) => Option.fromUndefinedOr(songs[0])),
            Effect.flatMap((maybeTop) =>
              Option.match(maybeTop, {
                onNone: () => Effect.succeedNone,
                onSome: (top) => catalog.songToSing(top.videoId).pipe(Effect.map(Option.some))
              })
            ),
            Effect.orElseSucceed(() => Option.none<Song>())
          )
        )
      ),
      ...SEED_SONGS.map((song) =>
        check(
          "seed",
          song.title,
          catalog.songToSing(song.videoId).pipe(
            Effect.map(Option.some),
            Effect.orElseSucceed(() => Option.none<Song>())
          )
        )
      ),
      ...MUSIC_VIDEOS.map((id) =>
        check(
          "music video queued",
          id,
          catalog.songToSing(SongId.make(id)).pipe(
            Effect.map(Option.some),
            Effect.orElseSucceed(() => Option.none<Song>())
          )
        )
      ),
      ...MUSIC_VIDEOS.map((id) =>
        check(
          "music video as is",
          id,
          catalog.getById(SongId.make(id)).pipe(
            Effect.map(Option.some),
            Effect.orElseSucceed(() => Option.none<Song>())
          )
        )
      )
    ],
    { concurrency: 2 }
  )

  for (const row of rows) {
    yield* Console.log(`${row.outcome.padEnd(5)} [${row.group}] ${row.asked} -> ${row.note}`)
  }
  yield* Console.log("")
  for (const group of ["search", "seed", "music video queued", "music video as is"]) {
    const inGroup = rows.filter((row) => row.group === group)
    const hits = inGroup.filter((row) => row.outcome === "HIT").length
    yield* Console.log(`${group}: ${hits}/${inGroup.length} with timed lyrics`)
  }
  const hits = rows.filter((row) => row.outcome === "HIT").length
  const errors = rows.filter((row) => row.outcome === "ERROR").length
  yield* Console.log(
    `total: ${hits}/${rows.length} (${Math.round((100 * hits) / rows.length)}%), ${errors} not asked (LRCLIB errors)`
  )
})

program.pipe(
  Effect.provide(Layer.mergeAll(Catalog.layerYouTube, Lrclib.layer.pipe(Layer.provide(FetchHttpClient.layer)))),
  NodeRuntime.runMain
)

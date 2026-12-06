import { assert, layer } from "@effect/vitest"
import { Api, CatalogUnavailable, QueueEntryId, Song, SongId } from "@karaoke/api"
import { Effect, Layer, Queue, Stream } from "effect"
import { HttpServer } from "effect/http"
import { HttpApiTest } from "effect/http-api"
import { Catalog, SEED_SONGS } from "../src/catalog/index.ts"
import { ApiHandlers } from "../src/http.ts"

// A typed client wired straight to the handlers: same encoding, routing and
// decoding as the real server, without opening a port or hitting the network.
const makeClient = HttpApiTest.groups(Api, ["system", "songs", "queue"])

const TestSongs: ReadonlyArray<Song> = [
  ...SEED_SONGS,
  new Song({
    videoId: SongId.make("karaoke1234"),
    title: "Bohemian Rhapsody (Karaoke Version)",
    artists: [{ name: "Sing King" }],
    album: { name: "Karaoke Hits" },
    durationSeconds: 355
  }),
  new Song({
    videoId: SongId.make("taylor12345"),
    title: "Love Story (Taylor's Version)",
    artists: [{ name: "Taylor Swift", id: "UCPC0L1d253x-KuMNwa05TpA" }],
    album: { name: "Fearless (Taylor's Version)" },
    durationSeconds: 235
  })
]

const TestLayer = ApiHandlers.pipe(
  Layer.provide(Catalog.makeMemoryLayer(TestSongs)),
  Layer.provideMerge(HttpServer.layerServices)
)

layer(TestLayer)("Karaoke API", (it) => {
  it.effect("reports healthy", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      yield* client.health()
    })
  )

  it.effect("lists seed songs on empty search and fetches songs by videoId", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const songs = yield* client.songs.list({ query: {} })
      assert.isAtLeast(songs.length, SEED_SONGS.length)

      const bohemian = songs.find((song) => song.videoId === SongId.make("BSTsnWoslP4"))
      assert.isDefined(bohemian)
      assert.strictEqual(bohemian.title, "Bohemian Rhapsody")
      assert.strictEqual(bohemian.artists[0]?.name, "Queen")

      const fetched = yield* client.songs.getById({ params: { id: bohemian.videoId } })
      assert.deepStrictEqual(fetched, bohemian)
    })
  )

  it.effect("searches songs, drops karaoke versions unless asked, and keeps Taylor's Version", () =>
    Effect.gen(function* () {
      const client = yield* makeClient

      const found = yield* client.songs.list({ query: { search: "bohemian rhapsody" } })
      assert.deepStrictEqual(
        found.map((song) => song.videoId),
        [SongId.make("BSTsnWoslP4")]
      )

      const explicitlyAsked = yield* client.songs.list({ query: { search: "bohemian rhapsody karaoke" } })
      assert.deepStrictEqual(
        explicitlyAsked.map((song) => song.videoId),
        [SongId.make("karaoke1234")]
      )

      const taylor = yield* client.songs.list({ query: { search: "love story" } })
      assert.deepStrictEqual(
        taylor.map((song) => song.videoId),
        [SongId.make("taylor12345")]
      )
    })
  )

  it.effect("returns search suggestions without colliding with /songs/:id", () =>
    Effect.gen(function* () {
      const client = yield* makeClient

      const suggestions = yield* client.songs.suggestions({ query: { q: "boh" } })
      assert.deepStrictEqual(suggestions, ["Bohemian Rhapsody"])

      const empty = yield* client.songs.suggestions({ query: { q: "" } })
      assert.deepStrictEqual(empty, [])

      const omitted = yield* client.songs.suggestions({ query: {} })
      assert.deepStrictEqual(omitted, [])
    })
  )

  it.effect("returns SongNotFound for an unknown videoId", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const error = yield* client.songs.getById({ params: { id: SongId.make("missing") } }).pipe(Effect.flip)
      assert.strictEqual(error._tag, "SongNotFound")
    })
  )

  it.effect("queues singers in order and pops them first-in first-out", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const [first, second] = yield* client.songs.list({ query: {} })
      assert.isDefined(first)
      assert.isDefined(second)

      yield* client.queue.enqueue({ payload: { singer: "Jed", songId: first.videoId } })
      yield* client.queue.enqueue({ payload: { singer: "Josh", songId: second.videoId } })

      const next = yield* client.queue.next()
      assert.strictEqual(next.singer, "Jed")
      assert.strictEqual(next.song.videoId, first.videoId)

      const remaining = yield* client.queue.list()
      assert.deepStrictEqual(
        remaining.map((e) => e.singer),
        ["Josh"]
      )

      const last = remaining[0]
      assert.isDefined(last)
      yield* client.queue.remove({ params: { id: last.id } })
      const error = yield* client.queue.next().pipe(Effect.flip)
      assert.strictEqual(error._tag, "QueueEmpty")
    })
  )

  it.effect("rejects queueing an unknown song and removing an unknown entry", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const enqueueError = yield* client.queue
        .enqueue({ payload: { singer: "Jed", songId: SongId.make("missing") } })
        .pipe(Effect.flip)
      assert.strictEqual(enqueueError._tag, "SongNotFound")

      const removeError = yield* client.queue.remove({ params: { id: QueueEntryId.make("missing") } }).pipe(Effect.flip)
      assert.strictEqual(removeError._tag, "QueueEntryNotFound")
    })
  )

  it.effect("streams the whole queue on connect and after every change", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const [song] = yield* client.songs.list({ query: {} })
      assert.isDefined(song)
      yield* client.queue.enqueue({ payload: { singer: "Jed", songId: song.videoId } })

      // Read events one at a time, so each change happens after the stream is open.
      const events = yield* client.queue.events()
      const received = yield* Queue.unbounded<ReadonlyArray<string>>()
      yield* events.pipe(
        Stream.runForEach((state) =>
          Queue.offer(
            received,
            state.entries.map((e) => e.singer)
          )
        ),
        Effect.forkScoped
      )
      const nextEvent = Queue.take(received)

      assert.deepStrictEqual(yield* nextEvent, ["Jed"])
      yield* client.queue.enqueue({ payload: { singer: "Josh", songId: song.videoId } })
      assert.deepStrictEqual(yield* nextEvent, ["Jed", "Josh"])
      yield* client.queue.next()
      assert.deepStrictEqual(yield* nextEvent, ["Josh"])
      const [josh] = yield* client.queue.list()
      assert.isDefined(josh)
      yield* client.queue.remove({ params: { id: josh.id } })
      assert.deepStrictEqual(yield* nextEvent, [])
    })
  )

  it.effect("doesn't emit for failed changes", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      const events = yield* client.queue.events()
      const received = yield* Queue.unbounded<number>()
      yield* events.pipe(
        Stream.runForEach((state) => Queue.offer(received, state.entries.length)),
        Effect.forkScoped
      )
      assert.strictEqual(yield* Queue.take(received), 0)

      yield* client.queue.next().pipe(Effect.flip)
      yield* client.queue.remove({ params: { id: QueueEntryId.make("missing") } }).pipe(Effect.flip)
      const [song] = yield* client.songs.list({ query: {} })
      assert.isDefined(song)
      yield* client.queue.enqueue({ payload: { singer: "Jed", songId: song.videoId } })
      // The next event is the enqueue: the failures sent nothing.
      assert.strictEqual(yield* Queue.take(received), 1)
    })
  )
})

const FailingCatalogLayer = Layer.succeed(
  Catalog,
  Catalog.of({
    search: () => Effect.fail(new CatalogUnavailable({ message: "upstream down" })),
    suggestions: () => Effect.fail(new CatalogUnavailable({ message: "upstream down" })),
    getById: () => Effect.fail(new CatalogUnavailable({ message: "upstream down" })),
    songToSing: () => Effect.fail(new CatalogUnavailable({ message: "upstream down" }))
  })
)

const FailingTestLayer = ApiHandlers.pipe(
  Layer.provide(FailingCatalogLayer),
  Layer.provideMerge(HttpServer.layerServices)
)

layer(FailingTestLayer)("Karaoke API upstream errors", (it) => {
  it.effect("propagates CatalogUnavailable from search, suggestions, getById, and enqueue", () =>
    Effect.gen(function* () {
      const client = yield* makeClient

      const searchErr = yield* client.songs.list({ query: { search: "queen" } }).pipe(Effect.flip)
      assert.strictEqual(searchErr._tag, "CatalogUnavailable")

      const suggestErr = yield* client.songs.suggestions({ query: { q: "queen" } }).pipe(Effect.flip)
      assert.strictEqual(suggestErr._tag, "CatalogUnavailable")

      const getErr = yield* client.songs.getById({ params: { id: SongId.make("BSTsnWoslP4") } }).pipe(Effect.flip)
      assert.strictEqual(getErr._tag, "CatalogUnavailable")

      const enqueueErr = yield* client.queue
        .enqueue({ payload: { singer: "Jed", songId: SongId.make("BSTsnWoslP4") } })
        .pipe(Effect.flip)
      assert.strictEqual(enqueueErr._tag, "CatalogUnavailable")
    })
  )
})

// A catalog that knows one music video and its audio track, as YouTube Music
// does for Queen's "Bohemian Rhapsody".
const musicVideo = new Song({
  videoId: SongId.make("fJ9rUzIMcZQ"),
  title: "Bohemian Rhapsody (Digital Remaster)",
  artists: [{ name: "Queen" }],
  durationSeconds: 360
})
const [audioTrack] = SEED_SONGS

const MusicVideoCatalogLayer = Layer.effect(
  Catalog,
  Effect.gen(function* () {
    const memory = yield* Catalog
    return Catalog.of({
      ...memory,
      songToSing: (id) =>
        id === musicVideo.videoId && audioTrack !== undefined ? Effect.succeed(audioTrack) : memory.songToSing(id)
    })
  })
).pipe(Layer.provide(Catalog.makeMemoryLayer([...SEED_SONGS, musicVideo])))

const MusicVideoTestLayer = ApiHandlers.pipe(
  Layer.provide(MusicVideoCatalogLayer),
  Layer.provideMerge(HttpServer.layerServices)
)

layer(MusicVideoTestLayer)("Karaoke API with music videos", (it) => {
  it.effect("queues a music video as its audio track, which the lyrics are timed to", () =>
    Effect.gen(function* () {
      const client = yield* makeClient
      assert.deepStrictEqual(yield* client.songs.getById({ params: { id: musicVideo.videoId } }), musicVideo)

      const entry = yield* client.queue.enqueue({ payload: { singer: "Jed", songId: musicVideo.videoId } })
      assert.strictEqual(entry.song.videoId, SongId.make("BSTsnWoslP4"))
      assert.strictEqual(entry.song.durationSeconds, 355)

      const queued = yield* client.queue.list()
      assert.deepStrictEqual(
        queued.map((queuedEntry) => queuedEntry.song.videoId),
        [SongId.make("BSTsnWoslP4")]
      )
    })
  )
})

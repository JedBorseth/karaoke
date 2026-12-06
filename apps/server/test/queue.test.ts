import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { type QueueEntry, QueueEntryId, Song, SongId } from "@karaoke/api"
import { ConfigProvider, DateTime, Effect, Exit, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import { Catalog } from "../src/catalog/index.ts"
import { DATABASE_FILE, Database, openDatabase, userVersion } from "../src/db/Database.ts"
import { MIGRATIONS, type Migration } from "../src/db/migrations.ts"
import { Queue, type SungSong } from "../src/Queue.ts"

const Songs: ReadonlyArray<Song> = [
  new Song({
    videoId: SongId.make("fJ9rUzIMcZQ"),
    title: "Bohemian Rhapsody",
    artists: [{ name: "Queen", id: "UCiMhD4jzUqG-IgPzUmmytRQ" }],
    album: { name: "A Night at the Opera" },
    durationSeconds: 355,
    artworkUrl: "https://example.com/art.jpg"
  }),
  new Song({ videoId: SongId.make("FTQbiNvZqaY"), title: "Africa", artists: [{ name: "Toto" }] }),
  new Song({ videoId: SongId.make("YQHsXMglC9A"), title: "Hello", artists: [{ name: "Adele" }], durationSeconds: 295 })
]
const bohemian = SongId.make("fJ9rUzIMcZQ")
const africa = SongId.make("FTQbiNvZqaY")
const hello = SongId.make("YQHsXMglC9A")

const TestCatalog = Catalog.makeMemoryLayer(Songs)

/** A temp directory removed with the test's scope. */
const tempDir = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "karaoke-db-"))),
  (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true }))
)

const tableNames = (db: DatabaseSync) =>
  Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ name: Schema.String })))(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
  ).map((row) => row.name)

/** An entry's fields as plain data, so two reads of it compare equal. */
const plain = (entry: QueueEntry) => ({
  id: entry.id,
  singer: entry.singer,
  song: entry.song,
  queuedAt: DateTime.toEpochMillis(entry.queuedAt),
  keyShift: entry.keyShift
})
const plainSung = (sung: SungSong) => ({ ...plain(sung.entry), sungAt: DateTime.toEpochMillis(sung.sungAt) })

describe("Database migrations", () => {
  it.effect("a new database runs every migration and has the queue tables", () =>
    Effect.gen(function* () {
      const { connection } = yield* openDatabase(":memory:")
      assert.strictEqual(userVersion(connection), MIGRATIONS.length)
      assert.includeMembers(tableNames(connection), ["queue_entries", "queue_singers", "queue_sung"])
    })
  )

  it.effect("runs only the migrations a database has not run, in order", () =>
    Effect.gen(function* () {
      const file = join(yield* tempDir, "test.sqlite")
      const first: ReadonlyArray<Migration> = [{ name: "a", sql: "CREATE TABLE a (x INTEGER) STRICT" }]
      const both: ReadonlyArray<Migration> = [
        ...first,
        { name: "b", sql: "CREATE TABLE b (y INTEGER) STRICT; INSERT INTO a VALUES (1)" }
      ]

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { connection } = yield* openDatabase(file, first)
          assert.strictEqual(userVersion(connection), 1)
          assert.deepStrictEqual(tableNames(connection), ["a"])
        })
      )
      // Re-running migration "a" would fail: the table exists.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { connection } = yield* openDatabase(file, both)
          assert.strictEqual(userVersion(connection), 2)
          assert.deepStrictEqual(tableNames(connection), ["a", "b"])
          assert.deepStrictEqual(connection.prepare("SELECT x FROM a").all(), [{ x: 1 }])
        })
      )
    })
  )

  it.effect("a failing migration rolls back and leaves the version where it was", () =>
    Effect.gen(function* () {
      const file = join(yield* tempDir, "test.sqlite")
      const broken: ReadonlyArray<Migration> = [
        { name: "ok", sql: "CREATE TABLE a (x INTEGER) STRICT" },
        { name: "broken", sql: "CREATE TABLE b (y INTEGER) STRICT; NOT SQL" }
      ]
      const exit = yield* Effect.scoped(openDatabase(file, broken)).pipe(Effect.exit)
      assert.isTrue(Exit.isFailure(exit))

      const db = new DatabaseSync(file)
      try {
        assert.strictEqual(userVersion(db), 1)
        assert.deepStrictEqual(tableNames(db), ["a"])
      } finally {
        db.close()
      }
    })
  )

  it.effect("refuses a database from a newer server", () =>
    Effect.gen(function* () {
      const file = join(yield* tempDir, "test.sqlite")
      const db = new DatabaseSync(file)
      db.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`)
      db.close()
      const exit = yield* Effect.scoped(openDatabase(file)).pipe(Effect.exit)
      assert.isTrue(Exit.isFailure(exit))
    })
  )

  it.effect("Database.layer opens karaoke.sqlite in KARAOKE_DATA_DIR, in WAL mode", () =>
    Effect.gen(function* () {
      const dir = join(yield* tempDir, "nested", "data")
      const env = ConfigProvider.layer(ConfigProvider.fromEnv({ env: { KARAOKE_DATA_DIR: dir } }))
      yield* Effect.gen(function* () {
        const { connection } = yield* Database
        assert.strictEqual(connection.location(), join(dir, DATABASE_FILE))
        assert.deepStrictEqual(connection.prepare("PRAGMA journal_mode").get(), { journal_mode: "wal" })
      }).pipe(Effect.provide(Database.layer.pipe(Layer.provide(env), Layer.provide(NodeServices.layer))))
    })
  )
})

const queueLayers = {
  memory: Queue.layerMemory.pipe(Layer.provide(TestCatalog)),
  sqlite: Queue.layerSqlite.pipe(Layer.provide(TestCatalog), Layer.provide(Database.layerMemory))
}

for (const [name, layer] of Object.entries(queueLayers)) {
  describe(`Queue (${name})`, () => {
    it.effect("enqueues, removes and pops in order, and remembers singers and sung songs", () =>
      Effect.gen(function* () {
        const queue = yield* Queue
        const a = yield* queue.enqueue({ singer: "Ana", songId: bohemian })
        yield* TestClock.adjust("1 second")
        const b = yield* queue.enqueue({ singer: "Ben", songId: africa })
        yield* TestClock.adjust("1 second")
        const c = yield* queue.enqueue({ singer: "Ana", songId: hello })
        assert.deepStrictEqual((yield* queue.list).map(plain), [a, b, c].map(plain))

        yield* queue.remove(b.id)
        yield* TestClock.adjust("1 second")
        const popped = yield* queue.next
        assert.deepStrictEqual(plain(popped), plain(a))
        assert.deepStrictEqual((yield* queue.list).map(plain), [plain(c)])

        assert.deepStrictEqual(yield* queue.singers, ["Ana", "Ben"])
        assert.deepStrictEqual((yield* queue.recentlySung).map(plainSung), [{ ...plain(a), sungAt: 3000 }])

        const missing = yield* queue.remove(b.id).pipe(Effect.flip)
        assert.strictEqual(missing._tag, "QueueEntryNotFound")
        yield* queue.next
        const empty = yield* queue.next.pipe(Effect.flip)
        assert.strictEqual(empty._tag, "QueueEmpty")
        assert.deepStrictEqual(
          (yield* queue.recentlySung).map((sung) => sung.entry.id),
          [c.id, a.id]
        )
      }).pipe(Effect.provide(layer))
    )

    it.effect("reorders entries and sings one from anywhere in the queue", () =>
      Effect.gen(function* () {
        const queue = yield* Queue
        const a = yield* queue.enqueue({ singer: "Ana", songId: bohemian })
        const b = yield* queue.enqueue({ singer: "Ben", songId: africa })
        const c = yield* queue.enqueue({ singer: "Cy", songId: hello })
        const ids = Effect.map(queue.list, (entries) => entries.map((entry) => entry.id))

        yield* queue.move(c.id, a.id)
        assert.deepStrictEqual(yield* ids, [c.id, a.id, b.id])
        yield* queue.move(c.id, null)
        assert.deepStrictEqual(yield* ids, [a.id, b.id, c.id])
        const missing = yield* queue.move(c.id, QueueEntryId.make("nope")).pipe(Effect.flip)
        assert.strictEqual(missing._tag, "QueueEntryNotFound")

        yield* TestClock.adjust("1 second")
        yield* queue.sing(b.id)
        assert.deepStrictEqual(yield* ids, [a.id, c.id])
        assert.deepStrictEqual((yield* queue.recentlySung).map(plainSung), [{ ...plain(b), sungAt: 1000 }])
        assert.strictEqual((yield* queue.sing(b.id).pipe(Effect.flip))._tag, "QueueEntryNotFound")
      }).pipe(Effect.provide(layer))
    )

    it.effect("keeps each entry's key, and changes it", () =>
      Effect.gen(function* () {
        const queue = yield* Queue
        const a = yield* queue.enqueue({ singer: "Ana", songId: bohemian, keyShift: -3 })
        const b = yield* queue.enqueue({ singer: "Ben", songId: africa })
        assert.strictEqual(a.keyShift, -3)
        assert.strictEqual(b.keyShift, 0)

        const changed = yield* queue.setKey(b.id, 2)
        assert.strictEqual(changed.keyShift, 2)
        assert.strictEqual(changed.id, b.id)
        assert.deepStrictEqual(
          (yield* queue.list).map((entry) => entry.keyShift),
          [-3, 2]
        )
        const missing = yield* queue.setKey(QueueEntryId.make("nope"), 1).pipe(Effect.flip)
        assert.strictEqual(missing._tag, "QueueEntryNotFound")

        yield* queue.next
        assert.strictEqual((yield* queue.recentlySung)[0]?.entry.keyShift, -3)
      }).pipe(Effect.provide(layer))
    )
  })
}

describe("Queue (sqlite file)", () => {
  it.effect("keeps a new order across a restart", () =>
    Effect.gen(function* () {
      const file = join(yield* tempDir, DATABASE_FILE)
      const open = () => Queue.layerSqlite.pipe(Layer.provide(TestCatalog), Layer.provide(Database.layerFile(file)))
      const order = yield* Effect.gen(function* () {
        const queue = yield* Queue
        const a = yield* queue.enqueue({ singer: "Ana", songId: bohemian })
        const b = yield* queue.enqueue({ singer: "Ben", songId: africa })
        const c = yield* queue.enqueue({ singer: "Cy", songId: hello })
        yield* queue.move(c.id, a.id)
        yield* queue.move(a.id, null)
        return [c.id, b.id, a.id]
      }).pipe(Effect.provide(open()))

      yield* Effect.gen(function* () {
        const queue = yield* Queue
        assert.deepStrictEqual(
          (yield* queue.list).map((entry) => entry.id),
          order
        )
        // New entries still go last.
        const added = yield* queue.enqueue({ singer: "Di", songId: bohemian })
        assert.deepStrictEqual((yield* queue.list).at(-1)?.id, added.id)
      }).pipe(Effect.provide(open()))
    })
  )

  it.effect("survives a restart: the queue, singers and sung songs come back", () =>
    Effect.gen(function* () {
      const file = join(yield* tempDir, DATABASE_FILE)
      const open = () => Queue.layerSqlite.pipe(Layer.provide(TestCatalog), Layer.provide(Database.layerFile(file)))

      const before = yield* Effect.gen(function* () {
        const queue = yield* Queue
        const first = yield* queue.enqueue({ singer: "Ana", songId: bohemian, keyShift: 4 })
        yield* TestClock.adjust("1 minute")
        const ben = yield* queue.enqueue({ singer: "Ben", songId: africa })
        yield* queue.setKey(ben.id, -6)
        yield* queue.enqueue({ singer: "Cy", songId: hello })
        yield* queue.next
        return {
          first,
          list: (yield* queue.list).map(plain),
          singers: yield* queue.singers,
          sung: (yield* queue.recentlySung).map(plainSung)
        }
      }).pipe(Effect.provide(open()))

      assert.strictEqual(before.list.length, 2)
      assert.deepStrictEqual(before.sung, [{ ...plain(before.first), sungAt: 60_000 }])

      yield* Effect.gen(function* () {
        const queue = yield* Queue
        assert.deepStrictEqual((yield* queue.list).map(plain), before.list)
        assert.deepStrictEqual(yield* queue.singers, before.singers)
        assert.deepStrictEqual((yield* queue.recentlySung).map(plainSung), before.sung)
        // The full song, optional fields and all, comes back as a `Song`.
        assert.instanceOf((yield* queue.recentlySung)[0]?.entry.song, Song)
        assert.deepStrictEqual((yield* queue.recentlySung)[0]?.entry.song, Songs[0])

        // New entries go after the restored ones.
        const added = yield* queue.enqueue({ singer: "Di", songId: bohemian })
        assert.deepStrictEqual(
          (yield* queue.list).map((entry) => entry.id),
          [...before.list.map((entry) => entry.id), added.id]
        )
      }).pipe(Effect.provide(open()))
    })
  )

  it.effect("skips a row that no longer decodes instead of failing to start", () =>
    Effect.gen(function* () {
      const file = join(yield* tempDir, DATABASE_FILE)
      const open = () => Queue.layerSqlite.pipe(Layer.provide(TestCatalog), Layer.provide(Database.layerFile(file)))
      const kept = yield* Effect.gen(function* () {
        const queue = yield* Queue
        return yield* queue.enqueue({ singer: "Ana", songId: africa })
      }).pipe(Effect.provide(open()))

      const db = new DatabaseSync(file)
      db.prepare("INSERT INTO queue_entries (id, position, singer, song, queued_at) VALUES (?, ?, ?, ?, ?)").run(
        "broken",
        99,
        "Ben",
        "{not json",
        0
      )
      db.close()

      yield* Effect.gen(function* () {
        const queue = yield* Queue
        assert.deepStrictEqual((yield* queue.list).map(plain), [plain(kept)])
      }).pipe(Effect.provide(open()))
    })
  )

  it.effect("brings back an entry queued before key changes in the song's own key", () =>
    Effect.gen(function* () {
      const file = join(yield* tempDir, DATABASE_FILE)
      const first = MIGRATIONS[0]
      const song = Songs[1]
      if (first === undefined || song === undefined) return yield* Effect.die("Missing fixtures")
      // A database as the first release left it.
      const db = new DatabaseSync(file)
      db.exec(first.sql)
      db.exec("PRAGMA user_version = 1")
      db.prepare("INSERT INTO queue_entries (id, position, singer, song, queued_at) VALUES (?, ?, ?, ?, ?)").run(
        "old",
        1,
        "Ana",
        Schema.encodeSync(Schema.fromJsonString(Schema.toCodecJson(Song)))(song),
        0
      )
      db.close()

      yield* Effect.gen(function* () {
        const queue = yield* Queue
        assert.deepStrictEqual(
          (yield* queue.list).map((entry) => [entry.id, entry.keyShift]),
          [["old", 0]]
        )
      }).pipe(
        Effect.provide(Queue.layerSqlite.pipe(Layer.provide(TestCatalog), Layer.provide(Database.layerFile(file))))
      )
    })
  )
})

import type { CatalogUnavailable, SongNotFound } from "@karaoke/api"
import { type Enqueue, QueueEmpty, QueueEntry, QueueEntryId, QueueEntryNotFound, Song } from "@karaoke/api"
import { Array as Arr, Context, DateTime, Effect, Layer, type Option, Schema, Stream, SubscriptionRef } from "effect"
import { Catalog } from "./catalog/index.ts"
import { Database } from "./db/Database.ts"

/** A queue entry that was sung: popped off the front of the queue by `next`. */
export interface SungSong {
  readonly entry: QueueEntry
  readonly sungAt: DateTime.Utc
}

/** How many sung songs `recentlySung` returns. */
export const RECENTLY_SUNG_LIMIT = 50

export class Queue extends Context.Service<
  Queue,
  {
    list: Effect.Effect<ReadonlyArray<QueueEntry>>
    /** The whole queue after every change. Subscribers get changes made after they subscribe. */
    changes: Stream.Stream<ReadonlyArray<QueueEntry>>
    /** The current queue, then the whole queue again after every change. */
    watch: Stream.Stream<ReadonlyArray<QueueEntry>>
    enqueue(input: Enqueue): Effect.Effect<QueueEntry, SongNotFound | CatalogUnavailable>
    /** Pop the next singer off the front of the queue. It is then sung. */
    next: Effect.Effect<QueueEntry, QueueEmpty>
    remove(id: QueueEntryId): Effect.Effect<void, QueueEntryNotFound>
    /** Everyone who has queued a song, most recent first. */
    singers: Effect.Effect<ReadonlyArray<string>>
    /** The last `RECENTLY_SUNG_LIMIT` songs sung, most recent first. */
    recentlySung: Effect.Effect<ReadonlyArray<SungSong>>
  }
>()("karaoke/Queue") {
  /** In-memory, single-room queue, gone on restart. For tests. */
  static readonly layerMemory = Layer.effect(
    Queue,
    Effect.suspend(() => makeQueue(memoryStore()))
  )

  /** Single-room queue kept in the `Database`, so it survives a restart. */
  static readonly layerSqlite = Layer.effect(
    Queue,
    Effect.gen(function* () {
      const database = yield* Database
      return yield* makeQueue(sqliteStore(database))
    })
  )
}

/**
 * Where the queue is kept. `Queue` calls the writes while it holds the queue's
 * lock, after checking they are valid, so a store only records them.
 */
export interface QueueStore {
  readonly load: Effect.Effect<ReadonlyArray<QueueEntry>>
  readonly add: (entry: QueueEntry) => Effect.Effect<void>
  /** Takes the entry off the queue and records it as sung. */
  readonly sing: (entry: QueueEntry, sungAt: DateTime.Utc) => Effect.Effect<void>
  readonly remove: (id: QueueEntryId) => Effect.Effect<void>
  readonly singers: Effect.Effect<ReadonlyArray<string>>
  readonly recentlySung: Effect.Effect<ReadonlyArray<SungSong>>
}

/** A queue over a store; needs `Catalog` to look up enqueued songs. */
export const makeQueue = Effect.fnUntraced(function* (store: QueueStore) {
  const catalog = yield* Catalog
  const entries = yield* SubscriptionRef.make<ReadonlyArray<QueueEntry>>(yield* store.load)

  return Queue.of({
    list: SubscriptionRef.get(entries),
    // `SubscriptionRef.changes` reads the current value and subscribes in
    // one step, so no change slips between the two.
    changes: SubscriptionRef.changes(entries).pipe(Stream.drop(1)),
    watch: SubscriptionRef.changes(entries),
    enqueue: Effect.fn("Queue.enqueue")(function* (input) {
      const song = yield* catalog.getById(input.songId)
      const entry = new QueueEntry({
        id: QueueEntryId.make(crypto.randomUUID()),
        singer: input.singer,
        song,
        queuedAt: yield* DateTime.now
      })
      return yield* SubscriptionRef.modifyEffect(entries, (current) =>
        store.add(entry).pipe(Effect.as([entry, [...current, entry]] as const))
      )
    }),
    next: SubscriptionRef.modifyEffect(entries, ([head, ...rest]) =>
      head === undefined
        ? Effect.fail(new QueueEmpty())
        : DateTime.now.pipe(
            Effect.flatMap((sungAt) => store.sing(head, sungAt)),
            Effect.as([head, rest] as const)
          )
    ),
    remove: (id) =>
      SubscriptionRef.modifyEffect(entries, (current) =>
        current.some((e) => e.id === id)
          ? store.remove(id).pipe(Effect.as([undefined, current.filter((e) => e.id !== id)] as const))
          : Effect.fail(new QueueEntryNotFound({ id }))
      ),
    singers: store.singers,
    recentlySung: store.recentlySung
  })
})

/** Keeps singers and sung songs in memory; the queue itself lives in `Queue`'s ref. */
export const memoryStore = (): QueueStore => {
  // name -> when they last queued; a Map keeps insertion order, so re-adding moves a name last.
  const singers = new Map<string, number>()
  const sung: Array<SungSong> = []
  return {
    load: Effect.succeed([]),
    add: (entry) =>
      Effect.sync(() => {
        singers.delete(entry.singer)
        singers.set(entry.singer, DateTime.toEpochMillis(entry.queuedAt))
      }),
    sing: (entry, sungAt) =>
      Effect.sync(() => {
        sung.push({ entry, sungAt })
      }),
    remove: () => Effect.void,
    singers: Effect.sync(() => Arr.reverse(Array.from(singers.keys()))),
    recentlySung: Effect.sync(() => Arr.reverse(sung).slice(0, RECENTLY_SUNG_LIMIT))
  }
}

const SongJson = Schema.fromJsonString(Schema.toCodecJson(Song))
const encodeSong = Schema.encodeSync(SongJson)

const EntryRow = Schema.Struct({
  id: QueueEntryId,
  singer: Schema.String,
  song: SongJson,
  queued_at: Schema.DateTimeUtcFromMillis
})
const decodeEntryRow = Schema.decodeUnknownOption(EntryRow)

const SungRow = Schema.Struct({
  entry_id: QueueEntryId,
  singer: Schema.String,
  song: SongJson,
  queued_at: Schema.DateTimeUtcFromMillis,
  sung_at: Schema.DateTimeUtcFromMillis
})
const decodeSungRow = Schema.decodeUnknownOption(SungRow)

const SingerRow = Schema.Struct({ name: Schema.String })
const decodeSingerRow = Schema.decodeUnknownOption(SingerRow)

/**
 * Decodes rows, dropping (and logging) any that no longer fit the schema,
 * such as a song saved before `Song` changed shape.
 */
const decodeRows = <A>(table: string, rows: ReadonlyArray<unknown>, decode: (row: unknown) => Option.Option<A>) =>
  Effect.gen(function* () {
    const decoded = Arr.getSomes(rows.map(decode))
    if (decoded.length < rows.length) {
      yield* Effect.logWarning(`Skipped ${rows.length - decoded.length} unreadable row(s) in ${table}`)
    }
    return decoded
  })

/** Keeps the queue, singers and sung songs in the `queue_*` tables (see db/migrations.ts). */
export const sqliteStore = ({ connection: db, transaction }: Database["Service"]): QueueStore => {
  const selectEntries = db.prepare("SELECT id, singer, song, queued_at FROM queue_entries ORDER BY position")
  const insertEntry = db.prepare(
    `INSERT INTO queue_entries (id, position, singer, song, queued_at)
     VALUES (?, (SELECT COALESCE(MAX(position), 0) + 1 FROM queue_entries), ?, ?, ?)`
  )
  const upsertSinger = db.prepare(
    `INSERT INTO queue_singers (name, first_queued_at, last_queued_at) VALUES (?, ?, ?)
     ON CONFLICT (name) DO UPDATE SET last_queued_at = excluded.last_queued_at`
  )
  const deleteEntry = db.prepare("DELETE FROM queue_entries WHERE id = ?")
  const insertSung = db.prepare(
    "INSERT INTO queue_sung (entry_id, singer, song, queued_at, sung_at) VALUES (?, ?, ?, ?, ?)"
  )
  const selectSingers = db.prepare("SELECT name FROM queue_singers ORDER BY last_queued_at DESC, rowid DESC")
  const selectSung = db.prepare(
    "SELECT entry_id, singer, song, queued_at, sung_at FROM queue_sung ORDER BY seq DESC LIMIT ?"
  )

  return {
    load: Effect.sync(() => selectEntries.all()).pipe(
      Effect.flatMap((rows) => decodeRows("queue_entries", rows, decodeEntryRow)),
      Effect.map(
        Arr.map((row) => new QueueEntry({ id: row.id, singer: row.singer, song: row.song, queuedAt: row.queued_at }))
      )
    ),
    add: (entry) =>
      Effect.sync(() => {
        const queuedAt = DateTime.toEpochMillis(entry.queuedAt)
        transaction(() => {
          insertEntry.run(entry.id, entry.singer, encodeSong(entry.song), queuedAt)
          upsertSinger.run(entry.singer, queuedAt, queuedAt)
        })
      }),
    sing: (entry, sungAt) =>
      Effect.sync(() => {
        transaction(() => {
          deleteEntry.run(entry.id)
          insertSung.run(
            entry.id,
            entry.singer,
            encodeSong(entry.song),
            DateTime.toEpochMillis(entry.queuedAt),
            DateTime.toEpochMillis(sungAt)
          )
        })
      }),
    remove: (id) =>
      Effect.sync(() => {
        deleteEntry.run(id)
      }),
    singers: Effect.sync(() => selectSingers.all()).pipe(
      Effect.flatMap((rows) => decodeRows("queue_singers", rows, decodeSingerRow)),
      Effect.map(Arr.map((row) => row.name))
    ),
    recentlySung: Effect.sync(() => selectSung.all(RECENTLY_SUNG_LIMIT)).pipe(
      Effect.flatMap((rows) => decodeRows("queue_sung", rows, decodeSungRow)),
      Effect.map(
        Arr.map((row) => ({
          entry: new QueueEntry({ id: row.entry_id, singer: row.singer, song: row.song, queuedAt: row.queued_at }),
          sungAt: row.sung_at
        }))
      )
    )
  }
}

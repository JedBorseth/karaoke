import type { CatalogUnavailable, SongNotFound } from "@karaoke/api"
import { type Enqueue, KeyShift, QueueEmpty, QueueEntry, QueueEntryId, QueueEntryNotFound, Song } from "@karaoke/api"
import { Array as Arr, Context, DateTime, Effect, Layer, Option, Result, Schema, Stream, SubscriptionRef } from "effect"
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
    /** Take an entry off the queue, wherever it is, as sung. */
    sing(id: QueueEntryId): Effect.Effect<void, QueueEntryNotFound>
    remove(id: QueueEntryId): Effect.Effect<void, QueueEntryNotFound>
    /**
     * Move an entry to just before `before`, or to the end when `before` is
     * null. Moving an entry before itself, or to where it already is, changes nothing.
     */
    move(id: QueueEntryId, before: QueueEntryId | null): Effect.Effect<void, QueueEntryNotFound>
    /** Change the key an entry's song is sung in; answers the entry after. */
    setKey(id: QueueEntryId, keyShift: KeyShift): Effect.Effect<QueueEntry, QueueEntryNotFound>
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
  /** Puts the queue in this order (the same entries, reordered). */
  readonly reorder: (entries: ReadonlyArray<QueueEntry>) => Effect.Effect<void>
  readonly setKey: (id: QueueEntryId, keyShift: KeyShift) => Effect.Effect<void>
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
      // A music video is queued as its audio track, which the lyrics are timed to.
      const song = yield* catalog.songToSing(input.songId)
      const entry = new QueueEntry({
        id: QueueEntryId.make(crypto.randomUUID()),
        singer: input.singer,
        song,
        queuedAt: yield* DateTime.now,
        keyShift: input.keyShift ?? 0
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
    sing: (id) =>
      SubscriptionRef.modifyEffect(entries, (current) => {
        const entry = current.find((e) => e.id === id)
        return entry === undefined
          ? Effect.fail(new QueueEntryNotFound({ id }))
          : DateTime.now.pipe(
              Effect.flatMap((sungAt) => store.sing(entry, sungAt)),
              Effect.as([undefined, current.filter((e) => e.id !== id)] as const)
            )
      }),
    remove: (id) =>
      SubscriptionRef.modifyEffect(entries, (current) =>
        current.some((e) => e.id === id)
          ? store.remove(id).pipe(Effect.as([undefined, current.filter((e) => e.id !== id)] as const))
          : Effect.fail(new QueueEntryNotFound({ id }))
      ),
    move: (id, before) =>
      SubscriptionRef.modifySomeEffect(entries, (current) =>
        Result.match(moveEntry(current, id, before), {
          onFailure: Effect.fail,
          onSuccess: Option.match({
            onNone: () => Effect.succeed([undefined, Option.none()] as const),
            onSome: (moved) => store.reorder(moved).pipe(Effect.as([undefined, Option.some(moved)] as const))
          })
        })
      ),
    setKey: (id, keyShift) =>
      SubscriptionRef.modifyEffect(entries, (current) => {
        const entry = current.find((e) => e.id === id)
        if (entry === undefined) return Effect.fail(new QueueEntryNotFound({ id }))
        if (entry.keyShift === keyShift) return Effect.succeed([entry, current] as const)
        const changed = new QueueEntry({ ...entry, keyShift })
        return store
          .setKey(id, keyShift)
          .pipe(Effect.as([changed, current.map((e) => (e.id === id ? changed : e))] as const))
      }),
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
    reorder: () => Effect.void,
    setKey: () => Effect.void,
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
  queued_at: Schema.DateTimeUtcFromMillis,
  key_shift: KeyShift
})
const decodeEntryRow = Schema.decodeUnknownOption(EntryRow)

const SungRow = Schema.Struct({
  entry_id: QueueEntryId,
  singer: Schema.String,
  song: SongJson,
  queued_at: Schema.DateTimeUtcFromMillis,
  sung_at: Schema.DateTimeUtcFromMillis,
  key_shift: KeyShift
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
  const selectEntries = db.prepare("SELECT id, singer, song, queued_at, key_shift FROM queue_entries ORDER BY position")
  const insertEntry = db.prepare(
    `INSERT INTO queue_entries (id, position, singer, song, queued_at, key_shift)
     VALUES (?, (SELECT COALESCE(MAX(position), 0) + 1 FROM queue_entries), ?, ?, ?, ?)`
  )
  const updateKey = db.prepare("UPDATE queue_entries SET key_shift = ? WHERE id = ?")
  const upsertSinger = db.prepare(
    `INSERT INTO queue_singers (name, first_queued_at, last_queued_at) VALUES (?, ?, ?)
     ON CONFLICT (name) DO UPDATE SET last_queued_at = excluded.last_queued_at`
  )
  const deleteEntry = db.prepare("DELETE FROM queue_entries WHERE id = ?")
  // `position` is unique: park each entry at its new place negated, then flip them all.
  const parkEntry = db.prepare("UPDATE queue_entries SET position = ? WHERE id = ?")
  const unparkEntries = db.prepare("UPDATE queue_entries SET position = -position WHERE position < 0")
  const insertSung = db.prepare(
    "INSERT INTO queue_sung (entry_id, singer, song, queued_at, sung_at, key_shift) VALUES (?, ?, ?, ?, ?, ?)"
  )
  const selectSingers = db.prepare("SELECT name FROM queue_singers ORDER BY last_queued_at DESC, rowid DESC")
  const selectSung = db.prepare(
    "SELECT entry_id, singer, song, queued_at, sung_at, key_shift FROM queue_sung ORDER BY seq DESC LIMIT ?"
  )

  return {
    load: Effect.sync(() => selectEntries.all()).pipe(
      Effect.flatMap((rows) => decodeRows("queue_entries", rows, decodeEntryRow)),
      Effect.map(
        Arr.map(
          (row) =>
            new QueueEntry({
              id: row.id,
              singer: row.singer,
              song: row.song,
              queuedAt: row.queued_at,
              keyShift: row.key_shift
            })
        )
      )
    ),
    add: (entry) =>
      Effect.sync(() => {
        const queuedAt = DateTime.toEpochMillis(entry.queuedAt)
        transaction(() => {
          insertEntry.run(entry.id, entry.singer, encodeSong(entry.song), queuedAt, entry.keyShift)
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
            DateTime.toEpochMillis(sungAt),
            entry.keyShift
          )
        })
      }),
    remove: (id) =>
      Effect.sync(() => {
        deleteEntry.run(id)
      }),
    reorder: (entries) =>
      Effect.sync(() => {
        transaction(() => {
          for (const [index, entry] of entries.entries()) parkEntry.run(-(index + 1), entry.id)
          unparkEntries.run()
        })
      }),
    setKey: (id, keyShift) =>
      Effect.sync(() => {
        updateKey.run(keyShift, id)
      }),
    singers: Effect.sync(() => selectSingers.all()).pipe(
      Effect.flatMap((rows) => decodeRows("queue_singers", rows, decodeSingerRow)),
      Effect.map(Arr.map((row) => row.name))
    ),
    recentlySung: Effect.sync(() => selectSung.all(RECENTLY_SUNG_LIMIT)).pipe(
      Effect.flatMap((rows) => decodeRows("queue_sung", rows, decodeSungRow)),
      Effect.map(
        Arr.map((row) => ({
          entry: new QueueEntry({
            id: row.entry_id,
            singer: row.singer,
            song: row.song,
            queuedAt: row.queued_at,
            keyShift: row.key_shift
          }),
          sungAt: row.sung_at
        }))
      )
    )
  }
}

/**
 * The queue with `id` moved to just before `before`, or to the end when
 * `before` is null. `None` when that changes nothing.
 */
export const moveEntry = (
  entries: ReadonlyArray<QueueEntry>,
  id: QueueEntryId,
  before: QueueEntryId | null
): Result.Result<Option.Option<ReadonlyArray<QueueEntry>>, QueueEntryNotFound> => {
  const moving = entries.find((entry) => entry.id === id)
  if (moving === undefined) return Result.fail(new QueueEntryNotFound({ id }))
  if (before !== null && !entries.some((entry) => entry.id === before)) {
    return Result.fail(new QueueEntryNotFound({ id: before }))
  }
  const rest = entries.filter((entry) => entry.id !== id)
  const at = before === null ? rest.length : rest.findIndex((entry) => entry.id === before)
  // Moving before itself: `before` is gone from `rest`, so it stays put.
  if (at === -1) return Result.succeed(Option.none())
  const moved = [...rest.slice(0, at), moving, ...rest.slice(at)]
  return Result.succeed(moved.every((entry, index) => entry === entries[index]) ? Option.none() : Option.some(moved))
}

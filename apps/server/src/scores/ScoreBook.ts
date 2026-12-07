// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import {
  HighScores,
  PartScore,
  type QueueEntry,
  QueueEntryId,
  RecordedTake,
  Score,
  Song,
  type SongId,
  scoreWord,
  Take,
  TakeScore
} from "@karaoke/api"
import { Array as Arr, Clock, Context, Effect, Layer, Option, Schema, Stream, SubscriptionRef } from "effect"
import { Database } from "../db/Database.ts"

/*
 * The score book: every take sung to its end, with how the TV scored it, in
 * the `scores_takes` table (see db/migrations.ts). A take is kept once:
 * sending it again answers what was kept. Singers are told apart only by the
 * name they queued with, ignoring case and surrounding spaces, as the queue
 * does.
 */

/** Takes in the high scores' lists. */
export const TOP_LIMIT = 10
/** Takes in a song's own top list, on the TV's results. */
export const SONG_TOP_LIMIT = 5

export class ScoreBook extends Context.Service<
  ScoreBook,
  {
    /** The take, if it was kept already, with the singer's best before it and its song's top takes. */
    readonly recorded: (entryId: QueueEntryId, take: number) => Effect.Effect<Option.Option<RecordedTake>>
    /**
     * Keeps a take of `entry`'s song with its mics' scores (its score is the
     * best part's), unless it was kept already, and answers what was kept.
     */
    readonly record: (entry: QueueEntry, take: number, parts: ReadonlyArray<PartScore>) => Effect.Effect<RecordedTake>
    /** The best and the latest takes, of one song with `videoId`. */
    readonly highScores: (videoId?: SongId) => Effect.Effect<HighScores>
    /** The high scores now, then again after every take kept. */
    readonly watch: Stream.Stream<HighScores>
  }
>()("karaoke/ScoreBook") {
  /** Kept in the `Database`. */
  static readonly layer = Layer.effect(
    ScoreBook,
    Effect.gen(function* () {
      return yield* makeScoreBook(yield* Database)
    })
  )
}

/** How the score book tells singers apart. */
export const singerKey = (singer: string): string => singer.trim().toLowerCase()

const SongJson = Schema.fromJsonString(Schema.toCodecJson(Song))
const PartsJson = Schema.fromJsonString(Schema.toCodecJson(Schema.Array(PartScore)))
const encodeSong = Schema.encodeSync(SongJson)
const encodeParts = Schema.encodeSync(PartsJson)

const TakeRow = Schema.Struct({
  seq: Schema.Int,
  entry_id: QueueEntryId,
  take: Take,
  singer: Schema.String,
  song: SongJson,
  score: Score,
  parts: PartsJson,
  sung_at: Schema.DateTimeUtcFromMillis
})
type TakeRow = typeof TakeRow.Type
const decodeTakeRow = Schema.decodeUnknownOption(TakeRow)

const BestRow = Schema.Struct({ best: Schema.NullOr(Score) })
const decodeBestRow = Schema.decodeUnknownOption(BestRow)

const toTakeScore = (row: TakeRow): TakeScore =>
  new TakeScore({
    entryId: row.entry_id,
    take: row.take,
    singer: row.singer,
    song: row.song,
    score: row.score,
    word: scoreWord(row.score),
    parts: row.parts,
    sungAt: row.sung_at
  })

/** Decodes rows, dropping (and logging) any that no longer fit, such as a song saved before `Song` changed shape. */
const decodeTakes = (rows: ReadonlyArray<unknown>) =>
  Effect.gen(function* () {
    const decoded = Arr.getSomes(rows.map((row) => decodeTakeRow(row)))
    if (decoded.length < rows.length) {
      yield* Effect.logWarning(`Skipped ${rows.length - decoded.length} unreadable row(s) in scores_takes`)
    }
    return decoded.map(toTakeScore)
  })

const COLUMNS = "seq, entry_id, take, singer, song, score, parts, sung_at"

export const makeScoreBook = Effect.fnUntraced(function* ({ connection: db, transaction }: Database["Service"]) {
  const selectTake = db.prepare(`SELECT ${COLUMNS} FROM scores_takes WHERE entry_id = ? AND take = ?`)
  const insertTake = db.prepare(
    `INSERT INTO scores_takes (entry_id, take, singer, singer_key, video_id, song, score, parts, sung_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (entry_id, take) DO NOTHING`
  )
  // The singer's best for the song before the take (by name, ignoring case).
  const selectPreviousBest = db.prepare(
    `SELECT MAX(earlier.score) AS best FROM scores_takes AS earlier, scores_takes AS kept
     WHERE kept.entry_id = ? AND kept.take = ?
       AND earlier.video_id = kept.video_id AND earlier.singer_key = kept.singer_key AND earlier.seq < kept.seq`
  )
  const selectTakeSongTop = db.prepare(
    `SELECT ${COLUMNS} FROM scores_takes
     WHERE video_id = (SELECT video_id FROM scores_takes WHERE entry_id = ? AND take = ?)
     ORDER BY score DESC, seq LIMIT ?`
  )
  const selectSongTop = db.prepare(
    `SELECT ${COLUMNS} FROM scores_takes WHERE video_id = ? ORDER BY score DESC, seq LIMIT ?`
  )
  const selectTop = db.prepare(`SELECT ${COLUMNS} FROM scores_takes ORDER BY score DESC, seq LIMIT ?`)
  const selectRecent = db.prepare(`SELECT ${COLUMNS} FROM scores_takes ORDER BY seq DESC LIMIT ?`)
  const selectSongRecent = db.prepare(
    `SELECT ${COLUMNS} FROM scores_takes WHERE video_id = ? ORDER BY seq DESC LIMIT ?`
  )

  // Goes up with every take kept, so `watch` knows when to read again.
  const version = yield* SubscriptionRef.make(0)

  /** The take as kept, with what goes with it, read in one transaction. */
  const readRecorded = (entryId: QueueEntryId, take: number) =>
    Effect.sync(() =>
      transaction(() => {
        const row = selectTake.get(entryId, take)
        if (row === undefined) return undefined
        return {
          row,
          best: selectPreviousBest.get(entryId, take),
          songTop: selectTakeSongTop.all(entryId, take, SONG_TOP_LIMIT)
        }
      })
    ).pipe(
      Effect.flatMap((read) => {
        if (read === undefined) return Effect.succeed(Option.none<RecordedTake>())
        return Effect.gen(function* () {
          const [kept] = yield* decodeTakes([read.row])
          if (kept === undefined) return Option.none<RecordedTake>()
          const previousBest = Option.match(decodeBestRow(read.best), { onNone: () => null, onSome: (b) => b.best })
          const songTop = yield* decodeTakes(read.songTop)
          return Option.some(new RecordedTake({ take: kept, previousBest, songTop }))
        })
      })
    )

  const highScores = (videoId?: SongId) =>
    Effect.gen(function* () {
      const { top, recent } = yield* Effect.sync(() =>
        transaction(() =>
          videoId === undefined
            ? { top: selectTop.all(TOP_LIMIT), recent: selectRecent.all(TOP_LIMIT) }
            : { top: selectSongTop.all(videoId, TOP_LIMIT), recent: selectSongRecent.all(videoId, TOP_LIMIT) }
        )
      )
      return new HighScores({ top: yield* decodeTakes(top), recent: yield* decodeTakes(recent) })
    })

  return ScoreBook.of({
    recorded: readRecorded,
    record: (entry, take, parts) =>
      Effect.gen(function* () {
        const sungAt = yield* Clock.currentTimeMillis
        const score = parts.reduce((best, part) => Math.max(best, part.score), 0)
        const inserted = yield* Effect.sync(
          () =>
            insertTake.run(
              entry.id,
              take,
              entry.singer,
              singerKey(entry.singer),
              entry.song.videoId,
              encodeSong(entry.song),
              score,
              encodeParts(parts),
              sungAt
            ).changes > 0
        )
        if (inserted) yield* SubscriptionRef.update(version, (n) => n + 1)
        const kept = yield* readRecorded(entry.id, take)
        // Just written, in the same shape it is read: it can't be missing.
        return yield* Option.match(kept, {
          onNone: () => Effect.die(new Error(`Take ${entry.id}/${take} was not kept`)),
          onSome: Effect.succeed
        })
      }),
    highScores,
    watch: SubscriptionRef.changes(version).pipe(Stream.mapEffect(() => highScores()))
  })
})

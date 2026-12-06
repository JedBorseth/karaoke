import { DatabaseSync } from "node:sqlite"
import { Config, Context, Effect, FileSystem, Layer, Option, Path, Schema } from "effect"
import { MIGRATIONS, type Migration } from "./migrations.ts"

/*
 * The server's one SQLite database, `karaoke.sqlite` in `KARAOKE_DATA_DIR`
 * (default `./data`), on Node's built-in `node:sqlite`. Features share it:
 * each adds its tables as a migration in `./migrations.ts` and reads the
 * `Database` service for the connection.
 *
 * `node:sqlite` is synchronous, so queries are plain calls. Wrap them in
 * `Effect.sync` (a failing query is a defect: a broken or full disk is not
 * something a request can handle) and group writes that belong together in
 * `transaction`.
 */

/** The database's file, inside the data directory. */
export const DATABASE_FILE = "karaoke.sqlite"

/** Opens `filename`, runs any migrations it has not run, and closes it with the scope. */
export const openDatabase = Effect.fnUntraced(function* (
  filename: string,
  migrations: ReadonlyArray<Migration> = MIGRATIONS
) {
  const connection = yield* Effect.acquireRelease(
    Effect.sync(() => new DatabaseSync(filename)),
    (db) => Effect.sync(() => db.close())
  )
  const transaction = <A>(f: () => A): A => {
    connection.exec("BEGIN IMMEDIATE")
    try {
      const result = f()
      connection.exec("COMMIT")
      return result
    } catch (error) {
      connection.exec("ROLLBACK")
      throw error
    }
  }
  yield* Effect.sync(() => {
    connection.exec("PRAGMA journal_mode = WAL")
    connection.exec("PRAGMA foreign_keys = ON")
    connection.exec("PRAGMA busy_timeout = 5000")
  })
  const from = yield* Effect.sync(() => userVersion(connection))
  if (from > migrations.length) {
    return yield* Effect.die(
      new Error(`${filename} is at schema version ${from}, newer than this server's ${migrations.length}`)
    )
  }
  for (const [index, migration] of migrations.entries()) {
    if (index < from) continue
    yield* Effect.sync(() =>
      transaction(() => {
        connection.exec(migration.sql)
        connection.exec(`PRAGMA user_version = ${index + 1}`)
      })
    ).pipe(Effect.withSpan("Database.migrate", { attributes: { version: index + 1, name: migration.name } }))
    yield* Effect.logDebug(`Database migrated to ${index + 1}: ${migration.name}`)
  }
  return Database.of({ connection, transaction })
})

export class Database extends Context.Service<
  Database,
  {
    readonly connection: DatabaseSync
    /** Runs `f` in a transaction: commits what it did, or rolls it back if it throws. */
    readonly transaction: <A>(f: () => A) => A
  }
>()("karaoke/Database") {
  /** `karaoke.sqlite` in `KARAOKE_DATA_DIR` (default `./data`), created if missing. */
  static readonly layer = Layer.effect(
    Database,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dataDir = yield* Config.String("KARAOKE_DATA_DIR").pipe(Config.withDefault("./data"))
      const directory = path.resolve(dataDir)
      yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.orDie)
      return yield* openDatabase(path.join(directory, DATABASE_FILE))
    })
  )

  /** A database at `filename` (whose directory must exist). */
  static readonly layerFile = (filename: string, migrations: ReadonlyArray<Migration> = MIGRATIONS) =>
    Layer.effect(Database, openDatabase(filename, migrations))

  /** A fresh in-memory database, gone when the layer closes. For tests. */
  static readonly layerMemory = Database.layerFile(":memory:")
}

const VersionRow = Schema.Struct({ user_version: Schema.Number })
const decodeVersionRow = Schema.decodeUnknownOption(VersionRow)

/** How many migrations the database has run. */
export const userVersion = (connection: DatabaseSync): number =>
  Option.match(decodeVersionRow(connection.prepare("PRAGMA user_version").get()), {
    onNone: () => 0,
    onSome: (row) => row.user_version
  })

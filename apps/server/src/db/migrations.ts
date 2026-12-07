/*
 * The schema of `karaoke.sqlite`, as an ordered list of migrations.
 *
 * `PRAGMA user_version` records how many of these a database has run, so on
 * open the `Database` service runs only the ones after it, each in its own
 * transaction. To add a table or column for a feature (lyrics cache, score
 * book, session, separation cache, ...), append a new entry at the end of
 * the list. Never edit, reorder or remove an entry that has shipped: existing
 * databases have already run it. Prefix table names with the feature
 * (`queue_`, `lyrics_`, ...) so features stay out of each other's way.
 */

export interface Migration {
  /** What the step does, for logs and errors. */
  readonly name: string
  readonly sql: string
}

export const MIGRATIONS: ReadonlyArray<Migration> = [
  {
    name: "queue: entries, singers, sung songs",
    sql: `
      CREATE TABLE queue_entries (
        id TEXT PRIMARY KEY,
        position INTEGER NOT NULL UNIQUE,
        singer TEXT NOT NULL,
        song TEXT NOT NULL,
        queued_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE queue_singers (
        name TEXT PRIMARY KEY,
        first_queued_at INTEGER NOT NULL,
        last_queued_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE queue_sung (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        entry_id TEXT NOT NULL,
        singer TEXT NOT NULL,
        song TEXT NOT NULL,
        queued_at INTEGER NOT NULL,
        sung_at INTEGER NOT NULL
      ) STRICT;
    `
  },
  {
    name: "queue: key shift per entry",
    sql: `
      ALTER TABLE queue_entries ADD COLUMN key_shift INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE queue_sung ADD COLUMN key_shift INTEGER NOT NULL DEFAULT 0;
    `
  },
  {
    name: "scores: every take sung to its end, with its score",
    sql: `
      CREATE TABLE scores_takes (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        entry_id TEXT NOT NULL,
        take INTEGER NOT NULL,
        singer TEXT NOT NULL,
        singer_key TEXT NOT NULL,
        video_id TEXT NOT NULL,
        song TEXT NOT NULL,
        score INTEGER NOT NULL,
        parts TEXT NOT NULL,
        sung_at INTEGER NOT NULL,
        UNIQUE (entry_id, take)
      ) STRICT;
      CREATE INDEX scores_takes_by_score ON scores_takes (score DESC, seq);
      CREATE INDEX scores_takes_by_song ON scores_takes (video_id, score DESC, seq);
      CREATE INDEX scores_takes_by_singer ON scores_takes (video_id, singer_key, score);
    `
  }
]

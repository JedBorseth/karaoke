import { Effect } from "effect"
import { KeyValueStore } from "effect/persistence"

// The phone remembers its singer's name in localStorage (the entry module
// provides `KeyValueStore`), so a returning guest doesn't retype it.
export const singerNameKey = "karaoke.singer"

/** The remembered name, or "" when there is none or storage is unavailable. */
export const storedSingerName: Effect.Effect<string, never, KeyValueStore.KeyValueStore> = Effect.gen(function* () {
  const store = yield* KeyValueStore.KeyValueStore
  return (yield* store.get(singerNameKey)) ?? ""
}).pipe(Effect.orElseSucceed(() => ""))

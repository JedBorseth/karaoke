import { Api, TakeNotFinished } from "@karaoke/api"
import { Effect, Option } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Session } from "../session/Session.ts"
import { ScoreBook } from "./ScoreBook.ts"

/*
 * `POST /scores` keeps a take's scores from the TV, `GET /scores` reads the
 * high scores and `GET /scores/events` streams them. A take is scored only
 * while its results show, from the entry on stage, so the singer and the
 * song come from the session, not the TV; sending it again answers what was
 * kept the first time, whatever the stage is doing by then.
 */

/** Needs `ScoreBook` and `Session`. */
export const ScoresHandlers = HttpApiBuilder.group(
  Api,
  "scores",
  Effect.fn(function* (handlers) {
    const book = yield* ScoreBook
    const session = yield* Session
    return handlers.handleAll({
      record: ({ payload }) =>
        Effect.gen(function* () {
          const kept = yield* book.recorded(payload.entryId, payload.take)
          if (Option.isSome(kept)) return kept.value
          const { stage } = yield* session.state
          if (stage._tag !== "Results" || stage.entry.id !== payload.entryId || stage.take !== payload.take) {
            return yield* new TakeNotFinished({ entryId: payload.entryId, take: payload.take })
          }
          return yield* book.record(stage.entry, stage.take, payload.parts)
        }),
      list: ({ query }) => book.highScores(query.videoId),
      events: () => Effect.succeed(book.watch)
    })
  })
)

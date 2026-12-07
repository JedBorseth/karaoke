import { Component, Mount } from "@effect/ui"
import { QueueEntryId, Take } from "@karaoke/api"
import { Effect, Stream } from "effect"
import { AudioEngine } from "../audio/AudioEngine.ts"
import { trackIdOf } from "../StagePlayback.ts"
import { LiveScoring } from "./LiveScoring.ts"
import { drawStage } from "./stageCanvas.ts"

/**
 * Draws the take on stage into the element: its notes streaming past the
 * sing line, each mic's pitch comet and running score (see
 * `stageCanvas.ts`), every frame, from the take `LiveScoring` scores and
 * the `AudioEngine`'s song clock.
 */
export const DrawScoring = Mount.make(
  "DrawScoring",
  { args: { entryId: QueueEntryId, take: Take } },
  (node: HTMLElement, _args, changes) =>
    Effect.gen(function* () {
      const scoring = yield* LiveScoring
      const engine = yield* AudioEngine
      const drawer = yield* Effect.acquireRelease(
        Effect.sync(() => drawStage(node, scoring.current, engine.positionAt)),
        (drawer) => Effect.sync(drawer.stop)
      )
      // `changes` starts with the current args.
      yield* Stream.runForEach(changes, ({ entryId, take }) =>
        Effect.sync(() => drawer.update(trackIdOf(entryId, take)))
      )
      return yield* Effect.never
    }).pipe(Effect.as(Component.noop))
)

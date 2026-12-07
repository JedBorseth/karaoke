import { Component, Mount } from "@effect/ui"
import { QueueEntryId, Take } from "@karaoke/api"
import { Effect, Option, Stream } from "effect"
import { AudioEngine } from "../audio/AudioEngine.ts"
import { trackIdOf } from "../StagePlayback.ts"
import { ShowPulse } from "../show/ShowPulse.ts"
import { drawStage } from "./drawStage.ts"
import { LiveScoring } from "./LiveScoring.ts"

/**
 * Draws the take on stage into the element: its notes scrolling along the
 * 3D highway past the sing line, each mic's voice and running score (see
 * `drawStage.ts`), every frame, from the take `LiveScoring` scores, the
 * `AudioEngine`'s song clock, and the beat of the visuals' show
 * (`ShowPulse`) when the TV has one.
 */
export const DrawScoring = Mount.make(
  "DrawScoring",
  { args: { entryId: QueueEntryId, take: Take } },
  (node: HTMLElement, _args, changes) =>
    Effect.gen(function* () {
      const scoring = yield* LiveScoring
      const engine = yield* AudioEngine
      const pulse = yield* Effect.serviceOption(ShowPulse)
      const pulseAt = Option.match(pulse, {
        onNone: () => () => null,
        onSome: (show) => (now: number) => show.latest(now)
      })
      const drawer = yield* Effect.acquireRelease(
        Effect.sync(() => drawStage(node, scoring.current, engine.positionAt, pulseAt)),
        (drawer) => Effect.sync(drawer.stop)
      )
      // `changes` starts with the current args.
      yield* Stream.runForEach(changes, ({ entryId, take }) =>
        Effect.sync(() => drawer.update(trackIdOf(entryId, take)))
      )
      return yield* Effect.never
    }).pipe(Effect.as(Component.noop))
)

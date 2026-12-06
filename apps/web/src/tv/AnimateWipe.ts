import { Component, Mount } from "@effect/ui"
import { Effect, Schema } from "effect"

/**
 * Sweeps a karaoke highlight across the `[data-word]` children of the element,
 * one word every `msPerWord`, then starts the line over.
 *
 * It writes `--wipe` (0% to 100%) on each word from a requestAnimationFrame
 * loop, so the 60fps work never goes through `update` or a render; the
 * `.lyric-word` gradient in styles.css paints it. The clock is fake for now:
 * a later change reads the backing track's audio clock instead.
 */
export const AnimateWipe = Mount.make(
  "AnimateWipe",
  { args: { msPerWord: Schema.Number } },
  (node: HTMLElement, { msPerWord }) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const words = Array.from(node.querySelectorAll<HTMLElement>("[data-word]"))
        // A beat of silence at the end of each pass.
        const lineMs = (words.length + 2) * msPerWord
        const start = performance.now()
        let frame = 0
        const tick = (now: number) => {
          const t = (now - start) % lineMs
          words.forEach((word, i) => {
            const progress = Math.min(1, Math.max(0, (t - i * msPerWord) / msPerWord))
            word.style.setProperty("--wipe", `${(progress * 100).toFixed(1)}%`)
          })
          frame = requestAnimationFrame(tick)
        }
        frame = requestAnimationFrame(tick)
        return () => cancelAnimationFrame(frame)
      }),
      (stop) => Effect.sync(stop)
    ).pipe(Effect.andThen(Effect.never), Effect.as(Component.noop))
)

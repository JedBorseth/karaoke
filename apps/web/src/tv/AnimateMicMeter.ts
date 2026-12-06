import { Component, Mount } from "@effect/ui"
import { Effect, Ref, Schema, Stream } from "effect"
import { silentMeterReading } from "../audio/dsp.ts"
import { MicInput } from "../audio/MicInput.ts"
import { MicId } from "../audio/MicSettings.ts"

/**
 * Drives a microphone level meter at display refresh rate from `MicInput.readLevel`
 * via `requestAnimationFrame` and CSS custom properties (`--level`, `--peak`),
 * keeping 60fps metering completely outside Effect UI's `update` and `view` loop.
 */
export const AnimateMicMeter = Mount.make(
  "AnimateMicMeter",
  {
    args: { mic: MicId, active: Schema.Boolean },
    paint: (node: HTMLElement) => {
      node.style.setProperty("--level", "0%")
      node.style.setProperty("--peak", "0%")
    }
  },
  (node: HTMLElement, initialArgs, changes) =>
    Effect.gen(function* () {
      const micInput = yield* MicInput
      const latest = yield* Ref.make(initialArgs)

      yield* Stream.runForEach(changes, (next) => Ref.set(latest, next)).pipe(Effect.forkScoped)

      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const fill = node.querySelector<HTMLElement>("[data-meter-fill]")
          const dbLabel = node.querySelector<HTMLElement>("[data-meter-db]")
          let frame = 0
          let heldPeak = 0
          let lastNow = performance.now()

          const tick = (now: number) => {
            const dtSec = Math.min(0.1, Math.max(0, (now - lastNow) / 1000))
            lastNow = now
            const { mic, active } = Ref.getUnsafe(latest)
            const reading = active ? micInput.readLevel(mic) : silentMeterReading

            // Smooth peak-hold indicator decay (~45% of full scale per second).
            heldPeak = Math.max(reading.level, Math.max(0, heldPeak - dtSec * 0.45))

            node.style.setProperty("--level", `${(reading.level * 100).toFixed(1)}%`)
            node.style.setProperty("--peak", `${(heldPeak * 100).toFixed(1)}%`)
            if (fill !== null) {
              fill.dataset.clipping = reading.clipping ? "true" : "false"
            }
            if (dbLabel !== null) {
              dbLabel.textContent = reading.db <= -59.5 ? "−∞ dB" : `${reading.db.toFixed(1)} dB`
            }
            frame = requestAnimationFrame(tick)
          }

          frame = requestAnimationFrame(tick)
          return () => cancelAnimationFrame(frame)
        }),
        (stop) => Effect.sync(stop)
      )

      return yield* Effect.never
    }).pipe(Effect.as(Component.noop))
)

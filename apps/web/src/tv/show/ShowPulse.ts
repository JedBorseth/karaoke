import { Context, Layer } from "effect"
import type { Frame } from "./choreography.ts"

/** A frame older than this has stopped (the visuals are off, or the song stopped): nothing pulses. */
const FRESH_MS = 250

/**
 * The song's beat as the visuals last drew it, for the singing stage to
 * pulse with: the visuals publish each frame of their show, and the stage
 * reads the latest. Synchronous, for frame loops. Without the visuals
 * (turned off, or no show), there is nothing to read.
 */
export class ShowPulse extends Context.Service<
  ShowPulse,
  {
    /** The show's frame as drawn at `performanceNow`, or null for none. */
    readonly publish: (frame: Frame | null, performanceNow: number) => void
    /** The latest frame, if it was drawn at most a moment before `performanceNow`. */
    readonly latest: (performanceNow: number) => Frame | null
  }
>()("tv/ShowPulse") {
  static readonly layer = Layer.sync(ShowPulse, () => {
    let frame: Frame | null = null
    let at = Number.NEGATIVE_INFINITY
    return ShowPulse.of({
      publish: (next, performanceNow) => {
        frame = next
        at = performanceNow
      },
      latest: (performanceNow) => (frame !== null && performanceNow - at <= FRESH_MS ? frame : null)
    })
  })
}

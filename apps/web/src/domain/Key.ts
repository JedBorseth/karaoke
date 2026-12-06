import { MAX_KEY_SHIFT } from "@karaoke/api"

/*
 * A song's key on the phone and the TV: how many semitones the backing track
 * is moved from the song's own key (`QueueEntry.keyShift`).
 */

/** "Key +2", "Key −3", or "Original key" for 0. */
export const keyLabel = (keyShift: number): string =>
  keyShift === 0 ? "Original key" : `Key ${keyShift > 0 ? "+" : "−"}${Math.abs(keyShift)}`

/** One step up (1) or down (-1), within -6 to +6. */
export const stepKey = (keyShift: number, step: -1 | 1): number =>
  Math.max(-MAX_KEY_SHIFT, Math.min(MAX_KEY_SHIFT, keyShift + step))

/** Whether the key can go one step further that way. */
export const canStepKey = (keyShift: number, step: -1 | 1): boolean => stepKey(keyShift, step) !== keyShift

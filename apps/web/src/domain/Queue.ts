import type { QueueEntry } from "@karaoke/api"

/** Singer names match ignoring case and surrounding spaces. */
export const sameSinger = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

/**
 * Where a singer stands: 0 is singing now (the head of the queue), 1 is up
 * next, and so on. `undefined` when they have nothing queued.
 */
export const placeInLine = (queue: ReadonlyArray<QueueEntry>, singer: string): number | undefined => {
  if (singer.trim() === "") return undefined
  const index = queue.findIndex((entry) => sameSinger(entry.singer, singer))
  return index === -1 ? undefined : index
}

export const describePlace = (place: number): string =>
  place === 0 ? "You're singing now!" : place === 1 ? "You're up next" : `You're #${place + 1} in line`

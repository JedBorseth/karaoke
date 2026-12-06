import { onStage, type QueueEntry, QueueState, SessionState, type Stage } from "@karaoke/api"
import { sameSinger } from "./Queue.ts"

/** Who's waiting for the stage, in order: the queue without the singer on it. */
export const upNext = (state: QueueState): ReadonlyArray<QueueEntry> => {
  const current = onStage(state.session.stage)
  return current === undefined ? state.entries : state.entries.filter((entry) => entry.id !== current.id)
}

const shiftStage = (stage: Stage, by: number): Stage => {
  switch (stage._tag) {
    case "Idle":
      return stage
    case "CountIn":
      return { ...stage, startsAt: stage.startsAt + by }
    case "Singing":
      return { ...stage, position: { ...stage.position, at: stage.position.at + by } }
    case "Results":
      return { ...stage, until: stage.until + by }
  }
}

/**
 * The state with its times on this device's clock, given when it arrived:
 * the server's clock and a phone's or TV's can be seconds apart, but the
 * time from sending to arriving is a few milliseconds on a home network.
 */
export const inLocalTime = (state: QueueState, receivedAt: number): QueueState => {
  const by = receivedAt - state.serverTime
  return new QueueState({
    entries: state.entries,
    session: new SessionState({ revision: state.session.revision, stage: shiftStage(state.session.stage, by) }),
    serverTime: receivedAt
  })
}

/** Where a singer is in the night, if they have a song queued. */
export type SingerStatus =
  | { readonly _tag: "CountIn" }
  | { readonly _tag: "Singing" }
  | { readonly _tag: "Results" }
  /** `place` 1 is up next. */
  | { readonly _tag: "Waiting"; readonly place: number }

export const singerStatus = (state: QueueState, singer: string): SingerStatus | undefined => {
  if (singer.trim() === "") return undefined
  const { stage } = state.session
  if (stage._tag !== "Idle" && sameSinger(stage.entry.singer, singer)) return { _tag: stage._tag }
  const index = upNext(state).findIndex((entry) => sameSinger(entry.singer, singer))
  return index === -1 ? undefined : { _tag: "Waiting", place: index + 1 }
}

export const describeStatus = (status: SingerStatus): string => {
  switch (status._tag) {
    case "CountIn":
      return "You're up! Grab the mic"
    case "Singing":
      return "You're singing now!"
    case "Results":
      return "Nice singing!"
    case "Waiting":
      return status.place === 1 ? "You're up next" : `You're #${status.place} in line`
  }
}

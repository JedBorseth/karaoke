import { type PrepStatus, QueueEntry } from "@karaoke/api"
import { Array as Arr, Option } from "effect"

/*
 * What the separation worker knows, and the prep status each queued song
 * gets from it. Pure, so the whole state machine is tested without a GPU:
 *
 *   Downloading → Queued → Separating n% → Ready
 *                     ↘ Failed            (tried again after a while)
 *   anything not Ready → Unavailable      (no separation model)
 *
 * A Ready song also gets its show worked out, and its vocals heard again
 * when an older alignment model heard their letters: both in the
 * background, the song singable throughout.
 */

/** A failure is shown, and the song not tried again, for this long. */
export const FAILURE_RETRY_MS = 30 * 60 * 1000

export interface Failure {
  /** A failed download is retried as soon as the song lands; a failed separation only after a while. */
  readonly kind: "Download" | "Separation"
  readonly message: string
  readonly at: number
}

export type ModelState =
  | { readonly _tag: "Unchecked" }
  | { readonly _tag: "Ready"; readonly path: string }
  | { readonly _tag: "Missing"; readonly message: string }

export interface PrepState {
  /** The queue's songs, front first, each once. */
  readonly queue: ReadonlyArray<string>
  /** Songs whose audio is on disk. */
  readonly stored: ReadonlySet<string>
  /** Songs with a karaoke track. */
  readonly ready: ReadonlySet<string>
  /** The song being separated now and how far it is (0 to 1). */
  readonly working: Option.Option<{ readonly videoId: string; readonly progress: number }>
  /** Songs whose download or separation failed lately. */
  readonly failures: ReadonlyMap<string, Failure>
  /** Songs with a show (`show.json`). */
  readonly shown: ReadonlySet<string>
  /** When each song's show last failed. */
  readonly showFailures: ReadonlyMap<string, number>
  /** The alignment model that heard each made song's letters (`letters.json`); absent when it has none. */
  readonly heardBy: ReadonlyMap<string, string>
  /** When hearing each song's letters again last failed. */
  readonly listenFailures: ReadonlyMap<string, number>
  readonly model: ModelState
}

export const initialState: PrepState = {
  queue: [],
  stored: new Set(),
  ready: new Set(),
  working: Option.none(),
  failures: new Map(),
  shown: new Set(),
  showFailures: new Map(),
  heardBy: new Map(),
  listenFailures: new Map(),
  model: { _tag: "Unchecked" }
}

const recentFailure = (state: PrepState, videoId: string, now: number): Option.Option<Failure> =>
  Option.filter(Option.fromUndefinedOr(state.failures.get(videoId)), (failure) => now - failure.at < FAILURE_RETRY_MS)

export const statusOf = (state: PrepState, videoId: string, now: number): PrepStatus => {
  if (state.ready.has(videoId)) return { _tag: "Ready" }
  if (Option.isSome(state.working) && state.working.value.videoId === videoId) {
    return { _tag: "Separating", progress: state.working.value.progress }
  }
  if (state.model._tag === "Missing") return { _tag: "Unavailable", message: state.model.message }
  const failure = recentFailure(state, videoId, now)
  if (Option.isSome(failure)) return { _tag: "Failed", message: failure.value.message }
  return state.stored.has(videoId) ? { _tag: "Queued" } : { _tag: "Downloading" }
}

/** These songs' prep statuses, by video id. */
export const statusesFor = (
  state: PrepState,
  videoIds: ReadonlyArray<string>,
  now: number
): ReadonlyMap<string, PrepStatus> =>
  new Map(Arr.map(videoIds, (videoId) => [videoId, statusOf(state, videoId, now)] as const))

/** Every queued song's prep status, by video id. */
export const statusesOf = (state: PrepState, now: number): ReadonlyMap<string, PrepStatus> =>
  statusesFor(state, state.queue, now)

const sameStatus = (a: PrepStatus, b: PrepStatus): boolean => {
  switch (a._tag) {
    case "Separating":
    case "ChangingKey":
      return b._tag === a._tag && a.progress === b.progress
    case "Failed":
    case "Unavailable":
    case "KeyFailed":
      return b._tag === a._tag && a.message === b.message
    default:
      return a._tag === b._tag
  }
}

export const sameStatuses = (a: ReadonlyMap<string, PrepStatus>, b: ReadonlyMap<string, PrepStatus>): boolean =>
  a.size === b.size &&
  Arr.every([...a], ([videoId, status]) => {
    const other = b.get(videoId)
    return other !== undefined && sameStatus(status, other)
  })

/**
 * The next song to separate: the first in the queue that is on disk, has no
 * track, and didn't just fail. None without a model.
 */
export const nextSong = (state: PrepState, now: number): Option.Option<string> =>
  state.model._tag !== "Ready" || Option.isSome(state.working)
    ? Option.none()
    : Arr.findFirst(
        state.queue,
        (videoId) =>
          state.stored.has(videoId) && !state.ready.has(videoId) && Option.isNone(recentFailure(state, videoId, now))
      )

/**
 * The worker's next job: separating a song, or, for one already separated,
 * hearing its letters again with the current alignment model or working
 * out its show.
 */
export type PrepJob =
  | { readonly _tag: "Separate"; readonly videoId: string }
  | { readonly _tag: "Listen"; readonly videoId: string }
  | { readonly _tag: "Show"; readonly videoId: string }

const failedLately = (failures: ReadonlyMap<string, number>, videoId: string, now: number) => {
  const at = failures.get(videoId)
  return at !== undefined && now - at < FAILURE_RETRY_MS
}

/**
 * The next job, in queue order, so the next song up is heard again and
 * gets its show before a later one is separated: the first song that can
 * be separated (as `nextSong`), or that has a track and either letters
 * another model than `alignModel` (the one there now, if any) heard, or,
 * when `canShow` (the show's models are there), no show. A job that just
 * failed for a song isn't tried again for a while.
 */
export const nextJob = (
  state: PrepState,
  now: number,
  canShow: boolean,
  alignModel?: string
): Option.Option<PrepJob> => {
  if (Option.isSome(state.working)) return Option.none()
  const separate = Option.getOrUndefined(nextSong(state, now))
  for (const videoId of state.queue) {
    if (videoId === separate) return Option.some({ _tag: "Separate", videoId })
    if (!state.ready.has(videoId)) continue
    if (
      alignModel !== undefined &&
      state.heardBy.get(videoId) !== alignModel &&
      !failedLately(state.listenFailures, videoId, now)
    ) {
      return Option.some({ _tag: "Listen", videoId })
    }
    if (canShow && !state.shown.has(videoId) && !failedLately(state.showFailures, videoId, now)) {
      return Option.some({ _tag: "Show", videoId })
    }
  }
  return Option.none()
}

/** The queue with each entry's prep status, where there is one. */
export const withPrep = (
  entries: ReadonlyArray<QueueEntry>,
  statuses: ReadonlyMap<string, PrepStatus>
): ReadonlyArray<QueueEntry> =>
  Arr.map(entries, (entry) => {
    const prep = statuses.get(entry.song.videoId)
    return prep === undefined ? entry : new QueueEntry({ ...entry, prep })
  })

/**
 * Whether a queued song can be sung: its backing track is ready (in the
 * entry's key), or it never will be (no model, or it failed) and it plays
 * with its original vocals or in its original key. An entry without a status
 * (no separation at all) can be sung too.
 */
export const readyToSing = (entry: QueueEntry): boolean => {
  if (entry.prep === undefined) return true
  switch (entry.prep._tag) {
    case "Ready":
    case "Failed":
    case "Unavailable":
    case "KeyFailed":
      return true
    case "Downloading":
    case "Queued":
    case "Separating":
    case "ChangingKey":
      return false
  }
}

/** Whether two lists of the same entries carry the same prep statuses. */
export const samePreps = (a: ReadonlyArray<QueueEntry>, b: ReadonlyArray<QueueEntry>): boolean =>
  a.length === b.length &&
  Arr.every(a, (entry, index) => {
    const other = b[index]
    if (other === undefined || other.id !== entry.id) return false
    return entry.prep === undefined || other.prep === undefined
      ? entry.prep === other.prep
      : sameStatus(entry.prep, other.prep)
  })

/** `progress <done> <total>` from the runner's log, as 0 to 1. */
export const progressOf = (line: string): Option.Option<number> => {
  const match = /^progress (\d+) (\d+)$/.exec(line.trim())
  if (match === null) return Option.none()
  const done = Number(match[1])
  const total = Number(match[2])
  return total > 0 ? Option.some(Math.min(1, done / total)) : Option.none()
}

/**
 * The bytes the box can spare from `/proc/meminfo`: what is available now
 * plus half the free swap (zram, which costs CPU to fill). None when the
 * file says neither.
 */
export const spareBytes = (meminfo: string): Option.Option<number> => {
  const field = (name: string) => {
    const match = new RegExp(`^${name}:\\s+(\\d+) kB$`, "m").exec(meminfo)
    return match === null ? undefined : Number(match[1]) * 1024
  }
  const available = field("MemAvailable")
  if (available === undefined) return Option.none()
  return Option.some(available + (field("SwapFree") ?? 0) / 2)
}

import { type PrepStatus, QueueEntry } from "@karaoke/api"
import { Array as Arr, Option, Order } from "effect"

/*
 * Key changes, the pure parts: which backing tracks the queue wants moved to
 * another key, where each render lives on disk, the ffmpeg command that makes
 * it, and the prep status each entry gets from it. `keyService.ts` runs it.
 *
 * A queue entry with a `keyShift` other than 0 needs its backing track
 * rendered in that key before its turn: the instrumental once vocal
 * separation has made it, or the original song when it never will (no
 * model, or separating failed). Its prep status reads separation's until
 * that has settled, then `ChangingKey` until the render is on disk:
 *
 *   Downloading → Queued → Separating n% → ChangingKey n% → Ready
 *                                       ↘ KeyFailed      (plays in the original key)
 */

/** Which recording a render moves: the separated instrumental, or the original song. */
export type KeySource = "instrumental" | "original"

/** One backing track in one key. */
export interface KeyRender {
  readonly videoId: string
  /** Semitones, never 0. */
  readonly keyShift: number
  readonly source: KeySource
}

/** A render's name, unique per song, key and source: `<videoId>/<n>.<source>`. */
export const renderId = (render: KeyRender): string => `${render.videoId}/${render.keyShift}.${render.source}`

/** Where a render lives under the keys folder: `<videoId>/<n>.<source>.m4a`. */
export const renderFile = (render: KeyRender): readonly [folder: string, file: string] => [
  render.videoId,
  `${render.keyShift}.${render.source}.m4a`
]

/** The suffix of a render being written; renamed into place when done. */
export const PART_SUFFIX = ".part"

/** A render file's name back to its key and source, if it is one. */
export const parseRenderFile = (videoId: string, file: string): Option.Option<KeyRender> => {
  const match = /^(-?\d+)\.(instrumental|original)\.m4a$/.exec(file)
  if (match === null) return Option.none()
  const keyShift = Number(match[1])
  const source = match[2] === "instrumental" ? "instrumental" : "original"
  return keyShift === 0 ? Option.none() : Option.some({ videoId, keyShift, source })
}

// FFMPEG

/** The playback-rate ratio that moves pitch by `semitones` in equal temperament. */
export const pitchRatio = (semitones: number): number => 2 ** (semitones / 12)

/**
 * The rubberband filter that moves a track `semitones` without changing its
 * tempo. Crisp transients keep drums tight; a vocal keeps its formants so it
 * doesn't sound like a chipmunk or a giant.
 */
export const rubberbandFilter = (semitones: number, options: { readonly formant: boolean }): string =>
  `rubberband=pitch=${pitchRatio(semitones).toFixed(9)}:transients=crisp${options.formant ? ":formant=preserved" : ""}`

/**
 * ffmpeg's arguments to render `input` moved `semitones` into `output`
 * (AAC in MP4, ready to play while it loads), reporting progress as
 * `key=value` lines on stdout and its log on stderr.
 */
export const renderArgs = (options: {
  readonly input: string
  readonly output: string
  readonly semitones: number
  readonly formant: boolean
}): ReadonlyArray<string> => [
  "-nostdin",
  "-hide_banner",
  "-nostats",
  "-y",
  "-i",
  options.input,
  "-vn",
  "-af",
  rubberbandFilter(options.semitones, { formant: options.formant }),
  "-c:a",
  "aac",
  "-b:a",
  "192k",
  "-movflags",
  "+faststart",
  // The output ends in `.part`, so name the format.
  "-f",
  "mp4",
  "-progress",
  "pipe:1",
  options.output
]

/** `ffmpeg -filters` lists `rubberband`: this ffmpeg was built with librubberband. */
export const hasRubberband = (filters: string): boolean => /^\s*\S+\s+rubberband\s/m.test(filters)

/** The input's length from ffmpeg's log (`Duration: 00:04:10.94, …`), in seconds. */
export const durationOf = (line: string): Option.Option<number> => {
  const match = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(line)
  if (match === null) return Option.none()
  return Option.some(Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]))
}

/** How far the output is, in seconds, from a `-progress` line (`out_time_us=…`). */
export const progressSecondsOf = (line: string): Option.Option<number> => {
  const match = /^out_time_us=(\d+)$/.exec(line.trim())
  return match === null ? Option.none() : Option.some(Number(match[1]) / 1_000_000)
}

/** Progress as 0 to 1, in whole percent so a render doesn't flood clients with news. */
export const progressFraction = (seconds: number, duration: number): number =>
  duration > 0 ? Math.min(1, Math.floor((seconds / duration) * 100) / 100) : 0

// CACHE

/** A render on disk: its size and when it was last played (or made). */
export interface CachedRender {
  readonly id: string
  readonly size: number
  readonly usedAt: number
}

/** Evicting stops once the renders take this share of their cap. */
const EVICT_TO_FRACTION = 0.9

/**
 * The renders to delete to get under `maxBytes`: never one the queue still
 * wants (`protectedIds`), the least recently used first, until they take
 * 90% of the cap.
 */
export const rendersToEvict = (
  cached: ReadonlyArray<CachedRender>,
  maxBytes: number,
  protectedIds: ReadonlySet<string>
): ReadonlyArray<CachedRender> => {
  const total = Arr.reduce(cached, 0, (sum, render) => sum + render.size)
  if (total <= maxBytes) return []
  const candidates = Arr.sort(
    Arr.filter(cached, (render) => !protectedIds.has(render.id)),
    Order.mapInput(Order.Number, (render: CachedRender) => render.usedAt)
  )
  const target = maxBytes * EVICT_TO_FRACTION
  let left = total
  return Arr.takeWhile(candidates, (render) => {
    if (left <= target) return false
    left -= render.size
    return true
  })
}

// STATE

/** A render that failed is shown, and not tried again, for this long. */
export const KEY_FAILURE_RETRY_MS = 30 * 60 * 1000

export type RubberbandState =
  | { readonly _tag: "Unchecked" }
  | { readonly _tag: "Ready" }
  | { readonly _tag: "Missing"; readonly message: string }

export interface KeyState {
  /** The renders the queue wants, front of the queue first, each once. */
  readonly wanted: ReadonlyArray<KeyRender>
  /** Renders on disk, by `renderId`, made from the current version of their source. */
  readonly rendered: ReadonlySet<string>
  /** The render being made now and how far it is (0 to 1). */
  readonly working: Option.Option<{ readonly id: string; readonly progress: number }>
  /** Renders that failed lately, by `renderId`. */
  readonly failures: ReadonlyMap<string, { readonly message: string; readonly at: number }>
  readonly rubberband: RubberbandState
}

export const initialKeyState: KeyState = {
  wanted: [],
  rendered: new Set(),
  working: Option.none(),
  failures: new Map(),
  rubberband: { _tag: "Unchecked" }
}

/**
 * What a song's backing track is made from, once separation has settled:
 * the instrumental when it is ready, the original song when there won't be
 * one. None while separation is still on its way. A song without any prep
 * status (a server that doesn't separate) plays the original.
 */
export const sourceOf = (prep: PrepStatus | undefined): Option.Option<KeySource> => {
  if (prep === undefined) return Option.some("original")
  switch (prep._tag) {
    case "Ready":
      return Option.some("instrumental")
    case "Failed":
    case "Unavailable":
      return Option.some("original")
    case "Downloading":
    case "Queued":
    case "Separating":
    case "ChangingKey":
    case "KeyFailed":
      return Option.none()
  }
}

/** The render an entry needs, if it wants another key and its source has settled. */
export const renderFor = (entry: QueueEntry): Option.Option<KeyRender> =>
  entry.keyShift === 0
    ? Option.none()
    : Option.map(sourceOf(entry.prep), (source) => ({ videoId: entry.song.videoId, keyShift: entry.keyShift, source }))

/** The renders the queue wants, in queue order, each once. Entries carry separation's prep status. */
export const wantedRenders = (entries: ReadonlyArray<QueueEntry>): ReadonlyArray<KeyRender> =>
  Arr.dedupeWith(Arr.getSomes(Arr.map(entries, renderFor)), (a, b) => renderId(a) === renderId(b))

const recentFailure = (state: KeyState, id: string, now: number) =>
  Option.filter(Option.fromUndefinedOr(state.failures.get(id)), (failure) => now - failure.at < KEY_FAILURE_RETRY_MS)

/**
 * An entry's prep status with its key change folded in. Separation's status
 * stands until it settles and once the render is on disk; in between, the
 * render's.
 */
export const keyStatusOf = (state: KeyState, entry: QueueEntry, now: number): PrepStatus | undefined => {
  const maybeRender = renderFor(entry)
  if (Option.isNone(maybeRender)) return entry.prep
  const id = renderId(maybeRender.value)
  if (state.rendered.has(id)) return entry.prep
  if (Option.isSome(state.working) && state.working.value.id === id) {
    return { _tag: "ChangingKey", progress: state.working.value.progress }
  }
  if (state.rubberband._tag === "Missing") return { _tag: "KeyFailed", message: state.rubberband.message }
  const failure = recentFailure(state, id, now)
  if (Option.isSome(failure)) return { _tag: "KeyFailed", message: failure.value.message }
  return { _tag: "ChangingKey", progress: 0 }
}

/** The queue with each entry's key change folded into its prep status. */
export const withKeys = (entries: ReadonlyArray<QueueEntry>, state: KeyState, now: number): ReadonlyArray<QueueEntry> =>
  Arr.map(entries, (entry) => {
    const prep = keyStatusOf(state, entry, now)
    return prep === entry.prep || prep === undefined ? entry : new QueueEntry({ ...entry, prep })
  })

/** The next render to make: the first the queue wants that isn't on disk and didn't just fail. */
export const nextRender = (state: KeyState, now: number): Option.Option<KeyRender> =>
  state.rubberband._tag !== "Ready" || Option.isSome(state.working)
    ? Option.none()
    : Arr.findFirst(state.wanted, (render) => {
        const id = renderId(render)
        return !state.rendered.has(id) && Option.isNone(recentFailure(state, id, now))
      })

import { Component, Mount } from "@effect/ui"
import { SongId } from "@karaoke/api"
import { Effect, Schema, Stream } from "effect"
import {
  type LineState,
  lineState,
  lyricCursor,
  type TimedLine,
  TimedLine as TimedLineSchema,
  wordProgress
} from "../domain/LyricTiming.ts"
import { AudioEngine, type SongPosition } from "./audio/AudioEngine.ts"

/*
 * Keeps the TV's lyrics panel on the song, from a requestAnimationFrame loop
 * that reads the AudioEngine's clock. All 60fps work is DOM writes the view
 * never makes, so nothing goes through `update` or a render:
 *
 * - `--wipe` (0% to 100%) on each `[data-word]`, which the `.lyric-word`
 *   gradient in styles.css paints, and `data-sung` (done, now, todo), which
 *   lifts the word being sung;
 * - `data-state` (past, active, next) on each `[data-lyric-line]`;
 * - a `translateY` on `[data-lyric-lines]` that holds the line being sung (or
 *   coming up) at the top of the panel, the next one showing under it,
 *   gliding by CSS transition;
 * - `--song-progress` (0% to 100%) on the panel, for its progress bar.
 *
 * The view renders the rows in the order of `lines`, one `[data-word]` per
 * word. The clock only counts when the engine is playing `videoId`.
 */

/** Where the reading line sits, as a fraction of the window's height. */
const anchor = 0.06

interface Rows {
  readonly list: HTMLElement | null
  readonly lines: ReadonlyArray<{ readonly row: HTMLElement; readonly words: ReadonlyArray<HTMLElement> }>
}

const findRows = (node: HTMLElement): Rows => ({
  list: node.querySelector<HTMLElement>("[data-lyric-lines]"),
  lines: Array.from(node.querySelectorAll<HTMLElement>("[data-lyric-line]")).map((row) => ({
    row,
    words: Array.from(row.querySelectorAll<HTMLElement>("[data-word]"))
  }))
})

const percent = (fraction: number) => `${(fraction * 100).toFixed(2)}%`

/** Paints how much of a word is sung, and whether it is being sung now. */
const markWord = (word: HTMLElement, progress: number) => {
  word.style.setProperty("--wipe", percent(progress))
  const sung = progress >= 1 ? "done" : progress > 0 ? "now" : "todo"
  if (word.dataset.sung !== sung) word.dataset.sung = sung
}

/** Starts following; returns how to give it new args and how to stop. */
const follow = (node: HTMLElement, positionAt: (performanceNow: number) => SongPosition | undefined) => {
  let videoId: SongId | null = null
  let lines: ReadonlyArray<TimedLine> = []
  let rows: Rows = findRows(node)
  let states: Array<LineState | undefined> = []
  let cursorIndex = -1
  let windowHeight = -1
  let progress = ""
  let frame = 0

  const setState = (i: number, state: LineState) => {
    if (states[i] === state) return
    states[i] = state
    const line = rows.lines[i]
    if (line === undefined) return
    line.row.dataset.state = state
    if (state !== "active") {
      for (const word of line.words) markWord(word, state === "past" ? 1 : 0)
    }
  }

  const place = (index: number) => {
    const list = rows.list
    const row = rows.lines[index]?.row
    const height = list?.parentElement?.clientHeight ?? 0
    if (list === null || (index === cursorIndex && height === windowHeight)) return
    cursorIndex = index
    windowHeight = height
    const top = row === undefined ? 0 : row.offsetTop
    list.style.transform = `translateY(${Math.round(height * anchor - top)}px)`
  }

  const tick = () => {
    frame = requestAnimationFrame(tick)
    // The clock when the frame is drawn, not when it began (the rAF timestamp):
    // the callbacks before this one (the light show, the stage) can take a while.
    const now = performance.now()
    // The view may have redrawn the rows since the last frame.
    if (rows.list === null || !rows.list.isConnected || rows.lines.some(({ row }) => !row.isConnected)) {
      rows = findRows(node)
      states = []
      cursorIndex = -1
    }
    const position = positionAt(now)
    const seconds = position !== undefined && position.videoId === videoId ? position.seconds : undefined
    const nextProgress =
      position === undefined || seconds === undefined || position.durationSeconds <= 0
        ? "0%"
        : percent(Math.min(1, seconds / position.durationSeconds))
    if (nextProgress !== progress) {
      progress = nextProgress
      node.style.setProperty("--song-progress", progress)
    }
    if (seconds === undefined) {
      for (let i = 0; i < lines.length; i++) setState(i, "next")
      place(0)
      return
    }
    lines.forEach((line, i) => {
      const state = lineState(line, seconds)
      setState(i, state)
      if (state !== "active") return
      line.words.forEach((word, w) => {
        const element = rows.lines[i]?.words[w]
        if (element !== undefined) markWord(element, wordProgress(word, seconds))
      })
    })
    place(lyricCursor(lines, seconds).index)
  }

  return {
    update: (args: { readonly videoId: SongId | null; readonly lines: ReadonlyArray<TimedLine> }) => {
      videoId = args.videoId
      lines = args.lines
      rows = findRows(node)
      states = []
      cursorIndex = -1
      if (frame === 0) frame = requestAnimationFrame(tick)
    },
    stop: () => cancelAnimationFrame(frame)
  }
}

/** Follows the playing song's clock in the lyrics panel; see the module comment. */
export const FollowSongClock = Mount.make(
  "FollowSongClock",
  { args: { videoId: Schema.NullOr(SongId), lines: Schema.Array(TimedLineSchema) } },
  (node: HTMLElement, _args, changes) =>
    Effect.gen(function* () {
      const engine = yield* AudioEngine
      const follower = yield* Effect.acquireRelease(
        Effect.sync(() => follow(node, engine.positionAt)),
        (follower) => Effect.sync(follower.stop)
      )
      // `changes` starts with the current args.
      yield* Stream.runForEach(changes, (args) => Effect.sync(() => follower.update(args)))
      return yield* Effect.never
    }).pipe(Effect.as(Component.noop))
)

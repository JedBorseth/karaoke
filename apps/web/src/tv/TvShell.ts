import { Command, Component, Head, UiSchema } from "@effect/ui"
import { Html, HtmlSubscription } from "@effect/ui/html"
import { type Lyrics, type QueueEntry, QueueEntryId, SongId } from "@karaoke/api"
import { Effect, Layer, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { isLoopback } from "../domain/JoinUrl.ts"
import { type TimedLine, timedLines } from "../domain/LyricTiming.ts"
import { type EngineStatus, trackIdOf } from "../domain/Playback.ts"
import { songByline } from "../domain/Song.ts"
import { LiveQueue } from "../queries/LiveQueue.ts"
import { SongLyrics, type SongLyricsError } from "../queries/SongLyrics.ts"
import { AppRoute } from "../routes.ts"
import { KaraokeApi } from "../services/KaraokeApi.ts"
import { AdjustAvOffset, PlaybackLive, PlaybackStatus, PlayTrack, StopPlayback, UnlockAudio } from "./audio/Playback.ts"
import { FollowSongClock } from "./FollowSongClock.ts"
import { QrCode } from "./QrCode.ts"
import { TvVisuals } from "./visuals/TvVisuals.ts"

/** How many singers after the current one fit on screen. */
const upNextShown = 5

/** What the lyrics panel says while nobody is singing. */
export const idleLyric = "Grab a mic and sing it loud"

/** Keys that nudge the A/V offset calibration, in milliseconds. */
export const avOffsetKeys: Readonly<Record<string, number>> = { "[": -10, "]": 10, "{": -50, "}": 50 }

export const TvShellMessage = UiSchema.TaggedEnum({
  /** The queue's head is someone else, or nobody. */
  ChangedQueueHead: { head: Schema.NullOr(Schema.Struct({ id: QueueEntryId, videoId: SongId })) },
  /** The engine played a track to its end. */
  EndedTrack: { trackId: Schema.String },
  PressedKey: { key: Schema.String },
  ReleasedPointer: {},
  CompletedWaitBeforeHidingOffset: {}
})
export type TvShellMessage = typeof TvShellMessage.Type

/**
 * Takes a sung entry out of the queue, so the next singer comes up. Interim:
 * the karaoke session flow will own when a turn ends. Removing by id (not
 * popping) keeps a second TV page from skipping a singer.
 */
export class FinishEntry extends Command.Service<FinishEntry>()("tv/FinishEntry", {
  args: { id: QueueEntryId },
  mode: "queue"
}) {
  static readonly layer = this.toLayer(
    KaraokeApi.useSync(
      (api) =>
        ({ id }) =>
          api.removeEntry(id).pipe(Effect.ignore)
    )
  )
}

/** How long the A/V offset stays on screen after a change. */
export const WaitBeforeHidingOffset = Command.make("tv/WaitBeforeHidingOffset", { mode: "switch" }, () =>
  Effect.sleep("2500 millis").pipe(Effect.as(TvShellMessage.CompletedWaitBeforeHidingOffset()))
)

type H = Html.H<TvShellMessage>

const NowSinging = (h: H, entry: QueueEntry | undefined) =>
  h.section
    .attr("aria-label", "Now singing")
    .children(
      h.p.class("text-2xl font-bold tracking-[0.3em] text-glow uppercase").children("Now singing"),
      entry === undefined
        ? h.div
            .class("mt-4")
            .children(
              h.p.class("text-7xl font-black").children("The stage is open"),
              h.p.class("mt-4 text-4xl text-white/70").children("Scan the code to pick a song")
            )
        : h.div
            .class("mt-4 flex items-center gap-8")
            .children(
              entry.song.artworkUrl !== undefined &&
                h.img
                  .attrs({ src: entry.song.artworkUrl, alt: "" })
                  .class("h-40 w-40 shrink-0 rounded-2xl object-cover"),
              h.div
                .class("min-w-0 flex-1")
                .children(
                  h.h2.class("truncate text-8xl font-black text-spot").children(entry.singer),
                  h.p.class("mt-4 truncate text-5xl font-bold").children(entry.song.title),
                  h.p.class("mt-2 truncate text-4xl text-white/70").children(songByline(entry.song))
                )
            )
    )

const UpNext = (h: H, entries: ReadonlyArray<QueueEntry>) =>
  h.section.attr("aria-labelledby", "up-next-heading").children(
    h.h2
      .attr("id", "up-next-heading")
      .class("text-2xl font-bold tracking-[0.3em] text-white/60 uppercase")
      .children("Up next"),
    entries.length === 0
      ? h.p.class("mt-4 text-3xl text-white/50").children("Nobody yet")
      : h.ol.class("mt-4 flex flex-col gap-3").children(
          entries.slice(0, upNextShown).map((entry, index) =>
            h.li
              .key(entry.id)
              .class("flex items-center gap-6 text-4xl")
              .children(
                h.span.class("w-12 shrink-0 text-right font-black text-white/40").children(String(index + 1)),
                entry.song.artworkUrl !== undefined &&
                  h.img
                    .attrs({ src: entry.song.artworkUrl, alt: "" })
                    .class("h-12 w-12 shrink-0 rounded-lg object-cover"),
                h.span.class("shrink-0 font-bold").children(entry.singer),
                h.span.class("truncate text-white/60").children(entry.song.title)
              )
          ),
          entries.length > upNextShown &&
            h.li.class("pl-18 text-3xl text-white/50").children(`+${entries.length - upNextShown} more`)
        )
  )

const formatOffset = (ms: number) => `${ms > 0 ? "+" : ""}${ms} ms`

/** The panel's words while there are no timed lines to show. */
const LyricsMessage = (h: H, text: string, note?: string) =>
  h.div
    .class("flex h-full flex-col justify-center")
    .children(
      h.p.class("text-6xl leading-tight font-black text-white/85").children(text),
      note !== undefined && h.p.class("mt-4 text-3xl text-white/50").children(note)
    )

const LyricLines = (h: H, lines: ReadonlyArray<TimedLine>) =>
  h.ol
    .attr("data-lyric-lines", "")
    .class("lyric-lines")
    .children(
      lines.map((line, i) =>
        h.li
          .key(`${i}:${line.startSeconds}`)
          .attr("data-lyric-line", "")
          .class("lyric-line flex flex-wrap gap-x-5 text-6xl leading-tight font-black")
          .children(
            line.words.map((word, w) =>
              h.span.key(`${w}`).attr("data-word", "").class("lyric-word").children(word.text)
            )
          )
      )
    )

/** The engine's state in a few words, or nothing while it plays normally. */
const playbackNote = (status: EngineStatus | undefined): string | undefined => {
  if (status === undefined) return undefined
  if (status.suspended) return "Press any key or click to turn the sound on"
  switch (status.playback._tag) {
    case "Loading":
      return "Getting the song ready…"
    case "Paused":
      return "Paused"
    case "Failed":
      return `Couldn't play this song: ${status.playback.reason}`
    default:
      return undefined
  }
}

const LyricsPanel = (
  h: H,
  options: {
    readonly entry: QueueEntry | undefined
    readonly lyrics: AsyncResult.AsyncResult<Lyrics, SongLyricsError>
    readonly status: EngineStatus | undefined
  }
) => {
  const { entry, lyrics, status } = options
  const lines =
    entry !== undefined && AsyncResult.isSuccess(lyrics)
      ? timedLines(lyrics.value.lines, entry.song.durationSeconds)
      : []
  const note = entry === undefined ? undefined : playbackNote(status)
  return h.section
    .attr("aria-label", "Lyrics")
    .class("lyrics-panel flex flex-col gap-6 rounded-3xl bg-panel/80 px-12 py-10")
    .onMount(FollowSongClock({ videoId: entry?.song.videoId ?? null, lines }))
    .children(
      h.div.class("lyrics-window").children(
        entry === undefined
          ? LyricsMessage(h, idleLyric)
          : lines.length > 0
            ? LyricLines(h, lines)
            : AsyncResult.match(lyrics, {
                onInitial: () => LyricsMessage(h, entry.song.title, "Finding the lyrics…"),
                onFailure: () => LyricsMessage(h, `♪ ${entry.song.title} ♪`, "No synced lyrics for this song"),
                onSuccess: () => LyricsMessage(h, `♪ ${entry.song.title} ♪`, "No synced lyrics for this song")
              })
      ),
      entry !== undefined &&
        h.div.class("flex items-center gap-6").children(
          h.div
            .attrs({ role: "progressbar", "aria-label": "Song progress" })
            .class("song-progress h-2 flex-1 overflow-hidden rounded-full bg-white/10")
            .children(h.div.class("song-progress-fill h-full rounded-full bg-spot")),
          note !== undefined &&
            h.p
              .attr("role", "status")
              .class(
                "shrink-0 text-2xl font-semibold",
                status?.playback._tag === "Failed" ? "text-red-200" : "text-white/70"
              )
              .children(note)
        )
    )
}

const Join = (h: H, joinUrl: string) =>
  h.aside
    .attr("aria-label", "Join")
    .class("flex w-[26rem] shrink-0 flex-col items-center gap-6 rounded-3xl bg-panel/80 p-8 text-center")
    .children(
      h.p.class("text-4xl font-black").children("Scan to sing"),
      h.div
        .class("w-full rounded-2xl bg-white p-3")
        .children(QrCode(h, { text: joinUrl, label: `Join at ${joinUrl}` })),
      h.p.class("text-2xl font-semibold break-all text-white/80").children(joinUrl.replace(/^https?:\/\//, "")),
      isLoopback(joinUrl) &&
        h.p
          .attr("role", "alert")
          .class("rounded-xl bg-red-500/20 p-3 text-lg text-red-200")
          .children("Phones can't open localhost. Load this page as /tv?join=http://<this machine's LAN IP>:<port>"),
      h.a
        .attr("href", AppRoute.TvMics.href())
        .class(
          "mt-auto cursor-auto text-sm font-medium text-white/40 underline-offset-4 transition hover:text-white/80 hover:underline"
        )
        .children("Mic settings")
    )

/** The current song's cover colors behind everything (visuals/). */
const Visuals = (h: H, current: QueueEntry | undefined) =>
  TvVisuals(h, {
    props: { cover: current?.song.artworkUrl ?? null, seed: current === undefined ? "stage" : current.id }
  })

const statusOf = (result: AsyncResult.AsyncResult<EngineStatus, never>): EngineStatus | undefined =>
  AsyncResult.isSuccess(result) ? result.value : undefined

export const TvShellNoDeps = Html.component({
  name: "TvShell",
  props: Schema.Struct({ joinUrl: Schema.String }),
  model: Schema.Struct({ showingOffset: Schema.Boolean }),
  message: TvShellMessage,
  queries: {
    queue: {
      query: LiveQueue,
      args: () => ({}),
      onChange: (result) => {
        if (!AsyncResult.isSuccess(result)) return undefined
        const head = result.value[0]
        return TvShellMessage.ChangedQueueHead({
          head: head === undefined ? null : { id: head.id, videoId: head.song.videoId }
        })
      }
    },
    playback: {
      query: PlaybackStatus,
      args: () => ({}),
      onChange: (result) => {
        const playback = statusOf(result)?.playback
        return playback?._tag === "Ended" ? TvShellMessage.EndedTrack({ trackId: playback.trackId }) : undefined
      }
    },
    lyrics: {
      query: SongLyrics,
      args: ({ queries }) => {
        const head = AsyncResult.isSuccess(queries.queue) ? queries.queue.value[0] : undefined
        return head === undefined ? undefined : { videoId: head.song.videoId }
      }
    }
  },
  // Kiosk state is all live data: nothing worth restoring from history.
  restore: false
}).make({
  init: () => ({ showingOffset: false }),
  update: {
    // Until the session flow drives playback, the TV plays whoever is at the
    // head of the queue, and stops when the queue empties.
    ChangedQueueHead: ($, { head }) => {
      const playback = statusOf($.queries.playback)?.playback
      if (head === null) {
        return playback === undefined || playback._tag === "Idle" ? $.model : $.run(StopPlayback.make())
      }
      if (playback !== undefined && trackIdOf(playback) === head.id) return $.model
      return $.run(PlayTrack.make({ trackId: head.id, videoId: head.videoId }))
    },
    EndedTrack: ($, { trackId }) => $.run(FinishEntry.make({ id: QueueEntryId.make(trackId) })),
    PressedKey: ($, { key }) => {
      const unlock = statusOf($.queries.playback)?.suspended === true ? [UnlockAudio.make()] : []
      const deltaMs = avOffsetKeys[key]
      return deltaMs === undefined
        ? $.run(...unlock)
        : $.evolve({ showingOffset: true }).run(
            ...unlock,
            AdjustAvOffset.make({ deltaMs }),
            WaitBeforeHidingOffset.make()
          )
    },
    ReleasedPointer: ($) => $.run(UnlockAudio.make()),
    CompletedWaitBeforeHidingOffset: ($) => $.evolve({ showingOffset: false })
  },
  subscriptions: ({ queries }) => [
    HtmlSubscription.onDocument("keydown", ({ key }) => TvShellMessage.PressedKey({ key })),
    statusOf(queries.playback)?.suspended === true &&
      HtmlSubscription.onDocument("pointerup", () => TvShellMessage.ReleasedPointer())
  ],
  head: () => [Head.title("Stage")],
  view: (h, model) => {
    const queue = AsyncResult.isSuccess(h.queries.queue) ? h.queries.queue.value : undefined
    const status = statusOf(h.queries.playback)
    return h.main.class("flex h-dvh cursor-none gap-12 overflow-hidden p-12").children(
      Visuals(h, queue?.[0]),
      h.div.class("flex min-w-0 flex-1 flex-col gap-10").children(
        AsyncResult.match(h.queries.queue, {
          onInitial: () => h.p.class("text-5xl text-white/60").children("Connecting to the karaoke server…"),
          onFailure: () =>
            h.p.attr("role", "alert").class("text-5xl text-red-200").children("Lost the karaoke server. Retrying…"),
          onSuccess: ({ value: queue }) => {
            const [current, ...next] = queue
            return h.div.class("flex flex-col gap-10").children(NowSinging(h, current), UpNext(h, next))
          }
        }),
        h.div.class("mt-auto").children(LyricsPanel(h, { entry: queue?.[0], lyrics: h.queries.lyrics, status }))
      ),
      Join(h, h.props.joinUrl),
      model.showingOffset &&
        status !== undefined &&
        h.p
          .attr("role", "status")
          .class("fixed top-12 left-1/2 -translate-x-1/2 rounded-2xl bg-stage/90 px-8 py-4 text-3xl font-bold")
          .children(`Lyrics offset ${formatOffset(status.avOffsetMs)}`)
    )
  }
})

export const TvShell = TvShellNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(LiveQueue.layer, SongLyrics.layer, FinishEntry.layer).pipe(
      Layer.provide(KaraokeApi.layerHttp),
      Layer.merge(PlaybackLive)
    )
  )
)

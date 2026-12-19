import { Command, Component, Head, Subscription, UiSchema } from "@effect/ui"
import { Html, HtmlSubscription } from "@effect/ui/html"
import {
  type Chart,
  type Lyrics,
  onStage,
  PlayerReport,
  type QueueEntry,
  type QueueState,
  type Stage
} from "@karaoke/api"
import { Clock, Effect, Layer, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { keyLabel } from "../domain/Key.ts"
import { chartLines, type TimedLine, timedLines } from "../domain/LyricTiming.ts"
import type { EngineStatus } from "../domain/Playback.ts"
import { type PrepLabel, prepLabel } from "../domain/Prep.ts"
import { upNext } from "../domain/Session.ts"
import { coverStyle, songByline } from "../domain/Song.ts"
import { LiveQueue } from "../queries/LiveQueue.ts"
import { PartyInfo } from "../queries/PartyInfo.ts"
import { SongChart, type SongChartError } from "../queries/SongChart.ts"
import { SongLyrics, type SongLyricsError } from "../queries/SongLyrics.ts"
import { KaraokeApi } from "../services/KaraokeApi.ts"
import { MicInputFromEngine } from "./audio/AudioEngine.ts"
import { AdjustAvOffset, PlaybackLive, PlaybackStatus, UnlockAudio } from "./audio/Playback.ts"
import { FollowSongClock } from "./FollowSongClock.ts"
import { cueDeps, cueFromDeps, cueOf, StageDirector, trackIdOf } from "./StagePlayback.ts"
import { LiveScoring } from "./scoring/LiveScoring.ts"
import { OpenScoringMics, RecordTakeScores, TvScoring } from "./scoring/TvScoring.ts"
import { ShowPulse } from "./show/ShowPulse.ts"
import { SongShows } from "./show/SongShows.ts"
import { TvJoin } from "./TvJoin.ts"
import { TvMicPanel } from "./TvMicPanel.ts"
import { PROTECT_ATTRIBUTE } from "./visuals/PaintVisuals.ts"
import { TvVisuals } from "./visuals/TvVisuals.ts"

/** How many singers in line fit along the foot of the screen. */
const upNextShown = 3

/** What the lyrics panel says while nobody is singing. */
export const idleLyric = "Grab a mic and sing it loud"

/** Keys that nudge the A/V offset calibration, in milliseconds. */
export const avOffsetKeys: Readonly<Record<string, number>> = { "[": -10, "]": 10, "{": -50, "}": 50 }

export const TvShellMessage = UiSchema.TaggedEnum({
  /** The clock, while a count-in runs. */
  Ticked: { now: Schema.Number },
  /** The player has news about the song for the server. */
  ReportedPlayback: { report: PlayerReport },
  PressedKey: { key: Schema.String },
  ReleasedPointer: {},
  CompletedWaitBeforeHidingOffset: {}
})
export type TvShellMessage = typeof TvShellMessage.Type

/** Tells the server how the song on stage is going. Best effort: the next report catches up. */
export class SendPlayerReport extends Command.Service<SendPlayerReport>()("tv/SendPlayerReport", {
  args: { report: PlayerReport },
  mode: "queue"
}) {
  static readonly layer = this.toLayer(
    KaraokeApi.useSync(
      (api) =>
        ({ report }) =>
          api
            .reportPlayback(report)
            .pipe(Effect.catch((error) => Effect.logWarning("Couldn't report playback", error.message)))
    )
  )
}

/** How long the A/V offset stays on screen after a change. */
export const WaitBeforeHidingOffset = Command.make("tv/WaitBeforeHidingOffset", { mode: "switch" }, () =>
  Effect.sleep("2500 millis").pipe(Effect.as(TvShellMessage.CompletedWaitBeforeHidingOffset()))
)

type H = Html.H<TvShellMessage>

/** Whole seconds left in a count-in, from 1 up; 0 once it's over. */
export const countdownSeconds = (startsAt: number, now: number) => Math.max(0, Math.ceil((startsAt - now) / 1000))

/**
 * Who's on stage and their song, in a slim strip over the stage so the
 * notes get the screen's full width. The count-in sits on its right; once
 * the song is over, a cheer takes the song's line, so the name keeps its room.
 */
const SongCard = (h: H, stage: Exclude<Stage, { readonly _tag: "Idle" }>, now: number | null) => {
  const { entry } = stage
  return h.div.class("mt-2 flex items-center gap-7").children(
    entry.song.artworkUrl !== undefined &&
      h.div
        .style(coverStyle(entry.song.artworkUrl))
        .class("h-28 w-28 shrink-0 rounded-2xl bg-panel bg-cover bg-center shadow-2xl ring-2 ring-white/15"),
    h.div
      .class("min-w-0 flex-1")
      .children(
        h.h2.class("singer-name truncate text-7xl leading-none font-black").children(entry.singer),
        stage._tag === "Results"
          ? h.p.class("mt-3 truncate text-4xl font-black text-spot").children(`Nice one, ${stage.entry.singer}!`)
          : h.div
              .class("mt-3 flex min-w-0 items-baseline gap-5")
              .children(
                h.p.class("min-w-0 shrink truncate text-4xl font-bold").children(entry.song.title),
                h.p.class("min-w-0 shrink truncate text-3xl text-white/60").children(songByline(entry.song)),
                entry.keyShift !== 0 &&
                  h.p
                    .class("shrink-0 rounded-full bg-glow/30 px-5 py-0.5 text-2xl font-bold")
                    .children(keyLabel(entry.keyShift))
              )
      ),
    stage._tag === "CountIn" &&
      now !== null &&
      h.p
        .attrs({ role: "timer", "aria-label": "Count-in" })
        .class("count-in shrink-0 text-[9rem] leading-none font-black text-spot tabular-nums")
        .children(String(countdownSeconds(stage.startsAt, now)))
  )
}

const stageLabel = (stage: Stage) => {
  switch (stage._tag) {
    case "Idle":
      return "Now singing"
    case "CountIn":
      return "Get ready"
    case "Singing":
      return stage.position.paused ? "Paused" : "Now singing"
    case "Results":
      return "That's a wrap"
  }
}

const prepTone: Record<PrepLabel["tone"], string> = {
  working: "text-spot",
  ready: "text-emerald-300",
  off: "text-white/50"
}

/** How far the song's backing track is: "Preparing… 40%". */
const Prep = (h: H, size: string, label: PrepLabel | undefined) =>
  label !== undefined && h.span.class("shrink-0 font-semibold", size, prepTone[label.tone]).children(label.text)

const NowSinging = (h: H, state: QueueState, now: number | null) => {
  const { stage } = state.session
  return h.section
    .attr("aria-label", "Now singing")
    .class("min-w-0 flex-1")
    .children(
      h.p.class("text-2xl font-bold tracking-[0.3em] text-glow uppercase").children(stageLabel(stage)),
      stage._tag === "Idle"
        ? h.div.class("mt-6").children(
            state.entries.length === 0
              ? h.p.class("idle-hero text-9xl leading-none font-black").children("The stage is open")
              : h.p.class("text-8xl leading-none font-black").children("Getting the next song ready…"),
            state.entries.length === 0 &&
              h.p.class("mt-8 text-5xl text-white/70").children("Scan the code to pick a song"),
            // The next song waits for its backing track: say how far it is.
            state.entries[0] !== undefined &&
              h.p.class("mt-4").children(Prep(h, "text-4xl", prepLabel(state.entries[0].prep)))
          )
        : SongCard(h, stage, now)
    )
}

/** Who sings next, along the foot of the screen. */
const UpNext = (h: H, entries: ReadonlyArray<QueueEntry>) =>
  h.section
    .attr("aria-labelledby", "up-next-heading")
    .class("flex min-w-0 items-center gap-8")
    .children(
      h.h2
        .attr("id", "up-next-heading")
        .class("shrink-0 text-xl font-bold tracking-[0.3em] text-white/60 uppercase")
        .children("Up next"),
      entries.length === 0
        ? h.p.class("text-2xl text-white/50").children("Nobody yet")
        : h.ol.class("up-next-list flex min-w-0 flex-1 items-center gap-4 overflow-hidden").children(
            entries.slice(0, upNextShown).map((entry, index) =>
              h.li
                .key(entry.id)
                .class("flex min-w-0 shrink items-center gap-4 rounded-2xl bg-panel/85 py-2 pr-6 pl-2")
                .children(
                  entry.song.artworkUrl !== undefined
                    ? h.div
                        .style(coverStyle(entry.song.artworkUrl))
                        .class("h-14 w-14 shrink-0 rounded-xl bg-white/10 bg-cover bg-center")
                    : h.span
                        .class("flex h-14 w-14 shrink-0 items-center justify-center text-2xl font-black text-white/40")
                        .children(String(index + 1)),
                  h.div
                    .class("flex min-w-0 flex-col")
                    .children(
                      h.p
                        .class("flex items-baseline gap-3")
                        .children(
                          h.span.class("min-w-0 truncate text-2xl font-bold").children(entry.singer),
                          entry.keyShift !== 0 &&
                            h.span.class("shrink-0 text-lg font-semibold text-glow").children(keyLabel(entry.keyShift))
                        ),
                      h.p
                        .class("flex min-w-0 items-baseline gap-3")
                        .children(
                          h.span.class("min-w-0 truncate text-lg text-white/60").children(entry.song.title),
                          Prep(h, "text-base", prepLabel(entry.prep))
                        )
                    )
                )
            ),
            entries.length > upNextShown &&
              h.li.class("shrink-0 text-2xl text-white/50").children(`+${entries.length - upNextShown} more`)
          )
    )

const formatOffset = (ms: number) => `${ms > 0 ? "+" : ""}${ms} ms`

/** The panel's words while there are no timed lines to show. */
const LyricsMessage = (h: H, text: string, note?: string) =>
  h.div
    .class("flex h-full flex-col items-center justify-center text-center")
    .children(
      h.p.class("line-clamp-2 text-6xl leading-tight font-black text-white/85").children(text),
      note !== undefined && h.p.class("mt-3 text-3xl text-white/50").children(note)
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
          .class("lyric-line flex flex-wrap justify-center gap-x-5 text-center text-6xl leading-tight font-black")
          .children(
            line.words.map((word, w) =>
              h.span.key(`${w}`).attr("data-word", "").class("lyric-word").children(word.text)
            )
          )
      )
    )

/**
 * The engine's state in a few words, or nothing while it plays normally (or
 * loads during the count-in, which is what the count-in is for).
 */
const playbackNote = (status: EngineStatus | undefined, entry: QueueEntry, countingIn: boolean): string | undefined => {
  if (status === undefined) return undefined
  if (status.suspended) return "Press any key or click to turn the sound on"
  const { playback } = status
  // The asked-for key wasn't there, so the song plays in its own.
  if (
    (playback._tag === "Playing" || playback._tag === "Paused") &&
    playback.trackId.startsWith(`${entry.id}/`) &&
    playback.keyShift !== entry.keyShift
  ) {
    return playback._tag === "Paused" ? "Paused · original key" : "Playing in the original key"
  }
  switch (playback._tag) {
    case "Loading":
      return countingIn ? undefined : "Getting the song ready…"
    case "Paused":
      return "Paused"
    case "Failed":
      return `Couldn't play this song: ${playback.reason}`
    default:
      return undefined
  }
}

/**
 * The song's lines to wipe: timed word by word from its chart when it has
 * one with lyrics, else LRCLIB's lines with their words spread out.
 */
const lyricLinesOf = (
  entry: QueueEntry,
  lyrics: AsyncResult.AsyncResult<Lyrics, SongLyricsError>,
  chart: AsyncResult.AsyncResult<Chart, SongChartError>
): ReadonlyArray<TimedLine> => {
  const charted = AsyncResult.isSuccess(chart) ? chartLines(chart.value) : []
  if (charted.length > 0) return charted
  return AsyncResult.isSuccess(lyrics) ? timedLines(lyrics.value.lines, entry.song.durationSeconds) : []
}

const LyricsPanel = (
  h: H,
  options: {
    readonly entry: QueueEntry | undefined
    readonly lyrics: AsyncResult.AsyncResult<Lyrics, SongLyricsError>
    readonly chart: AsyncResult.AsyncResult<Chart, SongChartError>
    readonly status: EngineStatus | undefined
    readonly countingIn: boolean
  }
) => {
  const { entry, lyrics, chart, status, countingIn } = options
  const lines = entry === undefined ? [] : lyricLinesOf(entry, lyrics, chart)
  const note = entry === undefined ? undefined : playbackNote(status, entry, countingIn)
  // A song played from a person's chart credits them.
  const madeBy = AsyncResult.isSuccess(chart) ? chart.value.madeBy : undefined
  return h.section
    .attrs({ "aria-label": "Lyrics", [PROTECT_ATTRIBUTE]: "" })
    .class("lyrics-panel flex shrink-0 flex-col gap-4 rounded-[2rem] bg-stage/75 px-12 pt-6 pb-5")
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
            .class("song-progress h-1.5 flex-1 overflow-hidden rounded-full bg-white/10")
            .children(h.div.class("song-progress-fill h-full rounded-full")),
          madeBy !== undefined && h.p.class("shrink-0 text-xl text-white/50").children(`Chart by ${madeBy}`),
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

/** The song's show behind everything, in its cover's colors (visuals/). */
const Visuals = (h: H, current: QueueEntry | undefined) =>
  TvVisuals(h, {
    props: {
      cover: current?.song.artworkUrl ?? null,
      seed: current === undefined ? "stage" : current.id,
      videoId: current?.song.videoId ?? null
    }
  })

/**
 * The key the song on stage plays in, in semitones from its own, for the
 * melody it is scored against: the key the engine reports it really plays
 * in (the asked-for key may not be there), else the key it was asked for.
 */
export const scoringKeyShift = (status: EngineStatus | undefined, stage: Stage): number => {
  if (stage._tag === "Idle") return 0
  const playback = status?.playback
  return playback !== undefined &&
    (playback._tag === "Playing" || playback._tag === "Paused") &&
    playback.trackId === trackIdOf(stage.entry.id, stage.take)
    ? playback.keyShift
    : stage.entry.keyShift
}

/** The entry on stage, once the live state has arrived. */
const onStageOf = (result: AsyncResult.AsyncResult<QueueState, never>): QueueEntry | undefined =>
  AsyncResult.isSuccess(result) ? onStage(result.value.session.stage) : undefined

const isCountingIn = (result: AsyncResult.AsyncResult<QueueState, never>): boolean =>
  AsyncResult.isSuccess(result) && result.value.session.stage._tag === "CountIn"

const isSongOver = (result: AsyncResult.AsyncResult<QueueState, never>): boolean =>
  AsyncResult.isSuccess(result) && result.value.session.stage._tag === "Results"

const statusOf = (result: AsyncResult.AsyncResult<EngineStatus, never>): EngineStatus | undefined =>
  AsyncResult.isSuccess(result) ? result.value : undefined

export const TvShellNoDeps = Html.component({
  name: "TvShell",
  props: Schema.Struct({ joinUrl: Schema.String }),
  model: Schema.Struct({
    showingOffset: Schema.Boolean,
    /** The clock as of the last tick, while a count-in runs; null before the first. */
    now: Schema.NullOr(Schema.Number)
  }),
  message: TvShellMessage,
  queries: {
    queue: { query: LiveQueue, args: () => ({}) },
    playback: { query: PlaybackStatus, args: () => ({}) },
    lyrics: {
      query: SongLyrics,
      args: ({ queries }) => {
        const current = onStageOf(queries.queue)
        return current === undefined ? undefined : { videoId: current.song.videoId }
      }
    },
    // The word timing, made with the song's backing track.
    chart: {
      query: SongChart,
      args: ({ queries }) => {
        const current = onStageOf(queries.queue)
        return current === undefined ? undefined : { videoId: current.song.videoId }
      }
    }
  },
  // Kiosk state is all live data: nothing worth restoring from history.
  restore: false
}).make({
  init: () => ({ showingOffset: false, now: null }),
  update: {
    Ticked: ($, { now }) => $.evolve({ now }),
    ReportedPlayback: ($, { report }) => $.run(SendPlayerReport.make({ report })),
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
  subscriptions: ({ queries }) => {
    const stage = AsyncResult.isSuccess(queries.queue) ? queries.queue.value.session.stage : undefined
    return [
      HtmlSubscription.onDocument("keydown", ({ key }) => TvShellMessage.PressedKey({ key })),
      statusOf(queries.playback)?.suspended === true &&
        HtmlSubscription.onDocument("pointerup", () => TvShellMessage.ReleasedPointer()),
      // The TV plays what's on stage. Each new cue (a new singer, a take, a
      // pause or resume) restarts this, and following a cue is safe to repeat.
      stage !== undefined &&
        Subscription.make("playback", cueDeps(cueOf(stage)), (deps) =>
          Stream.fromEffect(StageDirector.use((director) => director.follow(cueFromDeps(deps)))).pipe(Stream.drain)
        ),
      Subscription.make(
        "playerReports",
        Stream.unwrap(StageDirector.useSync((director) => director.reports)).pipe(
          Stream.map((report) => TvShellMessage.ReportedPlayback({ report }))
        )
      ),
      stage?._tag === "CountIn" &&
        Subscription.make("countIn", stage.startsAt, () =>
          Stream.tick("250 millis").pipe(
            Stream.mapEffect(() => Clock.currentTimeMillis),
            Stream.map((now) => TvShellMessage.Ticked({ now }))
          )
        )
    ]
  },
  head: () => [Head.title("Stage")],
  view: (h, model) => {
    const current = onStageOf(h.queries.queue)
    const status = statusOf(h.queries.playback)
    const queue = AsyncResult.isSuccess(h.queries.queue) ? h.queries.queue.value : undefined
    const stage = queue?.session.stage
    const onStageNow = stage !== undefined && stage._tag !== "Idle"
    return h.main.class("relative flex h-dvh cursor-none flex-col gap-6 overflow-hidden px-14 pt-16 pb-10").children(
      Visuals(h, current),
      AsyncResult.match(h.queries.queue, {
        onInitial: () => h.p.class("text-5xl text-white/60").children("Connecting to the karaoke server…"),
        onFailure: () =>
          h.p.attr("role", "alert").class("text-5xl text-red-200").children("Lost the karaoke server. Retrying…"),
        onSuccess: ({ value: state }) =>
          h.header
            .class("flex shrink-0 items-start gap-10")
            .children(
              NowSinging(h, state, model.now),
              TvJoin(h, { props: { joinUrl: h.props.joinUrl, compact: onStageNow } })
            )
      }),
      // The stage takes all the height the strip and the lyrics leave.
      h.div.class("flex min-h-0 flex-1 flex-col").children(
        queue !== undefined &&
          TvScoring(h, {
            props: { stage: queue.session.stage, keyShift: scoringKeyShift(status, queue.session.stage) }
          })
      ),
      LyricsPanel(h, {
        // Once the song is over its lines are done: the panel goes back to its idle words.
        entry: isSongOver(h.queries.queue) ? undefined : current,
        lyrics: h.queries.lyrics,
        chart: h.queries.chart,
        status,
        countingIn: isCountingIn(h.queries.queue)
      }),
      queue !== undefined && h.footer.class("flex shrink-0 items-center").children(UpNext(h, upNext(queue))),
      TvMicPanel(h, {}),
      model.showingOffset &&
        status !== undefined &&
        h.p
          .attr("role", "status")
          .class("fixed top-12 left-1/2 -translate-x-1/2 rounded-2xl bg-stage/90 px-8 py-4 text-3xl font-bold")
          .children(`Lyrics offset ${formatOffset(status.avOffsetMs)}`)
    )
  }
})

/**
 * Shared TV audio layer: one `AudioEngine` driving playback status,
 * `StageDirector`, `MicInput` (wired via `AudioOutputFromEngine` into the
 * engine's `master` bus alongside, not through, the `music` bus's loudness
 * gain), and the live scoring that listens to its mics.
 */
export const tvAudioLayer = LiveScoring.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(StageDirector.layerAudioEngine, MicInputFromEngine)),
  Layer.provideMerge(PlaybackLive)
)

export const TvShell = TvShellNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      LiveQueue.layer,
      PartyInfo.layer,
      SongLyrics.layer,
      SongChart.layer,
      SendPlayerReport.layer,
      OpenScoringMics.layer,
      RecordTakeScores.layer,
      // The visuals' beat, for the singing track to pulse with.
      ShowPulse.layer
    ).pipe(
      Layer.provideMerge(SongShows.layer),
      Layer.provide(KaraokeApi.layerHttp),
      // One AudioEngine for playback status, the stage's director, live mics and scoring.
      Layer.provideMerge(tvAudioLayer)
    )
  )
)

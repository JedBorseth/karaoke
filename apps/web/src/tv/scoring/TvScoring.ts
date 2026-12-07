import { Command, Subscription, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import {
  Chart,
  KeyShift,
  onStage,
  PartScore,
  QueueEntryId,
  RecordedTake,
  type SongId,
  Stage,
  scoreWord,
  Take,
  type TakeScore
} from "@karaoke/api"
import { Effect, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { MicId } from "../../audio/MicSettings.ts"
import { SongChart } from "../../queries/SongChart.ts"
import { KaraokeApi } from "../../services/KaraokeApi.ts"
import { DrawScoring } from "./DrawScoring.ts"
import { LiveScoring, MicCheck } from "./LiveScoring.ts"
import { formatScore } from "./stageStyle.ts"

/*
 * Live scoring on the TV's stage. While a song is counted in and sung, it
 * scrolls the song's notes along a 3D highway past a sing line, with each
 * mic's voice a comet drawing its trail over them, and each mic's running
 * score and combo (drawn
 * by `DrawScoring`, outside the view; see `drawStage.ts`). Once
 * the song is over (the stage's `Results`), it sends the take's scores to
 * the score book, once, and shows how it went: each mic's score, the
 * singer's best before, and the song's high scores.
 *
 * It scores only songs with a melody chart (their karaoke track is ready).
 * Without a mic it still streams the notes, and says scoring is off.
 */

/** The mics listening for one take. */
const TakeMics = Schema.Struct({ entryId: QueueEntryId, take: Take, check: MicCheck })

/** How a take went. `recorded` is what the score book kept, null when nobody sang or it couldn't be kept. */
const TakeResults = Schema.Struct({
  entryId: QueueEntryId,
  take: Take,
  parts: Schema.Array(PartScore),
  recorded: Schema.NullOr(RecordedTake),
  error: Schema.NullOr(Schema.String)
})
type TakeResults = typeof TakeResults.Type

export const TvScoringMessage = UiSchema.TaggedEnum({
  /** A take with a chart is on stage (counting in or singing). */
  StartedTake: { entryId: QueueEntryId, take: Take },
  /** A take's results are showing. */
  EndedTake: { entryId: QueueEntryId, take: Take },
  CompletedOpenScoringMics: { entryId: QueueEntryId, take: Take, check: MicCheck },
  SucceededRecordTakeScores: {
    entryId: QueueEntryId,
    take: Take,
    parts: Schema.Array(PartScore),
    recorded: Schema.NullOr(RecordedTake)
  },
  FailedRecordTakeScores: { entryId: QueueEntryId, take: Take, parts: Schema.Array(PartScore), reason: Schema.String }
})
export type TvScoringMessage = typeof TvScoringMessage.Type

/** Opens the mics and starts scoring the take against its chart. */
export class OpenScoringMics extends Command.Service<OpenScoringMics>()("tv/OpenScoringMics", {
  args: {
    entryId: QueueEntryId,
    take: Take,
    chart: Chart
  },
  success: TvScoringMessage,
  mode: "switch"
}) {
  static readonly layer = this.toLayer(
    LiveScoring.useSync(
      (scoring) =>
        ({ entryId, take, chart }) =>
          scoring
            .begin({ entryId, take, chart })
            .pipe(Effect.map((check) => TvScoringMessage.CompletedOpenScoringMics({ entryId, take, check })))
    )
  )
}

/** Ends the take's scoring and sends what was sung to the score book. */
export class RecordTakeScores extends Command.Service<RecordTakeScores>()("tv/RecordTakeScores", {
  args: { entryId: QueueEntryId, take: Take },
  success: TvScoringMessage,
  mode: "queue"
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const scoring = yield* LiveScoring
      const api = yield* KaraokeApi
      return ({ entryId, take }) =>
        Effect.gen(function* () {
          const parts = yield* scoring.finish(entryId, take)
          if (parts.length === 0) {
            return TvScoringMessage.SucceededRecordTakeScores({ entryId, take, parts, recorded: null })
          }
          return yield* api.recordScores({ entryId, take, parts }).pipe(
            Effect.match({
              onSuccess: (recorded) => TvScoringMessage.SucceededRecordTakeScores({ entryId, take, parts, recorded }),
              onFailure: (error) =>
                TvScoringMessage.FailedRecordTakeScores({
                  entryId,
                  take,
                  parts,
                  reason: error._tag === "TakeNotFinished" ? "The stage moved on." : "Couldn't reach the server."
                })
            })
          )
        })
    })
  )
}

/** The chart args for a song in a key: `keyShift` left out for the song's own key, so the lyrics share it. */
const chartArgs = (videoId: SongId, keyShift: number) => (keyShift === 0 ? { videoId } : { videoId, keyShift })

/** The take on stage while it is counted in or sung, with its chart once that has loaded. */
const singingTake = (stage: Stage, keyShift: number, chart: AsyncResult.AsyncResult<Chart, unknown>) => {
  if (stage._tag !== "CountIn" && stage._tag !== "Singing") return undefined
  // A chart still showing while the next one loads is another song's.
  const loaded =
    AsyncResult.isSuccess(chart) &&
    chart.value.videoId === stage.entry.song.videoId &&
    chart.value.keyShift === keyShift
      ? chart.value
      : undefined
  return { entryId: stage.entry.id, take: stage.take, chart: loaded }
}

const sameTake = (a: { readonly entryId: string; readonly take: number }, b: Stage) =>
  b._tag !== "Idle" && a.entryId === b.entry.id && a.take === b.take

const micName = (mic: 1 | 2) => `Mic ${mic}`

const TvScoringDef = Html.component({
  name: "TvScoring",
  props: Schema.Struct({
    stage: Stage,
    /** The key the song plays in, in semitones from its own: the chart's notes move with it. */
    keyShift: KeyShift
  }),
  model: Schema.Struct({
    mics: Schema.NullOr(TakeMics),
    results: Schema.NullOr(TakeResults)
  }),
  message: TvScoringMessage,
  queries: {
    chart: {
      query: SongChart,
      args: ({ props }) => {
        const entry = onStage(props.stage)
        return entry === undefined || props.stage._tag === "Results"
          ? undefined
          : chartArgs(entry.song.videoId, props.keyShift)
      }
    }
  },
  // Scores live in the score book; nothing to restore from history.
  restore: false
})

type H = Html.H<TvScoringMessage>

const micLabel = (mic: MicId) => (mic === "mic1" ? "Mic 1" : "Mic 2")

/**
 * The stage: the 3D highway `DrawScoring` scrolls the song along, on a
 * canvas over the whole screen behind the page (`canvas[data-track]`),
 * aimed so the lanes on the sing line fill this section (`[data-aim]`);
 * over it, a card for each mic with its score, combo and line rating. The
 * flat canvas inside the aim is for a TV without WebGL.
 */
const Lanes = (h: H, take: { readonly entryId: QueueEntryId; readonly take: number }, check: MicCheck | undefined) =>
  h.section
    .attr("aria-label", "Pitch")
    .class("relative flex min-h-0 flex-1 flex-col")
    .onMount(DrawScoring({ entryId: take.entryId, take: take.take }))
    .children(
      check?._tag === "Listening" &&
        h.ul
          .attr("aria-label", "Scores")
          .class("stage-hud")
          .children(
            check.mics.map((mic) =>
              h.li
                .key(mic)
                .attr("data-mic", mic)
                .class("stage-hud-row")
                .children(
                  h.span.class("stage-hud-mic").children(micLabel(mic)),
                  h.span.attr("data-score", "").class("stage-hud-score").children("0"),
                  h.span.attr("data-combo", "").class("stage-hud-combo"),
                  h.span.attr("data-rating", "").class("stage-hud-rating")
                )
            )
          ),
      check?._tag === "NoMic" &&
        h.p
          .attr("role", "status")
          .class("absolute top-0 right-0 z-10 rounded-2xl bg-stage/85 px-5 py-1 text-2xl text-white/60")
          .children("No mic connected: singing isn't scored"),
      h.div
        .attr("data-aim", "")
        .class("relative min-h-0 flex-1")
        .children(h.canvas.attrs({ "data-flat": "", "aria-hidden": "true" }).class("stage-flat")),
      h.canvas.attrs({ "data-track": "", "aria-hidden": "true" }).class("stage-track")
    )

const BestNote = (h: H, recorded: RecordedTake) => {
  const { previousBest, take } = recorded
  const text =
    previousBest === null
      ? `First time ${take.singer} sang this one`
      : take.score > previousBest
        ? `New personal best! Up from ${formatScore(previousBest)}`
        : `${take.singer}'s best: ${formatScore(previousBest)}`
  return h.p.class("text-3xl font-semibold text-spot").children(text)
}

const SongTop = (h: H, recorded: RecordedTake) =>
  recorded.songTop.length > 0 &&
  h.div.children(
    h.h3.class("text-xl font-bold tracking-[0.3em] text-white/60 uppercase").children("Song high scores"),
    h.ol
      .attr("aria-label", "Song high scores")
      .class("mt-2 flex flex-col gap-1 text-3xl")
      .children(
        recorded.songTop.map((kept: TakeScore, index) => {
          const mine = kept.entryId === recorded.take.entryId && kept.take === recorded.take.take
          return h.li
            .key(`${kept.entryId}/${kept.take}`)
            .class("flex gap-6", mine ? "font-black text-spot" : "text-white/80")
            .children(
              h.span.class("w-8 text-right text-white/40").children(String(index + 1)),
              h.span.class("min-w-0 flex-1 truncate").children(kept.singer),
              h.span.class("tabular-nums").children(formatScore(kept.score))
            )
        })
      )
  )

const Results = (h: H, results: TakeResults) =>
  h.section
    .attr("aria-label", "Results")
    .class("results-card m-auto flex w-full max-w-[96rem] gap-12 rounded-[2.5rem] bg-panel/95 px-14 py-12")
    .children(
      h.div.class("flex min-w-0 flex-1 flex-col gap-4").children(
        results.parts.map((part) =>
          h.div
            .key(String(part.mic))
            .class("flex items-baseline gap-6")
            .children(
              results.parts.length > 1 && h.span.class("text-2xl text-white/60 uppercase").children(micName(part.mic)),
              h.span.class("text-8xl font-black tabular-nums").children(formatScore(part.score)),
              h.span.class("text-4xl font-bold text-glow").children(scoreWord(part.score)),
              h.span.class("text-2xl text-white/60").children(`${part.perfectLines} of ${part.lines} lines perfect`)
            )
        ),
        results.recorded !== null && BestNote(h, results.recorded),
        results.error !== null &&
          h.p.attr("role", "alert").class("text-2xl text-red-200").children(`Couldn't keep the score: ${results.error}`)
      ),
      results.recorded !== null && h.div.class("w-[28rem] shrink-0").children(SongTop(h, results.recorded))
    )

/**
 * Its Commands (`OpenScoringMics`, `RecordTakeScores`), `SongChart` and the
 * `LiveScoring` and `AudioEngine` its drawing reads come from the TV's layer.
 */
export const TvScoring = TvScoringDef.make({
  init: () => ({ mics: null, results: null }),
  update: {
    StartedTake: ($, { entryId, take }) => {
      const singing = singingTake($.props.stage, $.props.keyShift, $.queries.chart)
      if (
        singing === undefined ||
        singing.chart === undefined ||
        singing.entryId !== entryId ||
        singing.take !== take
      ) {
        return $.model
      }
      return $.run(OpenScoringMics.make({ entryId, take, chart: singing.chart }))
    },
    CompletedOpenScoringMics: ($, { entryId, take, check }) => $.evolve({ mics: { entryId, take, check } }),
    EndedTake: ($, { entryId, take }) => $.evolve({ results: null }).run(RecordTakeScores.make({ entryId, take })),
    SucceededRecordTakeScores: ($, { entryId, take, parts, recorded }) =>
      $.evolve({ results: { entryId, take, parts, recorded, error: null } }),
    FailedRecordTakeScores: ($, { entryId, take, parts, reason }) =>
      $.evolve({ results: { entryId, take, parts, recorded: null, error: reason } })
  },
  subscriptions: ({ props, queries }) => {
    const { stage } = props
    const singing = singingTake(stage, props.keyShift, queries.chart)
    return [
      singing !== undefined &&
        singing.chart !== undefined &&
        Subscription.make("take", `${singing.entryId}/${singing.take}/${props.keyShift}`, () =>
          Stream.make(TvScoringMessage.StartedTake({ entryId: singing.entryId, take: singing.take }))
        ),
      stage._tag === "Results" &&
        Subscription.make("results", `${stage.entry.id}/${stage.take}`, () =>
          Stream.make(TvScoringMessage.EndedTake({ entryId: stage.entry.id, take: stage.take }))
        )
    ]
  },
  view: (h, model) => {
    const { stage } = h.props
    const singing = singingTake(stage, h.props.keyShift, h.queries.chart)
    if (singing !== undefined && singing.chart !== undefined) {
      const mics = model.mics !== null && sameTake(model.mics, stage) ? model.mics.check : undefined
      return Lanes(h, singing, mics)
    }
    // Nobody sang (or there's no mic): the stage's own "Nice one" is enough.
    if (stage._tag === "Results" && model.results !== null && sameTake(model.results, stage)) {
      if (model.results.parts.length > 0) return Results(h, model.results)
    }
    return h.div.class("hidden")
  }
})

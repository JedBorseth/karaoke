import { Command, Component, Head, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import {
  type HighScores as HighScoresState,
  KeyShift,
  type QueueEntry,
  QueueEntryId,
  QueueEntry as QueueEntrySchema,
  type QueueState,
  type Song,
  SongId,
  type Stage
} from "@karaoke/api"
import { Effect, Layer, Schema } from "effect"
import { KeyValueStore } from "effect/persistence"
import { AsyncResult } from "effect/reactivity"
import { canStepKey, keyLabel, stepKey } from "../domain/Key.ts"
import { type PrepLabel, prepLabel } from "../domain/Prep.ts"
import { sameSinger } from "../domain/Queue.ts"
import { describeStatus, singerStatus, upNext } from "../domain/Session.ts"
import { coverStyle, songByline } from "../domain/Song.ts"
import { HighScores } from "../queries/HighScores.ts"
import { LiveQueue } from "../queries/LiveQueue.ts"
import { SearchSongs } from "../queries/SearchSongs.ts"
import { KaraokeApi, type StageControl } from "../services/KaraokeApi.ts"
import { singerNameKey } from "./SingerName.ts"

const Notice = Schema.Struct({
  tone: Schema.Literals(["success", "error"]),
  text: Schema.String
})

export const PhonePageMessage = UiSchema.TaggedEnum({
  UpdatedSinger: { name: Schema.String },
  UpdatedSearch: { text: Schema.String },
  /** The key for the next song added, a semitone down (-1) or up (1). */
  ClickedStepKey: { step: Schema.Literals([-1, 1]) },
  ClickedAddSong: { songId: SongId, title: Schema.String },
  SucceededEnqueueSong: { entry: QueueEntrySchema },
  FailedEnqueueSong: { reason: Schema.String },
  ClickedPause: {},
  ClickedResume: {},
  ClickedSkip: {},
  ClickedRestart: {},
  ClickedMoveUp: { id: QueueEntryId },
  ClickedMoveDown: { id: QueueEntryId },
  ClickedRemove: { id: QueueEntryId },
  ClickedSetEntryKey: { id: QueueEntryId, keyShift: KeyShift },
  SucceededHostControl: {},
  FailedHostControl: { reason: Schema.String }
})
export type PhonePageMessage = typeof PhonePageMessage.Type

/** Puts the singer in line with a song, in their key. The live queue shows the result. */
export class EnqueueSong extends Command.Service<EnqueueSong>()("phone/EnqueueSong", {
  args: { singer: Schema.String, songId: SongId, keyShift: KeyShift },
  success: PhonePageMessage,
  mode: "queue"
}) {
  static readonly layer = this.toLayer(
    KaraokeApi.useSync(
      (api) => (input) =>
        api.enqueue(input).pipe(
          Effect.match({
            onSuccess: (entry) => PhonePageMessage.SucceededEnqueueSong({ entry }),
            onFailure: (error) =>
              PhonePageMessage.FailedEnqueueSong({
                reason:
                  error._tag === "SongNotFound"
                    ? "That song isn't in the catalog anymore."
                    : error._tag === "KeyChangeUnavailable"
                      ? noKeyChange
                      : error._tag === "TooManySongs"
                        ? `You have ${error.limit} songs waiting already. Add another once one is sung.`
                        : "Couldn't reach the karaoke server. Try again."
              })
          })
        )
    )
  )
}

const noKeyChange = "This karaoke server can't change keys. Add it in the original key."

const StageControlSchema = Schema.Literals(["pause", "resume", "skip", "restart"])

const hostFailure = (error: { readonly _tag: string }) =>
  PhonePageMessage.FailedHostControl({
    reason:
      error._tag === "ApiUnavailable"
        ? "Couldn't reach the karaoke server. Try again."
        : "The stage moved on before that reached it."
  })

/** A host control for whoever is on stage. The live session shows the result. */
export class ControlStage extends Command.Service<ControlStage>()("phone/ControlStage", {
  args: { control: StageControlSchema },
  success: PhonePageMessage,
  mode: "queue"
}) {
  static readonly layer = this.toLayer(
    KaraokeApi.useSync(
      (api) =>
        ({ control }: { readonly control: StageControl }) =>
          api.controlStage(control).pipe(
            Effect.match({
              onSuccess: () => PhonePageMessage.SucceededHostControl(),
              onFailure: hostFailure
            })
          )
    )
  )
}

/** Reorders the queue: `id` goes just before `before`, or last. */
export class MoveQueueEntry extends Command.Service<MoveQueueEntry>()("phone/MoveQueueEntry", {
  args: { id: QueueEntryId, before: Schema.NullOr(QueueEntryId) },
  success: PhonePageMessage,
  mode: "queue"
}) {
  static readonly layer = this.toLayer(
    KaraokeApi.useSync(
      (api) =>
        ({ id, before }) =>
          api
            .moveEntry(id, before)
            .pipe(Effect.match({ onSuccess: () => PhonePageMessage.SucceededHostControl(), onFailure: hostFailure }))
    )
  )
}

/** Takes an entry out of the queue. */
export class RemoveQueueEntry extends Command.Service<RemoveQueueEntry>()("phone/RemoveQueueEntry", {
  args: { id: QueueEntryId },
  success: PhonePageMessage,
  mode: "queue"
}) {
  static readonly layer = this.toLayer(
    KaraokeApi.useSync(
      (api) =>
        ({ id }) =>
          api
            .removeEntry(id)
            .pipe(Effect.match({ onSuccess: () => PhonePageMessage.SucceededHostControl(), onFailure: hostFailure }))
    )
  )
}

/** Moves a queued entry's song to another key. The live queue shows the result. */
export class SetEntryKey extends Command.Service<SetEntryKey>()("phone/SetEntryKey", {
  args: { id: QueueEntryId, keyShift: KeyShift },
  success: PhonePageMessage,
  mode: "queue"
}) {
  static readonly layer = this.toLayer(
    KaraokeApi.useSync(
      (api) =>
        ({ id, keyShift }) =>
          api.setKey(id, keyShift).pipe(
            Effect.match({
              onSuccess: () => PhonePageMessage.SucceededHostControl(),
              onFailure: (error) =>
                PhonePageMessage.FailedHostControl({
                  reason:
                    error._tag === "EntryOnStage"
                      ? "That song is on stage already: its key is set."
                      : error._tag === "KeyChangeUnavailable"
                        ? noKeyChange
                        : error._tag === "QueueEntryNotFound"
                          ? "That song isn't in the queue anymore."
                          : "Couldn't reach the karaoke server. Try again."
                })
            })
          )
    )
  )
}

/**
 * Where `id` goes to move one place up (`-1`) or down (`1`) among the singers
 * waiting: the entry to put it before, or null for the end. `undefined`
 * when it can't move that way.
 */
export const moveTarget = (
  waiting: ReadonlyArray<QueueEntry>,
  id: QueueEntryId,
  direction: -1 | 1
): { readonly before: QueueEntryId | null } | undefined => {
  const index = waiting.findIndex((entry) => entry.id === id)
  if (index === -1) return undefined
  if (direction === -1) {
    const previous = waiting[index - 1]
    return previous === undefined ? undefined : { before: previous.id }
  }
  if (index === waiting.length - 1) return undefined
  return { before: waiting[index + 2]?.id ?? null }
}

/** Remembers the singer's name on this phone. Best effort: storage may be off. */
export class SaveSingerName extends Command.Service<SaveSingerName>()("phone/SaveSingerName", {
  args: { name: Schema.String }
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* KeyValueStore.KeyValueStore
      return ({ name }) => store.set(singerNameKey, name).pipe(Effect.ignore)
    })
  )
}

const PhonePageDef = Html.component({
  name: "PhonePage",
  // A seed: the name remembered on this phone, read before the app mounts.
  props: Schema.Struct({ initialSinger: Schema.String }),
  model: Schema.Struct({
    singer: Schema.String,
    search: Schema.String,
    /** The key for the next song added, in semitones from the song's own. */
    keyShift: KeyShift,
    notice: Schema.NullOr(Notice)
  }),
  message: PhonePageMessage,
  queries: {
    songs: { query: SearchSongs, debounce: "250 millis", args: ({ model }) => ({ search: model.search }) },
    queue: { query: LiveQueue, args: () => ({}) },
    scores: { query: HighScores, args: () => ({}) }
  }
})

const SongRow = (h: Html.H<PhonePageMessage>, song: Song) =>
  h.li
    .key(song.videoId)
    .class("flex items-center gap-3 rounded-2xl bg-panel px-4 py-3")
    .children(
      song.artworkUrl !== undefined &&
        h.div.style(coverStyle(song.artworkUrl)).class("h-12 w-12 shrink-0 rounded-lg bg-white/10 bg-cover bg-center"),
      h.div
        .class("min-w-0 flex-1")
        .children(
          h.p.class("truncate text-lg font-semibold").children(song.title),
          h.p.class("truncate text-sm text-white/60").children(songByline(song))
        ),
      h.button
        .attrs({ type: "button", "aria-label": `Add ${song.title}` })
        .class(
          "shrink-0 rounded-full bg-spot px-5 py-2 text-base font-bold text-stage active:scale-95 disabled:opacity-50"
        )
        .disabled(h.isRunning(EnqueueSong))
        .on("click", PhonePageMessage.ClickedAddSong({ songId: song.videoId, title: song.title }))
        .children("Add")
    )

const iconButton = (h: Html.H<PhonePageMessage>, label: string, text: string) =>
  h.button
    .attrs({ type: "button", "aria-label": label })
    .class(
      "flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-line text-lg font-bold active:scale-95 disabled:opacity-30"
    )
    .children(text)

const prepTone: Record<PrepLabel["tone"], string> = {
  working: "bg-spot/15 text-spot",
  ready: "bg-emerald-500/20 text-emerald-200",
  off: "bg-white/10 text-white/60"
}

/** How far the song's backing track is: "Preparing… 40%". */
const PrepBadge = (h: Html.H<PhonePageMessage>, label: PrepLabel | undefined) =>
  label !== undefined &&
  h.span
    .class("inline-block rounded-full px-3 py-0.5 text-xs font-semibold whitespace-nowrap", prepTone[label.tone])
    .children(label.text)

const smallKeyButton = (h: Html.H<PhonePageMessage>, label: string, text: string) =>
  h.button
    .attrs({ type: "button", "aria-label": label })
    .class(
      "flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-line text-base font-bold active:scale-95 disabled:opacity-30"
    )
    .children(text)

/**
 * The entry's key: a badge when it's moved, and for the singer's own entry
 * a semitone down and up.
 */
const EntryKey = (h: Html.H<PhonePageMessage>, entry: QueueEntry, mine: boolean, busy: boolean) => {
  const badge = h.span
    .class("inline-block rounded-full bg-glow/20 px-3 py-0.5 text-xs font-semibold whitespace-nowrap text-white/90")
    .children(keyLabel(entry.keyShift))
  if (!mine) return entry.keyShift !== 0 && badge
  const step = (direction: -1 | 1) =>
    PhonePageMessage.ClickedSetEntryKey({ id: entry.id, keyShift: stepKey(entry.keyShift, direction) })
  return h.span
    .attrs({ role: "group", "aria-label": `Key for ${entry.song.title}` })
    .class("inline-flex items-center gap-1")
    .children(
      smallKeyButton(h, `Lower ${entry.song.title} a semitone`, "−")
        .disabled(busy || !canStepKey(entry.keyShift, -1))
        .on("click", step(-1)),
      badge,
      smallKeyButton(h, `Raise ${entry.song.title} a semitone`, "+")
        .disabled(busy || !canStepKey(entry.keyShift, 1))
        .on("click", step(1))
    )
}

/** The key for the next song added. */
const KeyPicker = (h: Html.H<PhonePageMessage>, keyShift: number) =>
  h.div
    .attrs({ role: "group", "aria-label": "Key for your song" })
    .class("mb-3 flex items-center gap-3 rounded-2xl bg-panel px-4 py-2")
    .children(
      h.span.class("flex-1 text-sm text-white/60").children("Sing it in"),
      iconButton(h, "Key down a semitone", "−")
        .disabled(!canStepKey(keyShift, -1))
        .on("click", PhonePageMessage.ClickedStepKey({ step: -1 })),
      h.span
        .attrs({ "aria-live": "polite" })
        .class("w-28 text-center font-semibold", keyShift === 0 ? "text-white/80" : "text-spot")
        .children(keyLabel(keyShift)),
      iconButton(h, "Key up a semitone", "+")
        .disabled(!canStepKey(keyShift, 1))
        .on("click", PhonePageMessage.ClickedStepKey({ step: 1 }))
    )

const QueueRow = (
  h: Html.H<PhonePageMessage>,
  entry: QueueEntry,
  index: number,
  count: number,
  mine: boolean,
  busy: boolean
) =>
  h.li
    .key(entry.id)
    .class("flex flex-col gap-2 rounded-2xl px-4 py-3", mine ? "bg-glow/20 ring-1 ring-glow" : "bg-panel")
    .children(
      h.div.class("flex items-center gap-3").children(
        h.span.class("w-8 shrink-0 text-center text-xl font-black text-white/50").children(String(index + 1)),
        h.div
          .class("min-w-0 flex-1")
          .children(
            h.p.class("truncate font-semibold").children(mine ? `${entry.singer} (you)` : entry.singer),
            h.p.class("truncate text-sm text-white/60").children(`${entry.song.title} · ${songByline(entry.song)}`)
          ),
        iconButton(h, `Move ${entry.singer}'s ${entry.song.title} up`, "↑")
          .disabled(busy || index === 0)
          .on("click", PhonePageMessage.ClickedMoveUp({ id: entry.id })),
        iconButton(h, `Move ${entry.singer}'s ${entry.song.title} down`, "↓")
          .disabled(busy || index === count - 1)
          .on("click", PhonePageMessage.ClickedMoveDown({ id: entry.id })),
        iconButton(h, `Remove ${entry.singer}'s ${entry.song.title}`, "✕")
          .disabled(busy)
          .on("click", PhonePageMessage.ClickedRemove({ id: entry.id }))
      ),
      // On a line of its own, so the key buttons never slide under the row's buttons on a narrow phone.
      h.div
        .class("flex flex-wrap items-center gap-2 pl-11 empty:hidden")
        .children(EntryKey(h, entry, mine, busy), PrepBadge(h, prepLabel(entry.prep)))
    )

const stagePhase = (stage: Exclude<Stage, { readonly _tag: "Idle" }>) => {
  switch (stage._tag) {
    case "CountIn":
      return "Getting ready"
    case "Singing":
      return stage.position.paused ? "Paused" : "Singing"
    case "Results":
      return "Finished"
  }
}

const hostButton = (h: Html.H<PhonePageMessage>, text: string) =>
  h.button
    .attr("type", "button")
    .class("flex-1 rounded-full bg-line px-4 py-2 text-base font-bold active:scale-95 disabled:opacity-50")
    .children(text)

const NowSinging = (h: Html.H<PhonePageMessage>, stage: Stage, singer: string, busy: boolean) => {
  if (stage._tag === "Idle") return h.p.class("text-white/60").children("Nobody's on stage.")
  const { entry } = stage
  const mine = sameSinger(entry.singer, singer)
  return h.div
    .class("flex flex-col gap-3 rounded-2xl px-4 py-3", mine ? "bg-glow/20 ring-1 ring-glow" : "bg-panel")
    .children(
      h.div
        .class("flex items-center gap-3")
        .children(
          h.span.class("w-8 shrink-0 text-center text-xl font-black text-spot").children("▶"),
          h.div
            .class("min-w-0 flex-1")
            .children(
              h.p.class("truncate font-semibold").children(mine ? `${entry.singer} (you)` : entry.singer),
              h.p.class("truncate text-sm text-white/60").children(`${entry.song.title} · ${songByline(entry.song)}`)
            ),
          h.span.class("shrink-0 text-sm font-bold text-spot uppercase").children(stagePhase(stage))
        ),
      h.div
        .attrs({ role: "group", "aria-label": "Host controls" })
        .class("flex gap-2")
        .children(
          stage._tag === "Singing" &&
            (stage.position.paused
              ? hostButton(h, "Resume").disabled(busy).on("click", PhonePageMessage.ClickedResume())
              : hostButton(h, "Pause").disabled(busy).on("click", PhonePageMessage.ClickedPause())),
          hostButton(h, "Restart").disabled(busy).on("click", PhonePageMessage.ClickedRestart()),
          hostButton(h, "Skip").disabled(busy).on("click", PhonePageMessage.ClickedSkip())
        )
    )
}

const sectionTitle = (h: Html.H<PhonePageMessage>, id: string, text: string) =>
  h.h2.attr("id", id).class("mb-3 text-sm font-bold tracking-widest text-white/50 uppercase").children(text)

/** The score book's best takes, the singer's own picked out. */
const HighScoresList = (h: Html.H<PhonePageMessage>, scores: HighScoresState, singer: string) =>
  scores.top.length === 0
    ? h.p.class("text-white/60").children("No scores yet. Sing a song to the end to get on the board!")
    : h.ol
        .attr("aria-label", "High scores")
        .class("flex flex-col gap-2")
        .children(
          scores.top.map((take, index) =>
            h.li
              .key(`${take.entryId}/${take.take}`)
              .class(
                "flex items-center gap-3 rounded-2xl border px-4 py-3",
                sameSinger(take.singer, singer) ? "border-spot/60 bg-spot/10" : "border-line bg-panel"
              )
              .children(
                h.span.class("w-6 shrink-0 text-right font-black text-white/40").children(String(index + 1)),
                h.div
                  .class("min-w-0 flex-1")
                  .children(
                    h.p.class("truncate font-bold").children(take.singer),
                    h.p.class("truncate text-sm text-white/60").children(take.song.title)
                  ),
                h.div
                  .class("shrink-0 text-right")
                  .children(
                    h.p.class("font-black text-spot tabular-nums").children(take.score.toLocaleString("en-US")),
                    h.p.class("text-xs text-white/50").children(take.word)
                  )
              )
          )
        )

const liveState = (result: AsyncResult.AsyncResult<QueueState, unknown>) =>
  AsyncResult.isSuccess(result) ? result.value : undefined

const phonePageView = PhonePageDef.view((h, model) => {
  const state: QueueState | undefined = AsyncResult.isSuccess(h.queries.queue) ? h.queries.queue.value : undefined
  const status = state === undefined ? undefined : singerStatus(state, model.singer)
  const busy =
    h.isRunning(ControlStage) ||
    h.isRunning(MoveQueueEntry) ||
    h.isRunning(RemoveQueueEntry) ||
    h.isRunning(SetEntryKey)

  return h.main.class("mx-auto flex min-h-dvh max-w-xl flex-col gap-8 px-4 pt-6 pb-16").children(
    h.header.children(
      h.h1.class("text-3xl font-black tracking-tight").children("🎤 Karaoke"),
      h.p
        .attr("role", "status")
        .class(
          "mt-1 text-lg",
          status === undefined
            ? "text-white/60"
            : status._tag === "Waiting" && status.place > 1
              ? "font-semibold text-spot"
              : "rounded-2xl bg-spot px-4 py-3 text-xl font-black text-stage"
        )
        .children(status === undefined ? "Pick a song to get in line." : describeStatus(status))
    ),

    h.section.attr("aria-labelledby", "singer-heading").children(
      sectionTitle(h, "singer-heading", "Your name"),
      h.input
        .attrs({
          type: "text",
          "aria-label": "Your name",
          placeholder: "Name for the big screen",
          autocomplete: "nickname",
          maxlength: "40"
        })
        .class("w-full rounded-2xl border border-line bg-panel px-4 py-3 text-lg outline-none focus:border-spot")
        .value(model.singer)
        .on("input", ({ value }) => PhonePageMessage.UpdatedSinger({ name: value }))
    ),

    model.notice !== null &&
      h.p
        .attr("role", model.notice.tone === "error" ? "alert" : "status")
        .class(
          // Stays in sight, and readable over the songs, for someone adding one from far down the list.
          "sticky top-3 z-10 rounded-2xl px-4 py-3 font-semibold shadow-xl",
          model.notice.tone === "error" ? "bg-red-950 text-red-200" : "bg-emerald-950 text-emerald-200"
        )
        .children(model.notice.text),

    h.section.attr("aria-labelledby", "songs-heading").children(
      sectionTitle(h, "songs-heading", "Find a song"),
      h.input
        .attrs({ type: "search", "aria-label": "Search songs", placeholder: "Title or artist" })
        .class("mb-3 w-full rounded-2xl border border-line bg-panel px-4 py-3 text-lg outline-none focus:border-spot")
        .value(model.search)
        .on("input", ({ value }) => PhonePageMessage.UpdatedSearch({ text: value })),
      KeyPicker(h, model.keyShift),
      AsyncResult.match(h.queries.songs, {
        onInitial: () => h.p.class("text-white/60").children("Loading songs…"),
        onFailure: () => h.p.attr("role", "alert").class("text-red-200").children("Couldn't load songs."),
        onSuccess: ({ value: songs, waiting }) =>
          songs.length === 0
            ? h.p.class("text-white/60").children("No songs match.")
            : h.ul
                .attrs({ "aria-label": "Songs", "aria-busy": `${waiting}` })
                .class("flex flex-col gap-2")
                .children(songs.map((song) => SongRow(h, song)))
      })
    ),

    h.section
      .attr("aria-labelledby", "stage-heading")
      .children(
        sectionTitle(h, "stage-heading", "On stage"),
        state === undefined
          ? h.p.class("text-white/60").children("Connecting…")
          : NowSinging(h, state.session.stage, model.singer, busy)
      ),

    h.section.attr("aria-labelledby", "queue-heading").children(
      sectionTitle(h, "queue-heading", "Up next"),
      state === undefined
        ? h.p.class("text-white/60").children("Connecting…")
        : (() => {
            const waiting = upNext(state)
            return waiting.length === 0
              ? h.p.class("text-white/60").children("Nobody's in line yet. Be the first!")
              : h.ol
                  .attr("aria-label", "Queue")
                  .class("flex flex-col gap-2")
                  .children(
                    waiting.map((entry, index) =>
                      QueueRow(h, entry, index, waiting.length, sameSinger(entry.singer, model.singer), busy)
                    )
                  )
          })()
    ),

    h.section.attr("aria-labelledby", "scores-heading").children(
      sectionTitle(h, "scores-heading", "High scores"),
      AsyncResult.match(h.queries.scores, {
        onInitial: () => h.p.class("text-white/60").children("Connecting…"),
        onFailure: () => h.p.class("text-white/60").children("Connecting…"),
        onSuccess: ({ value }) => HighScoresList(h, value, model.singer)
      })
    )
  )
})

/** Move an entry one place up or down among the waiting singers, if it can go. */
const moveBy = (state: QueueState | undefined, id: QueueEntryId, direction: -1 | 1) => {
  const target = state === undefined ? undefined : moveTarget(upNext(state), id, direction)
  return target === undefined ? undefined : MoveQueueEntry.make({ id, before: target.before })
}

export const PhonePageNoDeps = PhonePageDef.make({
  init: ($) => ({ singer: $.props.initialSinger, search: "", keyShift: 0, notice: null }),
  update: {
    UpdatedSinger: ($, { name }) => $.evolve({ singer: name, notice: null }),
    UpdatedSearch: ($, { text }) => $.evolve({ search: text }),
    ClickedStepKey: ($, { step }) => $.evolve({ keyShift: stepKey($.model.keyShift, step) }),
    ClickedAddSong: ($, { songId }) => {
      const singer = $.model.singer.trim()
      if (singer === "") {
        return $.evolve({ notice: { tone: "error", text: "Enter your name first." } })
      }
      return $.evolve({ notice: null }).run(
        EnqueueSong.make({ singer, songId, keyShift: $.model.keyShift }),
        SaveSingerName.make({ name: singer })
      )
    },
    // The next song starts in the original key again.
    SucceededEnqueueSong: ($, { entry }) =>
      $.evolve({
        keyShift: 0,
        notice: {
          tone: "success",
          text: `Added “${entry.song.title}”${entry.keyShift === 0 ? "" : ` (${keyLabel(entry.keyShift)})`}. See you on stage!`
        }
      }),
    FailedEnqueueSong: ($, { reason }) => $.evolve({ notice: { tone: "error", text: reason } }),
    ClickedPause: ($) => $.evolve({ notice: null }).run(ControlStage.make({ control: "pause" })),
    ClickedResume: ($) => $.evolve({ notice: null }).run(ControlStage.make({ control: "resume" })),
    ClickedSkip: ($) => $.evolve({ notice: null }).run(ControlStage.make({ control: "skip" })),
    ClickedRestart: ($) => $.evolve({ notice: null }).run(ControlStage.make({ control: "restart" })),
    ClickedMoveUp: ($, { id }) => {
      const move = moveBy(liveState($.queries.queue), id, -1)
      return move === undefined ? $.model : $.evolve({ notice: null }).run(move)
    },
    ClickedMoveDown: ($, { id }) => {
      const move = moveBy(liveState($.queries.queue), id, 1)
      return move === undefined ? $.model : $.evolve({ notice: null }).run(move)
    },
    ClickedRemove: ($, { id }) => $.evolve({ notice: null }).run(RemoveQueueEntry.make({ id })),
    ClickedSetEntryKey: ($, { id, keyShift }) => $.evolve({ notice: null }).run(SetEntryKey.make({ id, keyShift })),
    // The live queue shows what changed.
    SucceededHostControl: ($) => $.model,
    FailedHostControl: ($, { reason }) => $.evolve({ notice: { tone: "error", text: reason } })
  },
  head: () => [Head.title("Pick a song")],
  view: phonePageView
})

export const PhonePage = PhonePageNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      SearchSongs.layer,
      LiveQueue.layer,
      HighScores.layer,
      EnqueueSong.layer,
      ControlStage.layer,
      MoveQueueEntry.layer,
      RemoveQueueEntry.layer,
      SetEntryKey.layer
    ).pipe(Layer.provide(KaraokeApi.layerHttp), Layer.merge(SaveSingerName.layer))
  )
)

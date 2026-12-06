import { Command, Component, Head, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { type QueueEntry, QueueEntry as QueueEntrySchema, type Song, SongId } from "@karaoke/api"
import { Effect, Layer, Schema } from "effect"
import { KeyValueStore } from "effect/persistence"
import { AsyncResult } from "effect/reactivity"
import { describePlace, placeInLine, sameSinger } from "../domain/Queue.ts"
import { songByline } from "../domain/Song.ts"
import { LiveQueue } from "../queries/LiveQueue.ts"
import { SearchSongs } from "../queries/SearchSongs.ts"
import { KaraokeApi } from "../services/KaraokeApi.ts"
import { singerNameKey } from "./SingerName.ts"

const Notice = Schema.Struct({
  tone: Schema.Literals(["success", "error"]),
  text: Schema.String
})

export const PhonePageMessage = UiSchema.TaggedEnum({
  UpdatedSinger: { name: Schema.String },
  UpdatedSearch: { text: Schema.String },
  ClickedAddSong: { songId: SongId, title: Schema.String },
  SucceededEnqueueSong: { entry: QueueEntrySchema },
  FailedEnqueueSong: { reason: Schema.String }
})
export type PhonePageMessage = typeof PhonePageMessage.Type

/** Puts the singer in line with a song. The live queue shows the result. */
export class EnqueueSong extends Command.Service<EnqueueSong>()("phone/EnqueueSong", {
  args: { singer: Schema.String, songId: SongId },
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
                    : "Couldn't reach the karaoke server. Try again."
              })
          })
        )
    )
  )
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
    notice: Schema.NullOr(Notice)
  }),
  message: PhonePageMessage,
  queries: {
    songs: { query: SearchSongs, debounce: "250 millis", args: ({ model }) => ({ search: model.search }) },
    queue: { query: LiveQueue, args: () => ({}) }
  }
})

const SongRow = (h: Html.H<PhonePageMessage>, song: Song) =>
  h.li
    .key(song.videoId)
    .class("flex items-center gap-3 rounded-2xl bg-panel px-4 py-3")
    .children(
      song.artworkUrl !== undefined &&
        h.img
          .attrs({ src: song.artworkUrl, alt: "", loading: "lazy" })
          .class("h-12 w-12 shrink-0 rounded-lg object-cover"),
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

const QueueRow = (h: Html.H<PhonePageMessage>, entry: QueueEntry, index: number, mine: boolean) =>
  h.li
    .key(entry.id)
    .class("flex items-center gap-3 rounded-2xl px-4 py-3", mine ? "bg-glow/20 ring-1 ring-glow" : "bg-panel")
    .children(
      h.span
        .class("w-8 shrink-0 text-center text-xl font-black", index === 0 ? "text-spot" : "text-white/50")
        .children(index === 0 ? "▶" : String(index + 1)),
      h.div
        .class("min-w-0 flex-1")
        .children(
          h.p.class("truncate font-semibold").children(mine ? `${entry.singer} (you)` : entry.singer),
          h.p.class("truncate text-sm text-white/60").children(`${entry.song.title} · ${songByline(entry.song)}`)
        )
    )

const sectionTitle = (h: Html.H<PhonePageMessage>, id: string, text: string) =>
  h.h2.attr("id", id).class("mb-3 text-sm font-bold tracking-widest text-white/50 uppercase").children(text)

const phonePageView = PhonePageDef.view((h, model) => {
  const queue = AsyncResult.isSuccess(h.queries.queue) ? h.queries.queue.value : undefined
  const place = queue === undefined ? undefined : placeInLine(queue, model.singer)

  return h.main.class("mx-auto flex min-h-dvh max-w-xl flex-col gap-8 px-4 pt-6 pb-16").children(
    h.header.children(
      h.h1.class("text-3xl font-black tracking-tight").children("🎤 Karaoke"),
      h.p
        .attr("role", "status")
        .class("mt-1 text-lg", place === undefined ? "text-white/60" : "font-semibold text-spot")
        .children(place === undefined ? "Pick a song to get in line." : describePlace(place))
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
          "rounded-2xl px-4 py-3 font-semibold",
          model.notice.tone === "error" ? "bg-red-500/20 text-red-200" : "bg-emerald-500/20 text-emerald-200"
        )
        .children(model.notice.text),

    h.section.attr("aria-labelledby", "songs-heading").children(
      sectionTitle(h, "songs-heading", "Find a song"),
      h.input
        .attrs({ type: "search", "aria-label": "Search songs", placeholder: "Title or artist" })
        .class("mb-3 w-full rounded-2xl border border-line bg-panel px-4 py-3 text-lg outline-none focus:border-spot")
        .value(model.search)
        .on("input", ({ value }) => PhonePageMessage.UpdatedSearch({ text: value })),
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

    h.section.attr("aria-labelledby", "queue-heading").children(
      sectionTitle(h, "queue-heading", "Queue"),
      queue === undefined
        ? h.p.class("text-white/60").children("Connecting…")
        : queue.length === 0
          ? h.p.class("text-white/60").children("Nobody's in line yet. Be the first!")
          : h.ol
              .attr("aria-label", "Queue")
              .class("flex flex-col gap-2")
              .children(queue.map((entry, index) => QueueRow(h, entry, index, sameSinger(entry.singer, model.singer))))
    )
  )
})

export const PhonePageNoDeps = PhonePageDef.make({
  init: ($) => ({ singer: $.props.initialSinger, search: "", notice: null }),
  update: {
    UpdatedSinger: ($, { name }) => $.evolve({ singer: name }),
    UpdatedSearch: ($, { text }) => $.evolve({ search: text }),
    ClickedAddSong: ($, { songId }) => {
      const singer = $.model.singer.trim()
      if (singer === "") {
        return $.evolve({ notice: { tone: "error", text: "Enter your name first." } })
      }
      return $.evolve({ notice: null }).run(EnqueueSong.make({ singer, songId }), SaveSingerName.make({ name: singer }))
    },
    SucceededEnqueueSong: ($, { entry }) =>
      $.evolve({ notice: { tone: "success", text: `Added “${entry.song.title}”. See you on stage!` } }),
    FailedEnqueueSong: ($, { reason }) => $.evolve({ notice: { tone: "error", text: reason } })
  },
  head: () => [Head.title("Pick a song")],
  view: phonePageView
})

export const PhonePage = PhonePageNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(SearchSongs.layer, LiveQueue.layer, EnqueueSong.layer).pipe(
      Layer.provide(KaraokeApi.layerHttp),
      Layer.merge(SaveSingerName.layer)
    )
  )
)

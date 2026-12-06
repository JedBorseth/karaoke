import { Component, Head } from "@effect/ui"
import { Html } from "@effect/ui/html"
import type { QueueEntry } from "@karaoke/api"
import { Layer, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { isLoopback } from "../domain/JoinUrl.ts"
import { songByline } from "../domain/Song.ts"
import { LiveQueue } from "../queries/LiveQueue.ts"
import { AppRoute } from "../routes.ts"
import { KaraokeApi } from "../services/KaraokeApi.ts"
import { AnimateWipe } from "./AnimateWipe.ts"
import { QrCode } from "./QrCode.ts"
import { TvVisuals } from "./visuals/TvVisuals.ts"

/** How many singers after the current one fit on screen. */
const upNextShown = 5

/** Placeholder line until lyrics arrive with the audio engine. */
export const demoLyric = ["Grab", "a", "mic", "and", "sing", "it", "loud"]

type H = Html.H<never>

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

const Lyrics = (h: H) =>
  h.section
    .attr("aria-label", "Lyrics")
    .class("rounded-3xl bg-panel/80 px-12 py-10")
    .children(
      h.p
        .class("flex flex-wrap gap-x-6 text-6xl leading-tight font-black")
        .onMount(AnimateWipe({ msPerWord: 450 }))
        .children(
          demoLyric.map((word, i) => h.span.key(`${i}`).attr("data-word", "").class("lyric-word").children(word))
        )
    )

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

export const TvShellNoDeps = Html.component({
  name: "TvShell",
  props: Schema.Struct({ joinUrl: Schema.String }),
  model: Schema.Struct({}),
  message: Schema.Never,
  queries: {
    queue: { query: LiveQueue, args: () => ({}) }
  },
  // Kiosk state is all live data: nothing worth restoring from history.
  restore: false
}).make({
  init: () => ({}),
  update: {},
  head: () => [Head.title("Stage")],
  view: (h) =>
    h.main.class("flex h-dvh cursor-none gap-12 overflow-hidden p-12").children(
      Visuals(h, AsyncResult.isSuccess(h.queries.queue) ? h.queries.queue.value[0] : undefined),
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
        h.div.class("mt-auto").children(Lyrics(h))
      ),
      Join(h, h.props.joinUrl)
    )
})

export const TvShell = TvShellNoDeps.pipe(Component.provide(LiveQueue.layer.pipe(Layer.provide(KaraokeApi.layerHttp))))

import { Component, Head, Router, UiSchema } from "@effect/ui"
import { Html, HtmlHead } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import { MicSettings, storedMicSettings } from "./audio/MicSettings.ts"
import { joinUrl } from "./domain/JoinUrl.ts"
import { PhonePage } from "./phone/PhonePage.ts"
import { storedSingerName } from "./phone/SingerName.ts"
import { AppRoute } from "./routes.ts"

// TV views are their own lazy chunks: phones never download Web Audio or TV code.
const TvShell = Component.lazy("TvShell", () => import("./tv/TvShell.ts").then((module) => module.TvShell))
const MicPage = Component.lazy("MicPage", () => import("./tv/MicPage.ts").then((module) => module.MicPage))

export const AppProps = Schema.Struct({
  route: AppRoute,
  /** The page's origin, which the TV's QR code points phones at by default. */
  origin: Schema.String,
  /** The singer name remembered on this device. */
  singer: Schema.String,
  /** The TV mic routing/mixer settings remembered on this device. */
  micSettings: MicSettings
})
export type AppProps = typeof AppProps.Type

/** Reads the root's props before it mounts. */
export const appProps = (origin: string) =>
  Effect.gen(function* () {
    const route = yield* Router.currentRoute(AppRoute)
    const singer = yield* storedSingerName
    const micSettings = yield* storedMicSettings
    return { route, origin, singer, micSettings }
  })

export const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute }
})

export const App = Html.component({
  name: "App",
  props: AppProps,
  model: Schema.Struct({ route: AppRoute }),
  message: AppMessage
}).make({
  init: ($) => ({ route: $.props.route }),
  update: {
    ChangedRoute: ($, { route }) => $.evolve({ route })
  },
  subscriptions: ({ model }) => [
    Router.subscription(AppRoute, model.route, (route) => AppMessage.ChangedRoute({ route }))
  ],
  head: () => [Head.titleTemplate((title) => `${title} · Karaoke`), HtmlHead.lang("en")],
  view: (h, { route }) =>
    AppRoute.match(route, {
      Phone: () => PhonePage(h, { props: { initialSinger: h.props.singer } }),
      Tv: (route) =>
        TvShell(h, {
          props: { joinUrl: joinUrl(h.props.origin, route.search.join) },
          fallback: (result) =>
            h.p
              .class("p-12 text-5xl text-white/60")
              .children(result._tag === "Failure" ? "Couldn't load the stage. Reload the page." : "Loading the stage…")
        }),
      TvMics: () =>
        MicPage(h, {
          props: { initialSettings: h.props.micSettings },
          fallback: (result) =>
            h.p
              .class("p-12 text-3xl text-white/60")
              .children(result._tag === "Failure" ? "Couldn't load mic setup. Reload the page." : "Loading mic setup…")
        }),
      NotFound: () =>
        h.main
          .class("mx-auto flex min-h-dvh max-w-xl flex-col justify-center gap-4 px-4")
          .children(
            h.h1.class("text-3xl font-black").children("Nothing here"),
            h.a.attr("href", AppRoute.Phone.href()).class("text-xl text-spot underline").children("Pick a song"),
            h.a.attr("href", AppRoute.Tv.href()).class("text-xl text-white/70 underline").children("Open the TV view")
          )
    })
})

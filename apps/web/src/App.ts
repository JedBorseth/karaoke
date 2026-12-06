import { Component, Head, Router, UiSchema } from "@effect/ui"
import { Html, HtmlHead } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import { joinUrl } from "./domain/JoinUrl.ts"
import { PhonePage } from "./phone/PhonePage.ts"
import { storedSingerName } from "./phone/SingerName.ts"
import { AppRoute } from "./routes.ts"

// The TV view is its own chunk: phones never download it.
const TvShell = Component.lazy("TvShell", () => import("./tv/TvShell.ts").then((module) => module.TvShell))

export const AppProps = Schema.Struct({
  route: AppRoute,
  /** The page's origin, which the TV's QR code points phones at by default. */
  origin: Schema.String,
  /** The singer name remembered on this device. */
  singer: Schema.String
})
export type AppProps = typeof AppProps.Type

/** Reads the root's props before it mounts. */
export const appProps = (origin: string) =>
  Effect.gen(function* () {
    const route = yield* Router.currentRoute(AppRoute)
    const singer = yield* storedSingerName
    return { route, origin, singer }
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

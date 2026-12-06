import { Route } from "@effect/ui"
import { Schema } from "effect"

// Two faces of one app: the phone remote at `/` (opened from the TV's QR
// code) and the full-screen TV view at `/tv`. API paths such as `/queue` are
// the server's, so pages never use them.
export const AppRoute = Route.union({
  Phone: Route.make("/"),
  Tv: Route.make("/tv", {
    // The URL phones should open, when the TV loaded the app from localhost.
    search: { join: Schema.optional(Schema.String) }
  }),
  TvMics: Route.make("/tv/mics"),
  NotFound: Route.make("/*")
})
export type AppRoute = typeof AppRoute.Type

export const TvRoute = AppRoute.subset(["Tv", "TvMics"])
export type TvRoute = typeof TvRoute.Type

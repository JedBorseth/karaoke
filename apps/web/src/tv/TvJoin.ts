import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { isLoopback, partyJoinUrl } from "../domain/JoinUrl.ts"
import { PartyInfo } from "../queries/PartyInfo.ts"
import { AppRoute } from "../routes.ts"
import { QrCode } from "./QrCode.ts"

/**
 * The TV's "Scan to sing" panel: a QR code phones open to join. With a
 * party code on the server (`GET /party`), the code rides along in the QR
 * code, so scanning lets a guest straight in, and shows under it for anyone
 * who types the address by hand. While someone sings it shrinks to a
 * `compact` card in the corner, so the stage gets the screen.
 */
/** Needs `PartyInfo`, which `TvShell` provides. */
export const TvJoin = Html.component({
  name: "TvJoin",
  props: Schema.Struct({
    /** Where phones reach the app: the TV page's origin or its `?join=`. */
    joinUrl: Schema.String,
    /** A small card beside the singer, rather than the big panel the open stage shows. */
    compact: Schema.Boolean
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: { party: { query: PartyInfo, args: () => ({}) } },
  restore: false
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const base = h.props.joinUrl
    // Until the server answers (or if it can't), the plain address: the app asks for the code itself.
    const code = AsyncResult.isSuccess(h.queries.party) ? h.queries.party.value.code : null
    const target = partyJoinUrl(base, code)
    const address = base.replace(/^https?:\/\//, "")
    const warning =
      isLoopback(base) &&
      h.p
        .attr("role", "alert")
        .class("rounded-xl bg-red-500/20 p-3 text-lg text-red-200")
        .children("Phones can't open localhost. Load this page as /tv?join=http://<this machine's LAN IP>:<port>")
    const settings = h.a
      .attr("href", AppRoute.TvMics.href())
      .class(
        "cursor-auto text-sm font-medium text-white/40 underline-offset-4 transition hover:text-white/80 hover:underline"
      )
      .children("Mic settings")
    if (h.props.compact) {
      return h.aside
        .attr("aria-label", "Join")
        .class("flex w-[24rem] shrink-0 items-center gap-5 rounded-3xl bg-panel/75 p-4 backdrop-blur-md")
        .children(
          h.div
            .class("w-32 shrink-0 rounded-xl bg-white p-1.5")
            .children(QrCode(h, { text: target, label: `Join at ${target}` })),
          h.div
            .class("flex min-w-0 flex-col gap-1")
            .children(
              h.p.class("text-2xl font-black").children("Scan to sing"),
              h.p.class("text-lg font-semibold break-all text-white/70").children(address),
              code !== null &&
                h.p
                  .class("text-base text-white/60")
                  .children("Code ", h.strong.class("font-mono tracking-widest text-white").children(code)),
              warning,
              settings
            )
        )
    }
    return h.aside
      .attr("aria-label", "Join")
      .class(
        "flex w-[30rem] shrink-0 flex-col items-center gap-6 rounded-[2rem] bg-panel/80 p-8 text-center backdrop-blur-md"
      )
      .children(
        h.p.class("text-5xl font-black").children("Scan to sing"),
        h.div
          .class("w-full rounded-2xl bg-white p-3")
          .children(QrCode(h, { text: target, label: `Join at ${target}` })),
        h.p.class("text-2xl font-semibold break-all text-white/80").children(address),
        code !== null &&
          h.p
            .class("text-lg text-white/60")
            .children("Party code ", h.strong.class("font-mono tracking-widest text-white").children(code)),
        warning,
        settings
      )
  }
})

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
 * who types the address by hand.
 */
/** Needs `PartyInfo`, which `TvShell` provides. */
export const TvJoin = Html.component({
  name: "TvJoin",
  props: Schema.Struct({
    /** Where phones reach the app: the TV page's origin or its `?join=`. */
    joinUrl: Schema.String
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
    return h.aside
      .attr("aria-label", "Join")
      .class("flex w-[26rem] shrink-0 flex-col items-center gap-6 rounded-3xl bg-panel/80 p-8 text-center")
      .children(
        h.p.class("text-4xl font-black").children("Scan to sing"),
        h.div
          .class("w-full rounded-2xl bg-white p-3")
          .children(QrCode(h, { text: target, label: `Join at ${target}` })),
        h.p.class("text-2xl font-semibold break-all text-white/80").children(base.replace(/^https?:\/\//, "")),
        code !== null &&
          h.p
            .class("text-lg text-white/60")
            .children("Party code ", h.strong.class("font-mono tracking-widest text-white").children(code)),
        isLoopback(base) &&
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
  }
})

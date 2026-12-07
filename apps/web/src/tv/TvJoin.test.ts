import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { TvJoin } from "./TvJoin.ts"

const joinUrl = "https://party.example.ts.net/"

describe("TvJoin", () => {
  it.effect("puts the party code in the QR code and shows it under it", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvJoin, { joinUrl, compact: false })
      s.loaded("party", { code: "PIZZA42", joinUrl: "https://party.example.ts.net/join?code=PIZZA42" })
        .expect(HtmlLocator.role("img", { name: "Join at https://party.example.ts.net/join?code=PIZZA42" }))
        .toExist()
        .expect(Locator.text("party.example.ts.net/"))
        .toExist()
        .expect(Locator.text("PIZZA42"))
        .toExist()
        // A public address works for phones, so there's no warning.
        .expect(HtmlLocator.role("alert"))
        .toBeAbsent()
        .expect(HtmlLocator.role("link", { name: "Mic settings" }))
        .toHaveAttribute("href", "/tv/mics")
    })
  )

  it.effect("shrinks to a card while someone sings, still with the code", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvJoin, { joinUrl, compact: true })
      s.loaded("party", { code: "PIZZA42", joinUrl: "https://party.example.ts.net/join?code=PIZZA42" })
        .expect(HtmlLocator.role("img", { name: "Join at https://party.example.ts.net/join?code=PIZZA42" }))
        .toExist()
        .expect(Locator.text("Scan to sing"))
        .toExist()
        .expect(Locator.text("PIZZA42"))
        .toExist()
        .expect(HtmlLocator.role("link", { name: "Mic settings" }))
        .toHaveAttribute("href", "/tv/mics")
    })
  )

  it.effect("points at the app itself when the server has no code", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvJoin, { joinUrl: "http://192.168.1.20:3000/", compact: false })
      s.expect(HtmlLocator.role("img", { name: "Join at http://192.168.1.20:3000/" }))
        .toExist()
        .loaded("party", { code: null, joinUrl: "http://192.168.1.20:3000/" })
        .expect(HtmlLocator.role("img", { name: "Join at http://192.168.1.20:3000/" }))
        .toExist()
        .expect(Locator.text("Party code"))
        .toBeAbsent()
    })
  )

  it.effect("keeps the plain address when the server can't say", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvJoin, { joinUrl, compact: false })
      s.loadFailed("party", "offline")
        .expect(HtmlLocator.role("img", { name: `Join at ${joinUrl}` }))
        .toExist()
    })
  )

  it.effect("warns when phones can't reach the join URL", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvJoin, { joinUrl: "http://localhost:5173/", compact: true })
      s.loaded("party", { code: null, joinUrl: "http://localhost:5173/" }).expect(HtmlLocator.role("alert")).toExist()
    })
  )
})

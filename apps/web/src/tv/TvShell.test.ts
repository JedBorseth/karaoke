import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { africa, believin, entry, prayer } from "../testing/fixtures.ts"
import { AnimateWipe } from "./AnimateWipe.ts"
import { qrPath } from "./QrCode.ts"
import { TvShellNoDeps } from "./TvShell.ts"

const joinUrl = "http://192.168.1.20:3000/"
const nowSinging = HtmlLocator.role("region", { name: "Now singing" })
const upNext = HtmlLocator.role("region", { name: "Up next" })

describe("TvShell", () => {
  it.effect("shows who's singing, who's next, and how to join", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvShellNoDeps, { joinUrl })
      s.loaded("queue", [entry("e1", "Jed", africa), entry("e2", "Josh", believin), entry("e3", "Ana", prayer)])
        .expectMount(AnimateWipe({ msPerWord: 450 }))
        .expect(Locator.inside(nowSinging, HtmlLocator.role("heading", { name: "Jed" })))
        .toExist()
        .expect(Locator.inside(nowSinging, Locator.text("Africa")))
        .toExist()
        .expect(Locator.inside(nowSinging, Locator.text("Toto")))
        .toExist()
        .expect(Locator.inside(upNext, Locator.tag("li")))
        .toHaveCount(2)
        .expect(Locator.inside(upNext, Locator.text("Josh")))
        .toExist()
        .expect(HtmlLocator.role("img", { name: `Join at ${joinUrl}` }))
        .toExist()
        .expect(Locator.text("192.168.1.20:3000/"))
        .toExist()
        // A LAN address works for phones, so there's no warning.
        .expect(HtmlLocator.role("alert"))
        .toBeAbsent()
        .expect(HtmlLocator.role("link", { name: "Mic settings" }))
        .toHaveAttribute("href", "/tv/mics")
    })
  )

  it.effect("follows the live queue as singers finish", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvShellNoDeps, { joinUrl })
      s.expect(Locator.text("Connecting to the karaoke server…"))
        .toExist()
        .loaded("queue", [entry("e1", "Jed", africa), entry("e2", "Josh", believin)])
        .expectMount(AnimateWipe({ msPerWord: 450 }))
        .loaded("queue", [entry("e2", "Josh", believin)])
        .expect(Locator.inside(nowSinging, HtmlLocator.role("heading", { name: "Josh" })))
        .toExist()
        .expect(Locator.inside(upNext, Locator.text("Nobody yet")))
        .toExist()
        .loaded("queue", [])
        .expect(Locator.text("The stage is open"))
        .toExist()
    })
  )

  it.effect("caps the up-next list", () =>
    Effect.gen(function* () {
      const singers = ["A", "B", "C", "D", "E", "F", "G", "H"]
      const s = yield* HtmlScene.make(TvShellNoDeps, { joinUrl })
      s.loaded(
        "queue",
        singers.map((singer) => entry(singer, singer, africa))
      )
        .expectMount(AnimateWipe({ msPerWord: 450 }))
        // A sings; B to F are shown; G and H are summarized.
        .expect(Locator.inside(upNext, Locator.text("+2 more")))
        .toExist()
    })
  )

  it.effect("warns when phones can't reach the join URL", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvShellNoDeps, { joinUrl: "http://localhost:5173/" })
      s.loaded("queue", [])
        .expectMount(AnimateWipe({ msPerWord: 450 }))
        .expect(HtmlLocator.role("alert"))
        .toExist()
    })
  )
})

describe("qrPath", () => {
  it("draws a square code with a quiet zone", () => {
    const { d, size } = qrPath("http://192.168.1.20:3000/")
    // Version 2 is 25 modules, plus 4 on each side.
    assert.strictEqual(size, 33)
    assert.match(d, /^M4 4h1v1h-1z/)
    assert.deepStrictEqual(qrPath("http://192.168.1.20:3000/"), { d, size })
  })
})

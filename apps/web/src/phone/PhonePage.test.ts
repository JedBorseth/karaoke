import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { africa, believin, entry, prayer } from "../testing/fixtures.ts"
import { EnqueueSong, PhonePageMessage, PhonePageNoDeps, SaveSingerName } from "./PhonePage.ts"

const nameField = HtmlLocator.role("textbox", { name: "Your name" })
const searchField = HtmlLocator.role("searchbox", { name: "Search songs" })
const addAfrica = HtmlLocator.role("button", { name: "Add Africa" })
const addPrayer = HtmlLocator.role("button", { name: "Add Livin' on a Prayer" })
const lineStatus = HtmlLocator.role("status")

describe("PhonePage", () => {
  it.effect("story: asks for a name before queueing", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(PhonePageNoDeps, { initialSinger: "" })
      s.loaded("songs", [africa]).loaded("queue", [])
      s.send(PhonePageMessage.ClickedAddSong({ songId: africa.videoId, title: africa.title }))
      assert.deepStrictEqual(s.model.notice, { tone: "error", text: "Enter your name first." })
      s.send(PhonePageMessage.UpdatedSinger({ name: "  Jed  " }))
        .send(PhonePageMessage.ClickedAddSong({ songId: africa.videoId, title: africa.title }))
        .expectExact(EnqueueSong, SaveSingerName)
      // The name is trimmed for the queue and for the next visit.
      assert.deepStrictEqual(s.pending[0]?.command.args, { singer: "Jed", songId: africa.videoId })
      assert.deepStrictEqual(s.pending[1]?.command.args, { name: "Jed" })
      assert.isNull(s.model.notice)
      s.resolve(SaveSingerName, Component.noop).resolve(
        EnqueueSong,
        PhonePageMessage.FailedEnqueueSong({ reason: "Couldn't reach the karaoke server. Try again." })
      )
      assert.deepStrictEqual(s.model.notice, {
        tone: "error",
        text: "Couldn't reach the karaoke server. Try again."
      })
    })
  )

  it.effect("scene: searches, queues a song and shows the singer's place in line", () =>
    Effect.gen(function* () {
      const queued = entry("e2", "Jed", africa)
      const s = yield* HtmlScene.make(PhonePageNoDeps, { initialSinger: "" })
      s.loaded("songs", [africa, believin, prayer])
        .loaded("queue", [])
        .expect(lineStatus)
        .toHaveText("Pick a song to get in line.")
        .expect(addPrayer)
        .toExist()
        .type(searchField, "toto")
        .loaded("songs", [africa])
        .expect(addPrayer)
        .toBeAbsent()
        .click(addAfrica)
        .expect(HtmlLocator.role("alert"))
        .toHaveText("Enter your name first.")
        .type(nameField, "Jed")
        .click(addAfrica)
        .expectExact(EnqueueSong, SaveSingerName)
        .resolve(SaveSingerName, Component.noop)
        .resolve(EnqueueSong, PhonePageMessage.SucceededEnqueueSong({ entry: queued }))
        .expect(Locator.text("Added “Africa”. See you on stage!"))
        .toExist()
        // The live queue catches up: someone is singing, Jed is next.
        .loaded("queue", [entry("e1", "Josh", believin), queued])
        .expect(Locator.text("You're up next"))
        .toExist()
        .expect(Locator.text("Jed (you)"))
        .toExist()
        .loaded("queue", [queued])
        .expect(Locator.text("You're singing now!"))
        .toExist()
    })
  )

  it.effect("scene: starts from the remembered name", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PhonePageNoDeps, { initialSinger: "Jed" })
      s.loaded("songs", [africa])
        .loaded("queue", [entry("e1", "Josh", believin), entry("e2", "Ana", prayer), entry("e3", "jed", africa)])
        .expect(nameField)
        .toHaveValue("Jed")
        .expect(Locator.text("You're #3 in line"))
        .toExist()
    })
  )
})

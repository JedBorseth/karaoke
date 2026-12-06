import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { africa, believin, countingIn, entry, prayer, queueState, singing } from "../testing/fixtures.ts"
import {
  ControlStage,
  EnqueueSong,
  MoveQueueEntry,
  moveTarget,
  PhonePageMessage,
  PhonePageNoDeps,
  RemoveQueueEntry,
  SaveSingerName
} from "./PhonePage.ts"

const nameField = HtmlLocator.role("textbox", { name: "Your name" })
const searchField = HtmlLocator.role("searchbox", { name: "Search songs" })
const addAfrica = HtmlLocator.role("button", { name: "Add Africa" })
const addPrayer = HtmlLocator.role("button", { name: "Add Livin' on a Prayer" })
const lineStatus = HtmlLocator.role("status")
const hostControls = HtmlLocator.role("group", { name: "Host controls" })

describe("PhonePage", () => {
  it.effect("story: asks for a name before queueing", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(PhonePageNoDeps, { initialSinger: "" })
      s.loaded("songs", [africa]).loaded("queue", queueState([]))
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
        .loaded("queue", queueState([]))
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
        .loaded("queue", singing([entry("e1", "Josh", believin), queued]))
        .expect(Locator.text("You're up next"))
        .toExist()
        .expect(Locator.text("Jed (you)"))
        .toExist()
        .loaded("queue", countingIn([queued]))
        .expect(Locator.text("You're up! Grab the mic"))
        .toExist()
        .loaded("queue", singing([queued]))
        .expect(Locator.text("You're singing now!"))
        .toExist()
    })
  )

  it.effect("scene: starts from the remembered name", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PhonePageNoDeps, { initialSinger: "Jed" })
      s.loaded("songs", [africa])
        .loaded(
          "queue",
          singing([entry("e1", "Josh", believin), entry("e2", "Ana", prayer), entry("e3", "jed", africa)])
        )
        .expect(nameField)
        .toHaveValue("Jed")
        .expect(Locator.text("You're #2 in line"))
        .toExist()
    })
  )

  it.effect("scene: host controls for the singer on stage", () =>
    Effect.gen(function* () {
      const josh = entry("e1", "Josh", believin)
      const s = yield* HtmlScene.make(PhonePageNoDeps, { initialSinger: "Jed" })
      s.loaded("songs", [])
        .loaded("queue", queueState([]))
        .expect(Locator.text("Nobody's on stage."))
        .toExist()
        .expect(hostControls)
        .toBeAbsent()
        .loaded("queue", countingIn([josh]))
        .expect(Locator.inside(hostControls, HtmlLocator.role("button", { name: "Pause" })))
        .toBeAbsent()
        .loaded("queue", singing([josh]))
        .click(HtmlLocator.role("button", { name: "Pause" }))
        .expectExact(ControlStage)
      assert.deepStrictEqual(s.pending[0]?.command.args, { control: "pause" })
      s.resolve(ControlStage, PhonePageMessage.SucceededHostControl())
        .loaded("queue", singing([josh], 12, true))
        .expect(Locator.text("Paused"))
        .toExist()
        .click(HtmlLocator.role("button", { name: "Resume" }))
        .expectExact(ControlStage)
      assert.deepStrictEqual(s.pending[0]?.command.args, { control: "resume" })
      s.resolve(
        ControlStage,
        PhonePageMessage.FailedHostControl({ reason: "The stage moved on before that reached it." })
      )
        .expect(HtmlLocator.role("alert"))
        .toHaveText("The stage moved on before that reached it.")
        .click(HtmlLocator.role("button", { name: "Skip" }))
        .expectExact(ControlStage)
      assert.deepStrictEqual(s.pending[0]?.command.args, { control: "skip" })
      s.resolve(ControlStage, PhonePageMessage.SucceededHostControl())
        .expect(HtmlLocator.role("alert"))
        .toBeAbsent()
        .click(HtmlLocator.role("button", { name: "Restart" }))
        .expectExact(ControlStage)
      assert.deepStrictEqual(s.pending[0]?.command.args, { control: "restart" })
      s.resolve(ControlStage, PhonePageMessage.SucceededHostControl())
    })
  )

  it.effect("scene: reorders and removes the singers waiting", () =>
    Effect.gen(function* () {
      const josh = entry("e1", "Josh", believin)
      const ana = entry("e2", "Ana", prayer)
      const jed = entry("e3", "Jed", africa)
      const s = yield* HtmlScene.make(PhonePageNoDeps, { initialSinger: "" })
      s.loaded("songs", [])
        .loaded("queue", singing([josh, ana, jed]))
        // Josh is on stage, so only Ana and Jed can be moved.
        .expect(Locator.inside(HtmlLocator.role("list", { name: "Queue" }), Locator.tag("li")))
        .toHaveCount(2)
        .expect(HtmlLocator.role("button", { name: "Move Ana's Livin' on a Prayer up" }))
        .toBeDisabled()
        .expect(HtmlLocator.role("button", { name: "Move Jed's Africa down" }))
        .toBeDisabled()
        .click(HtmlLocator.role("button", { name: "Move Jed's Africa up" }))
        .expectExact(MoveQueueEntry)
      assert.deepStrictEqual(s.pending[0]?.command.args, { id: jed.id, before: ana.id })
      s.resolve(MoveQueueEntry, PhonePageMessage.SucceededHostControl())
        .click(HtmlLocator.role("button", { name: "Move Ana's Livin' on a Prayer down" }))
        .expectExact(MoveQueueEntry)
      assert.deepStrictEqual(s.pending[0]?.command.args, { id: ana.id, before: null })
      s.resolve(MoveQueueEntry, PhonePageMessage.SucceededHostControl())
        .click(HtmlLocator.role("button", { name: "Remove Ana's Livin' on a Prayer" }))
        .expectExact(RemoveQueueEntry)
      assert.deepStrictEqual(s.pending[0]?.command.args, { id: ana.id })
      s.resolve(RemoveQueueEntry, PhonePageMessage.SucceededHostControl())
    })
  )
})

describe("moveTarget", () => {
  const [a, b, c] = [entry("a", "A", africa), entry("b", "B", africa), entry("c", "C", africa)]
  const waiting = [a, b, c]

  it("moves up before the previous singer, never past the front", () => {
    assert.deepStrictEqual(moveTarget(waiting, c.id, -1), { before: b.id })
    assert.isUndefined(moveTarget(waiting, a.id, -1))
  })

  it("moves down before the singer after next, or to the end", () => {
    assert.deepStrictEqual(moveTarget(waiting, a.id, 1), { before: c.id })
    assert.deepStrictEqual(moveTarget(waiting, b.id, 1), { before: null })
    assert.isUndefined(moveTarget(waiting, c.id, 1))
    assert.isUndefined(moveTarget(waiting, entry("x", "X", africa).id, 1))
  })

  it.effect("scene: shows how far each queued song's backing track is", () =>
    Effect.gen(function* () {
      const queue = HtmlLocator.role("list", { name: "Queue" })
      const s = yield* HtmlScene.make(PhonePageNoDeps, { initialSinger: "Jed" })
      s.loaded("songs", [africa])
        .loaded(
          "queue",
          queueState([
            entry("e1", "Josh", believin, { _tag: "Ready" }),
            entry("e2", "Ana", prayer, { _tag: "Separating", progress: 0.4 }),
            entry("e3", "Jed", africa, { _tag: "Downloading" })
          ])
        )
        .expect(Locator.inside(queue, Locator.text("Ready")))
        .toExist()
        .expect(Locator.inside(queue, Locator.text("Preparing… 40%")))
        .toExist()
        .expect(Locator.inside(queue, Locator.text("Downloading…")))
        .toExist()
        // The live queue pushes progress as the vocals come out.
        .loaded(
          "queue",
          queueState([
            entry("e1", "Josh", believin, { _tag: "Ready" }),
            entry("e2", "Ana", prayer, { _tag: "Separating", progress: 0.85 }),
            entry("e3", "Jed", africa, { _tag: "Unavailable", message: "No vocal separation model" })
          ])
        )
        .expect(Locator.inside(queue, Locator.text("Preparing… 85%")))
        .toExist()
        .expect(Locator.inside(queue, Locator.text("Original vocals")))
        .toExist()
    })
  )
})

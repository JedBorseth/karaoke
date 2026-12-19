import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { assert, describe, it } from "@effect/vitest"
import { HighScores } from "@karaoke/api"
import { Effect } from "effect"
import { africa, believin, countingIn, entry, prayer, queueState, singing, takeScore } from "../testing/fixtures.ts"
import {
  ControlStage,
  EnqueueSong,
  MoveQueueEntry,
  moveTarget,
  PhonePageMessage,
  PhonePageNoDeps,
  RemoveQueueEntry,
  SaveSingerName,
  SetEntryKey
} from "./PhonePage.ts"

const noScores = new HighScores({ top: [], recent: [] })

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
      s.loaded("scores", noScores).loaded("songs", [africa]).loaded("queue", queueState([]))
      s.send(PhonePageMessage.ClickedAddSong({ songId: africa.videoId, title: africa.title }))
      assert.deepStrictEqual(s.model.notice, { tone: "error", text: "Enter your name first." })
      // Typing one answers it.
      s.send(PhonePageMessage.UpdatedSinger({ name: "  Jed  " }))
      assert.isNull(s.model.notice)
      s.send(PhonePageMessage.ClickedAddSong({ songId: africa.videoId, title: africa.title })).expectExact(
        EnqueueSong,
        SaveSingerName
      )
      // The name is trimmed for the queue and for the next visit.
      assert.deepStrictEqual(s.pending[0]?.command.args, { singer: "Jed", songId: africa.videoId, keyShift: 0 })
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
      s.loaded("scores", noScores)
        .loaded("songs", [africa, believin, prayer])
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
      s.loaded("scores", noScores)
        .loaded("songs", [africa])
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
      s.loaded("scores", noScores)
        .loaded("songs", [])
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
      s.loaded("scores", noScores)
        .loaded("songs", [])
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

describe("PhonePage keys", () => {
  const keyDown = HtmlLocator.role("button", { name: "Key down a semitone" })
  const keyUp = HtmlLocator.role("button", { name: "Key up a semitone" })
  const picker = HtmlLocator.role("group", { name: "Key for your song" })

  it.effect("scene: picks a key for the next song, then starts from the original key again", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PhonePageNoDeps, { initialSinger: "Jed" })
      s.loaded("scores", noScores)
        .loaded("songs", [africa])
        .loaded("queue", queueState([]))
        .expect(Locator.inside(picker, Locator.text("Original key")))
        .toExist()
        .click(keyDown)
        .click(keyDown)
        .click(keyDown)
        .click(keyDown)
        .click(keyUp)
        .expect(Locator.inside(picker, Locator.text("Key −3")))
        .toExist()
        .click(addAfrica)
        .expectExact(EnqueueSong, SaveSingerName)
      assert.deepStrictEqual(s.pending[0]?.command.args, { singer: "Jed", songId: africa.videoId, keyShift: -3 })
      s.resolve(SaveSingerName, Component.noop)
        .resolve(
          EnqueueSong,
          PhonePageMessage.SucceededEnqueueSong({ entry: entry("e1", "Jed", africa, undefined, -3) })
        )
        .expect(Locator.text("Added “Africa” (Key −3). See you on stage!"))
        .toExist()
        .expect(Locator.inside(picker, Locator.text("Original key")))
        .toExist()
    })
  )

  it.effect("story: keeps the key within six semitones either way", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(PhonePageNoDeps, { initialSinger: "Jed" })
      s.loaded("scores", noScores).loaded("songs", []).loaded("queue", queueState([]))
      for (let i = 0; i < 8; i++) s.send(PhonePageMessage.ClickedStepKey({ step: 1 }))
      assert.strictEqual(s.model.keyShift, 6)
      for (let i = 0; i < 14; i++) s.send(PhonePageMessage.ClickedStepKey({ step: -1 }))
      assert.strictEqual(s.model.keyShift, -6)
    })
  )

  it.effect("scene: changes the key of your own queued song, and shows others' keys", () =>
    Effect.gen(function* () {
      const josh = entry("e1", "Josh", believin)
      const ana = entry("e2", "Ana", prayer, { _tag: "ChangingKey", progress: 0.3 }, 2)
      const jed = entry("e3", "Jed", africa, { _tag: "Ready" }, -1)
      const queue = HtmlLocator.role("list", { name: "Queue" })
      const s = yield* HtmlScene.make(PhonePageNoDeps, { initialSinger: "Jed" })
      s.loaded("scores", noScores)
        .loaded("songs", [])
        .loaded("queue", singing([josh, ana, jed]))
        .expect(Locator.inside(queue, Locator.text("Key +2")))
        .toExist()
        .expect(Locator.inside(queue, Locator.text("Changing key… 30%")))
        .toExist()
        // Only your own song has key buttons.
        .expect(HtmlLocator.role("group", { name: "Key for Livin' on a Prayer" }))
        .toBeAbsent()
        .expect(Locator.inside(HtmlLocator.role("group", { name: "Key for Africa" }), Locator.text("Key −1")))
        .toExist()
        .click(HtmlLocator.role("button", { name: "Raise Africa a semitone" }))
        .expectExact(SetEntryKey)
      assert.deepStrictEqual(s.pending[0]?.command.args, { id: jed.id, keyShift: 0 })
      s.resolve(
        SetEntryKey,
        PhonePageMessage.FailedHostControl({ reason: "That song is on stage already: its key is set." })
      )
        .expect(HtmlLocator.role("alert"))
        .toHaveText("That song is on stage already: its key is set.")
        .click(HtmlLocator.role("button", { name: "Lower Africa a semitone" }))
        .expectExact(SetEntryKey)
      assert.deepStrictEqual(s.pending[0]?.command.args, { id: jed.id, keyShift: -2 })
      s.resolve(SetEntryKey, PhonePageMessage.SucceededHostControl())
    })
  )
})

describe("PhonePage high scores", () => {
  it.effect("scene: lists the best takes, the singer's own picked out, and updates live", () =>
    Effect.gen(function* () {
      const board = HtmlLocator.role("list", { name: "High scores" })
      const rows = Locator.inside(board, Locator.tag("li"))
      const s = yield* HtmlScene.make(PhonePageNoDeps, { initialSinger: "jed" })
      s.loaded("songs", [])
        .loaded("queue", queueState([]))
        .expect(Locator.text("Connecting…"))
        .toExist()
        .loaded("scores", noScores)
        .expect(Locator.text("No scores yet. Sing a song to the end to get on the board!"))
        .toExist()
        .expect(board)
        .toBeAbsent()
      const jeds = takeScore("e2", "Jed", africa, 8_450)
      s.loaded("scores", new HighScores({ top: [takeScore("e1", "Ana", prayer, 9_120), jeds], recent: [jeds] }))
        .expect(rows)
        .toHaveCount(2)
        .expect(Locator.inside(board, Locator.text("9,120")))
        .toExist()
        .expect(Locator.inside(board, Locator.text("Livin' on a Prayer")))
        .toExist()
        .expect(Locator.inside(board, Locator.text("Rock star")))
        .toExist()
        // The singer's own take stands out, whatever the case of the name.
        .expect(Locator.inside(board, Locator.className("border-spot/60")))
        .toHaveText(/^2Jed.*8,450/)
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
      s.loaded("scores", noScores)
        .loaded("songs", [africa])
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

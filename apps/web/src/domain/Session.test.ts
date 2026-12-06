import { assert, describe, it } from "@effect/vitest"
import { africa, believin, countingIn, entry, prayer, queueState, singing } from "../testing/fixtures.ts"
import { describeStatus, inLocalTime, singerStatus, upNext } from "./Session.ts"

const jed = entry("e1", "Jed", africa)
const josh = entry("e2", "Josh", believin)
const ana = entry("e3", "ana", prayer)

describe("upNext", () => {
  it("is the queue without the singer on stage, wherever they are in it", () => {
    assert.deepStrictEqual(upNext(queueState([jed, josh])), [jed, josh])
    assert.deepStrictEqual(upNext(singing([jed, josh, ana])), [josh, ana])
    assert.deepStrictEqual(
      upNext(queueState([josh, jed, ana], { _tag: "CountIn", entry: jed, take: 1, startsAt: 0 })),
      [josh, ana]
    )
  })
})

describe("singerStatus", () => {
  it("follows a singer from waiting to the stage", () => {
    assert.deepStrictEqual(singerStatus(singing([jed, josh, ana]), "Ana"), { _tag: "Waiting", place: 2 })
    assert.deepStrictEqual(singerStatus(singing([jed, josh, ana]), " josh "), { _tag: "Waiting", place: 1 })
    assert.deepStrictEqual(singerStatus(countingIn([jed, josh]), "Jed"), { _tag: "CountIn" })
    assert.deepStrictEqual(singerStatus(singing([jed, josh]), "jed"), { _tag: "Singing" })
    assert.deepStrictEqual(singerStatus(queueState([jed], { _tag: "Results", entry: jed, take: 1, until: 0 }), "Jed"), {
      _tag: "Results"
    })
    assert.isUndefined(singerStatus(singing([jed]), "Nobody"))
    assert.isUndefined(singerStatus(singing([jed]), "  "))
  })

  it("puts it in words", () => {
    assert.strictEqual(describeStatus({ _tag: "Waiting", place: 1 }), "You're up next")
    assert.strictEqual(describeStatus({ _tag: "Waiting", place: 3 }), "You're #3 in line")
    assert.strictEqual(describeStatus({ _tag: "CountIn" }), "You're up! Grab the mic")
    assert.strictEqual(describeStatus({ _tag: "Singing" }), "You're singing now!")
  })
})

describe("inLocalTime", () => {
  it("moves the stage's times onto this device's clock", () => {
    // Sent at server time 0; this device's clock read 5s when it arrived.
    const local = inLocalTime(countingIn([jed], 8_000), 5_000)
    assert.strictEqual(local.serverTime, 5_000)
    assert.deepStrictEqual(local.session.stage._tag === "CountIn" && local.session.stage.startsAt, 13_000)

    const playing = inLocalTime(singing([jed], 30), -2_000)
    assert.deepStrictEqual(playing.session.stage._tag === "Singing" && playing.session.stage.position, {
      seconds: 30,
      at: -2_000,
      paused: false
    })
    assert.deepStrictEqual(inLocalTime(queueState([]), 10).session.stage, { _tag: "Idle" })
  })
})

import { assert, describe, it } from "@effect/vitest"
import { madeUpShow } from "../../testing/fixtures.ts"
import { CALM_SCENES, choreographyOf, frameAt, HERO_SCENES, MAX_FLASH, MIN_FLASH_GAP } from "./choreography.ts"
import { cuesOf } from "./cues.ts"

const cues = cuesOf(madeUpShow())
const choreography = choreographyOf(cues, "entry-1")

describe("planOf", () => {
  const plan = choreography.plan

  it("gives the quiet parts a calm scene, the build the warp, and the chorus a hero scene", () => {
    const [intro, verse, build, chorus, outro] = plan
    assert.include(CALM_SCENES, intro?.scene)
    assert.strictEqual(verse?.scene, intro?.scene)
    assert.strictEqual(outro?.scene, intro?.scene)
    assert.strictEqual(build?.scene, "warp")
    assert.include(HERO_SCENES, chorus?.scene)
  })

  it("cuts into a chorus that drops, and fades into the rest", () => {
    assert.deepStrictEqual(
      plan.map((section) => section.entrance),
      ["Fade", "Fade", "Fade", "Cut", "Fade"]
    )
    assert.isTrue(plan[3]?.finale)
  })

  it("is the same for one performance every time, and varies between them", () => {
    assert.deepStrictEqual(choreographyOf(cues, "entry-1").plan, plan)
    const heroes = new Set(Array.from({ length: 30 }, (_, i) => choreographyOf(cues, `e${i}`).plan[3]?.scene))
    assert.isAbove(heroes.size, 1)
  })
})

describe("flashes", () => {
  it("never come more than three a second, and always on the drop", () => {
    const times = choreography.flashes.map((flash) => flash.at)
    assert.include(times, 32)
    times.slice(1).forEach((at, i) => {
      assert.isAtLeast(at - (times[i] ?? 0), MIN_FLASH_GAP - 1e-9)
    })
    // Only in the loud parts: none in the verse.
    assert.isFalse(times.some((at) => at > 8 && at < 24))
  })

  it("never go past the cap", () => {
    for (let t = 30; t < 48; t += 0.01) assert.isAtMost(frameAt(choreography, t).flash, MAX_FLASH + 1e-9)
  })
})

describe("frameAt", () => {
  it("climbs through the build into the drop, and blows out after it", () => {
    const early = frameAt(choreography, 25)
    const late = frameAt(choreography, 31.9)
    assert.isBelow(early.tension, late.tension)
    assert.isAbove(late.tension, 0.9)
    const drop = frameAt(choreography, 32)
    assert.strictEqual(drop.tension, 0)
    assert.closeTo(drop.impact, 1, 1e-9)
    assert.isBelow(frameAt(choreography, 36).impact, 0.2)
  })

  it("goes harder in the chorus than the verse, and hardest on the drop", () => {
    const verse = frameAt(choreography, 16).intensity
    const chorus = frameAt(choreography, 40).intensity
    assert.isBelow(verse, chorus)
    assert.isAtMost(frameAt(choreography, 32.01).intensity, 1)
  })

  it("throws sparks on the drop, and every bar of the finale", () => {
    assert.isAbove(frameAt(choreography, 32.5).bursts.length, 0)
    assert.strictEqual(frameAt(choreography, 20).bursts.length, 0)
    assert.isAbove(frameAt(choreography, 44.2).bursts.length, 0)
  })

  it("goes dark when the band stops, and comes back with it", () => {
    assert.isAbove(frameAt(choreography, 47.8).blackout, 0.6)
    assert.strictEqual(frameAt(choreography, 40).blackout, 0)
    assert.strictEqual(frameAt(choreography, 53).blackout, 0)
  })

  it("fades a bar from one scene into the next, and cuts on a drop", () => {
    const fading = frameAt(choreography, 24.5)
    assert.strictEqual(fading.previous, choreography.plan[1]?.scene)
    assert.isAbove(fading.fade, 0)
    assert.isBelow(fading.fade, 1)
    const cut = frameAt(choreography, 32.05)
    assert.isNull(cut.previous)
    assert.strictEqual(cut.fade, 1)
  })

  it("follows the beat, the drums and the voice", () => {
    const onBeat = frameAt(choreography, 10)
    assert.closeTo(onBeat.kick, 1, 1e-9)
    assert.strictEqual(onBeat.beat, 0)
    assert.strictEqual(onBeat.beatIndex, 20)
    assert.closeTo(frameAt(choreography, 10.5).snare, 0.9, 1e-6)
    assert.closeTo(frameAt(choreography, 40).vocals, 0.8, 0.01)
    assert.closeTo(frameAt(choreography, 11).bar, 0.5, 1e-9)
  })
})

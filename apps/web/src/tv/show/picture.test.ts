import { assert, describe, it } from "@effect/vitest"
import { madeUpShow } from "../../testing/fixtures.ts"
import { choreographyOf, frameAt } from "./choreography.ts"
import { cuesOf } from "./cues.ts"
import { openingCardEnd, type PictureMoment, pictureAt, SCENE_ONLY } from "./picture.ts"

// The made-up show: intro 0-8, verse 8-24, build 24-32, chorus 32-48 (drops at 32), outro 48-60.
const choreography = choreographyOf(cuesOf(madeUpShow()), "entry-1")
const moment = (t: number, more: Partial<PictureMoment> = {}): PictureMoment => ({
  t,
  seed: 0.3,
  plan: choreography.plan,
  duration: 60,
  hasCover: true,
  video: 0,
  ...more
})
const at = (t: number, more: Partial<PictureMoment> = {}) => pictureAt(frameAt(choreography, t), moment(t, more))

describe("pictureAt with the cover", () => {
  it("opens on the cover as a card, which melts into the backdrop as the verse starts", () => {
    assert.strictEqual(openingCardEnd(choreography.plan), 8)
    assert.strictEqual(at(1).card, 1)
    assert.strictEqual(at(12).card, 0)
    assert.isAbove(at(12).backdrop, 0.2)
    assert.strictEqual(at(12).lights, 1)
  })

  it("darkens and recolors the backdrop through the build", () => {
    const early = at(25)
    const late = at(31.8)
    assert.isBelow(late.backdrop, early.backdrop)
    assert.isAbove(late.grade, early.grade)
  })

  it("flashes the card on the chorus's drop, gone again a beat later", () => {
    assert.isAbove(at(32).card, 0.8)
    assert.isBelow(at(36).card, 0.05)
  })

  it("closes the song on the card", () => {
    assert.isAbove(at(58).card, 0.9)
  })

  it("leaves the instrumental to the kaleidoscope", () => {
    const frame = { ...frameAt(choreography, 12), kind: "Instrumental" as const }
    assert.strictEqual(pictureAt(frame, moment(12)).backdrop, 0)
  })

  it("is just the scenes without a cover", () => {
    assert.deepStrictEqual(at(1, { hasCover: false }), SCENE_ONLY)
    assert.deepStrictEqual(at(40, { hasCover: false }), SCENE_ONLY)
  })
})

describe("pictureAt with the music video", () => {
  it("plays the video, not the card, with a little of the scenes' light over it", () => {
    const verse = at(12, { video: 1 })
    assert.strictEqual(verse.video, 1)
    assert.strictEqual(verse.card, 0)
    assert.strictEqual(verse.backdrop, 0)
    assert.isBelow(verse.lights, 0.6)
    assert.strictEqual(at(1, { video: 1 }).card, 0)
  })

  it("lays more light over the chorus than the verse, and pushes in through the build", () => {
    assert.isAbove(at(40, { video: 1 }).lights, at(12, { video: 1 }).lights)
    assert.isAbove(at(31.8, { video: 1 }).zoom, at(25, { video: 1 }).zoom)
    assert.isAbove(at(31.8, { video: 1 }).grade, 0.6)
    assert.isBelow(at(32.1, { video: 1 }).grade, 0.1)
  })

  it("blows the video out into the light show on the drop, and brings it back", () => {
    const drop = at(32, { video: 1 })
    assert.isBelow(drop.video, 0.3)
    assert.strictEqual(drop.lights, 1)
    assert.isAbove(at(36, { video: 1 }).video, 0.9)
  })

  it("folds the video into the kaleidoscope while the band plays alone", () => {
    const frame = { ...frameAt(choreography, 12), kind: "Instrumental" as const }
    assert.isTrue(pictureAt(frame, moment(12, { video: 1 })).foldVideo)
  })

  it("crossfades to the cover where the video doesn't line up", () => {
    const half = at(12, { video: 0.5 })
    const cover = at(12)
    assert.closeTo(half.video, 0.5, 1e-9)
    assert.closeTo(half.backdrop, cover.backdrop / 2, 1e-9)
    assert.deepStrictEqual(at(12, { video: 0 }), cover)
  })
})

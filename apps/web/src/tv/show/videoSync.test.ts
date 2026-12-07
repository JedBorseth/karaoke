import { assert, describe, it } from "@effect/vitest"
import { EDGE_SECONDS, inStep, MAX_NUDGE, SEEK_SECONDS, syncStep, videoAt } from "./videoSync.ts"

// A video with a 12 s intro of its own, then a skit after the first chorus: the song's 60-90 s is 20 s later in it.
const segments = [
  { start: 0, end: 60, offset: 12 },
  { start: 60.5, end: 180, offset: 32 }
]

describe("videoAt", () => {
  it("maps the song's time into the video's, stretch by stretch", () => {
    assert.deepStrictEqual(videoAt(segments, 30), { time: 42, level: 1 })
    assert.strictEqual(videoAt(segments, 100).time, 132)
  })

  it("eases the video in and out at the edges of a stretch", () => {
    assert.strictEqual(videoAt(segments, 0).level, 0)
    assert.isAbove(videoAt(segments, EDGE_SECONDS / 2).level, 0)
    assert.isBelow(videoAt(segments, EDGE_SECONDS / 2).level, 1)
    assert.isBelow(videoAt(segments, 59.9).level, 0.2)
  })

  it("waits at the next stretch's start between stretches, and is done past the last", () => {
    assert.deepStrictEqual(videoAt(segments, 60.2), { time: 92.5, level: 0 })
    assert.deepStrictEqual(videoAt(segments, 200), { time: null, level: 0 })
    assert.deepStrictEqual(videoAt([], 10), { time: null, level: 0 })
  })
})

describe("syncStep", () => {
  it("leaves a video in step alone", () => {
    assert.deepStrictEqual(syncStep(10, 10.02), { seek: null, rate: 1 })
  })

  it("catches up a little behind by playing faster, a little ahead by playing slower, within bounds", () => {
    assert.isAbove(syncStep(10, 10.2).rate, 1)
    assert.isBelow(syncStep(10.2, 10).rate, 1)
    assert.isAtMost(syncStep(10, 10 + SEEK_SECONDS).rate, 1 + MAX_NUDGE)
    assert.strictEqual(syncStep(10, 10.2).seek, null)
  })

  it("jumps when it is too far off", () => {
    assert.deepStrictEqual(syncStep(10, 30), { seek: 30, rate: 1 })
    assert.deepStrictEqual(syncStep(30, 10), { seek: 10, rate: 1 })
    assert.isFalse(inStep(10, 30))
    assert.isTrue(inStep(10, 10.2))
  })
})

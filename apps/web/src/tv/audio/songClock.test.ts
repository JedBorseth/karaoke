import { assert, describe, it } from "@effect/vitest"
import {
  audibleContextTime,
  defaultTuning,
  emptyOutputClock,
  estimatedAudibleContextTime,
  heardSongSeconds,
  type OutputClock,
  observeOutput,
  pauseAt,
  playingSongSecondsAt,
  songSecondsAt,
  startAt,
  stopped
} from "./songClock.ts"

/** Readings of a context whose sample at the speakers is `offsetMs` behind `performance.now()`. */
const readings = (offsetMs: number, from: number, count: number, jitterMs: (i: number) => number = () => 0) =>
  Array.from({ length: count }, (_, i) => {
    const contextTime = from + i * 0.016
    return { contextTime, performanceTime: contextTime * 1000 + offsetMs + jitterMs(i) }
  })

const observeAll = (clock: OutputClock, all: ReadonlyArray<{ contextTime: number; performanceTime: number }>) =>
  all.reduce((acc, reading) => observeOutput(acc, reading), clock)

describe("OutputClock", () => {
  it("ignores the zeros a suspended context reports", () => {
    assert.deepStrictEqual(observeOutput(emptyOutputClock, { contextTime: 0, performanceTime: 0 }), emptyOutputClock)
    assert.strictEqual(audibleContextTime(emptyOutputClock, 1000), undefined)
  })

  it("maps performance.now() to the context time at the speakers", () => {
    const clock = observeOutput(emptyOutputClock, { contextTime: 2, performanceTime: 5000 })
    assert.strictEqual(clock.offsetMs, 3000)
    // 100 ms later in page time is 0.1 s later in context time.
    assert.closeTo(audibleContextTime(clock, 5100) ?? Number.NaN, 2.1, 1e-9)
  })

  it("averages out jitter", () => {
    // Readings move in audio-buffer steps: ±5 ms around the true offset.
    const clock = observeAll(
      emptyOutputClock,
      readings(1234, 1, 200, (i) => (i % 2 === 0 ? 5 : -5))
    )
    assert.closeTo(clock.offsetMs ?? Number.NaN, 1234, 1)
  })

  it("drops a lone outlier", () => {
    const settled = observeAll(emptyOutputClock, readings(1000, 1, 50))
    const spiked = observeOutput(settled, { contextTime: 2, performanceTime: 2000 + 1000 + 80 })
    assert.strictEqual(spiked.offsetMs, settled.offsetMs)
    assert.strictEqual(spiked.outliers, 1)
    // The next good reading clears the count.
    assert.strictEqual(observeOutput(spiked, { contextTime: 2.016, performanceTime: 2016 + 1000 }).outliers, 0)
  })

  it("starts over when the clocks really moved", () => {
    const settled = observeAll(emptyOutputClock, readings(1000, 1, 50))
    // The context was suspended for 2 s: every later reading is 2 s off.
    const moved = observeAll(settled, readings(3000, 3, defaultTuning.resyncAfter))
    assert.strictEqual(moved.offsetMs, 3000)
    assert.strictEqual(moved.samples, 1)
  })

  it("follows slow drift between the clocks", () => {
    // The audio clock runs 100 ppm slow: 0.1 ms per second of context time.
    const drifting = Array.from({ length: 3000 }, (_, i) => {
      const contextTime = 1 + i * 0.016
      return { contextTime, performanceTime: contextTime * 1000 + 500 + contextTime * 0.1 }
    })
    const clock = observeAll(emptyOutputClock, drifting)
    const last = drifting[drifting.length - 1]
    assert.isDefined(last)
    if (last !== undefined) {
      assert.closeTo(clock.offsetMs ?? Number.NaN, last.performanceTime - last.contextTime * 1000, 0.1)
    }
  })

  it("falls back to the context's reported latency", () => {
    assert.closeTo(estimatedAudibleContextTime(10, 0.04, 0.01), 9.95, 1e-9)
    assert.strictEqual(estimatedAudibleContextTime(10, -1, 0), 10)
  })
})

describe("Transport", () => {
  it("knows nothing when stopped", () => {
    assert.strictEqual(songSecondsAt(stopped, 12), undefined)
    assert.strictEqual(heardSongSeconds(stopped, 12, 0), undefined)
  })

  it("counts song time from a scheduled start", () => {
    const running = startAt(10, 30, 240, 0.05)
    assert.strictEqual(running.startContextTime, 10.05)
    // Holds at the start until the source starts.
    assert.strictEqual(songSecondsAt(running, 10), 30)
    assert.closeTo(songSecondsAt(running, 12.05) ?? Number.NaN, 32, 1e-9)
    // Never past the end.
    assert.strictEqual(songSecondsAt(running, 1000), 240)
  })

  it("clamps a start outside the song", () => {
    assert.strictEqual(startAt(0, -5, 240, 0).startSongSeconds, 0)
    assert.strictEqual(startAt(0, 999, 240, 0).startSongSeconds, 240)
  })

  it("pauses where the song was scheduled, and resumes from there", () => {
    const running = startAt(0, 0, 240, 0)
    const paused = pauseAt(running, 42.5)
    assert.deepStrictEqual(paused, { _tag: "Paused", songSeconds: 42.5, durationSeconds: 240 })
    assert.strictEqual(songSecondsAt(paused, 1000), 42.5)
    assert.strictEqual(pauseAt(paused, 50), paused)
    const resumed = startAt(100, 42.5, 240, 0.05)
    assert.closeTo(songSecondsAt(resumed, 101.05) ?? Number.NaN, 43.5, 1e-9)
  })

  it("says which song second plays at a moment only while the song is playing", () => {
    const running = startAt(10, 30, 240, 0.05)
    assert.strictEqual(playingSongSecondsAt(stopped, 12), undefined)
    assert.strictEqual(playingSongSecondsAt(pauseAt(running, 31), 12), undefined)
    // Before the source starts, and after the song ends, nothing plays.
    assert.strictEqual(playingSongSecondsAt(running, 10), undefined)
    assert.closeTo(playingSongSecondsAt(running, 12.05) ?? Number.NaN, 32, 1e-9)
    assert.strictEqual(playingSongSecondsAt(running, 1000), undefined)
  })

  it("holds the lyrics back by the A/V offset", () => {
    const running = startAt(0, 0, 240, 0)
    assert.closeTo(heardSongSeconds(running, 10, 120) ?? Number.NaN, 9.88, 1e-9)
    // A negative offset runs the lyrics ahead.
    assert.closeTo(heardSongSeconds(running, 10, -50) ?? Number.NaN, 10.05, 1e-9)
    // Never before the start.
    assert.strictEqual(heardSongSeconds(running, 0.05, 120), 0)
  })
})

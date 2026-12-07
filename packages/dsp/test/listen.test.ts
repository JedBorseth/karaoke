// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { describe, expect, test } from "vitest"
import { makeBatch, makeListener, noteName } from "../src/listen.ts"

const tone = (hz: number, rate: number, length: number, amplitude = 0.2): Float32Array =>
  Float32Array.from(
    { length },
    (_, i) =>
      amplitude * Math.sin((2 * Math.PI * hz * i) / rate) + amplitude * 0.4 * Math.sin((4 * Math.PI * hz * i) / rate)
  )

describe("the singer's mic", () => {
  test("hears a sung note at its pitch, at the usual mic rates", () => {
    for (const rate of [16_000, 44_100, 48_000]) {
      const listener = makeListener(rate)
      const reading = listener.listen(tone(220, rate, 4096))
      expect(reading.midi).not.toBeNull()
      expect(Math.abs((reading.midi ?? 0) - 57)).toBeLessThan(0.1)
      expect(reading.level).toBeGreaterThan(0.5)
    }
  })

  test("the room quiet is no singing, and a quiet hum over a loud room is none either", () => {
    const listener = makeListener(48_000)
    expect(listener.listen(new Float32Array(4096)).midi).toBeNull()
    const loud = makeListener(48_000)
    // The room has been loud for a while: a hum at that level isn't singing.
    for (let i = 0; i < 20; i++) loud.listen(tone(110, 48_000, 4096, 0.05))
    expect(loud.listen(tone(220, 48_000, 4096, 0.05)).midi).toBeNull()
    expect(loud.listen(tone(220, 48_000, 4096, 0.4)).midi).not.toBeNull()
  })

  test("the room's level is the quieter end of the last few seconds, not their average", () => {
    const listener = makeListener(48_000)
    // Five seconds of a loud room, then a second of quiet: the room is quiet now.
    for (let i = 0; i < 150; i++) listener.listen(tone(110, 48_000, 4096, 0.1))
    for (let i = 0; i < 34; i++) listener.listen(new Float32Array(4096))
    // A hum well above the quiet end counts as singing, where it would not have before.
    expect(listener.listen(tone(220, 48_000, 4096, 0.05)).midi).not.toBeNull()
  })

  test("a singer who only stops to breathe is heard all the way through", () => {
    const listener = makeListener(48_000)
    // A quiet room, then thirty seconds of four-second phrases, loud and soft,
    // each followed by half a second's breath.
    for (let i = 0; i < 30; i++) listener.listen(tone(110, 48_000, 4096, 0.01))
    let sung = 0
    let heard = 0
    for (let reading = 0; reading < 30 * 30; reading++) {
      const phrase = reading % 135
      if (phrase >= 120) {
        listener.listen(tone(110, 48_000, 4096, 0.01))
        continue
      }
      const amplitude = phrase % 40 < 20 ? 0.25 : 0.08
      sung++
      if (listener.listen(tone(220 + (phrase % 7) * 15, 48_000, 4096, amplitude)).midi !== null) heard++
    }
    expect(heard).toBe(sung)
  })

  test("loud noise is not a pitch", () => {
    const listener = makeListener(48_000)
    let state = 12345
    const hiss = Float32Array.from({ length: 4096 }, () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      return (state / 0xffffffff - 0.5) * 0.5
    })
    const reading = listener.listen(hiss)
    expect(reading.level).toBeGreaterThan(0.5)
    expect(reading.midi).toBeNull()
  })

  test("a short buffer gives nothing", () => {
    const listener = makeListener(48_000)
    expect(listener.listen(new Float32Array(100))).toEqual({
      midi: null,
      level: 0
    })
    expect(listener.samplesNeeded).toBeLessThanOrEqual(4096)
  })

  test("takes only the end of the buffer it is given", () => {
    const listener = makeListener(48_000)
    const buffer = new Float32Array(8192)
    // Silence, then a note that fills the last `samplesNeeded` samples.
    buffer.set(tone(440, 48_000, listener.samplesNeeded), buffer.length - listener.samplesNeeded)
    expect(Math.abs((listener.listen(buffer).midi ?? 0) - 69)).toBeLessThan(0.1)
  })

  test("reuses caller-provided output object for zero-allocation hot paths", () => {
    const listener = makeListener(48_000)
    const out = { midi: null as number | null, level: 0 }
    const returned = listener.listen(tone(440, 48_000, 4096), out)
    expect(returned).toBe(out)
    expect(Math.abs((out.midi ?? 0) - 69)).toBeLessThan(0.1)
    expect(out.level).toBeGreaterThan(0.5)
  })

  test("a batch stamps each reading with how long before sending it was heard", () => {
    const batch = makeBatch()
    batch.add({ midi: 60.123, level: 0.5 }, 1000)
    batch.add({ midi: null, level: 0.01 }, 1030)
    expect(batch.take(1100)).toEqual([
      [100, 60.123, 0.5],
      [70, null, 0.01]
    ])
    expect(batch.take(1200)).toEqual([])
  })

  test("a batch caps buffered readings to the most recent 100", () => {
    const batch = makeBatch()
    for (let i = 0; i < 120; i++) {
      batch.add({ midi: 60, level: 0.5 }, i * 30)
    }
    const samples = batch.take(120 * 30)
    expect(samples).toHaveLength(100)
    // Oldest kept reading is index 20 (at 600 ms), so msAgo is 3600 - 600 = 3000.
    expect(samples[0]?.[0]).toBe(3000)
  })

  test("noteName names the nearest note", () => {
    expect(noteName(69)).toBe("A4")
    expect(noteName(60.4)).toBe("C4")
    expect(noteName(61)).toBe("C♯4")
  })
})

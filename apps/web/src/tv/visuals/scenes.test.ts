import { assert, describe, it } from "@effect/vitest"
import { calmMusic, FBM_SIDE, fbmPixels, SPECTRUM_BANDS, writeCalmSpectrum } from "./noise.ts"
import {
  easeColor,
  IDLE_SCENES,
  MAX_RENDER_PIXELS,
  MIN_SCALE,
  medianOf,
  nextScale,
  renderSize,
  sceneFor,
  seedValue
} from "./scenes.ts"

describe("renderSize", () => {
  it("draws a 4K screen no bigger than the cap, in its own shape", () => {
    const { width, height } = renderSize(3840, 2160)
    assert.isAtMost(width * height, MAX_RENDER_PIXELS)
    assert.closeTo(width / height, 16 / 9, 0.01)
    assert.deepStrictEqual(renderSize(3840, 2160), { width: 1920, height: 1080 })
  })

  it("draws a small box at its own size, and an empty one at a pixel", () => {
    assert.deepStrictEqual(renderSize(1280, 720), { width: 1280, height: 720 })
    assert.deepStrictEqual(renderSize(0, 0), { width: 1, height: 1 })
    assert.deepStrictEqual(renderSize(Number.NaN, 100), { width: 1, height: 1 })
  })
})

describe("sceneFor", () => {
  it("gives a song the same scene every time, and uses every idle scene", () => {
    assert.strictEqual(sceneFor("entry-1"), sceneFor("entry-1"))
    const seen = new Set(Array.from({ length: 40 }, (_, i) => sceneFor(`entry-${i}`)))
    assert.deepStrictEqual([...seen].sort(), [...IDLE_SCENES].sort())
  })

  it("seeds between 0 and 1", () => {
    for (const seed of ["", "stage", "e1", "a much longer queue entry id"]) {
      const value = seedValue(seed)
      assert.isTrue(value >= 0 && value < 1, `${seed}: ${value}`)
    }
    assert.notStrictEqual(seedValue("e1"), seedValue("e2"))
  })
})

describe("nextScale", () => {
  it("draws smaller while frames come slow, never below the floor, and bigger again at 60", () => {
    assert.closeTo(nextScale(1, 33), 0.85, 1e-9)
    assert.strictEqual(nextScale(MIN_SCALE, 50), MIN_SCALE)
    assert.strictEqual(nextScale(0.8, 18.5), 0.8)
    assert.closeTo(nextScale(0.8, 16.7), 0.84, 1e-9)
    assert.strictEqual(nextScale(1, 16.7), 1)
  })
})

describe("medianOf", () => {
  it("takes the middle, so one long hitch doesn't drag a second of 60 fps down", () => {
    assert.strictEqual(medianOf([]), 0)
    assert.strictEqual(medianOf([16.7, 400, 16.6]), 16.7)
    assert.strictEqual(medianOf([1, 2, 3, 4]), 2.5)
    const second = [...Array.from({ length: 57 }, () => 16.7), 240, 240, 240]
    assert.strictEqual(nextScale(1, medianOf(second)), 1)
  })
})

describe("easeColor", () => {
  it("stays put with no time, and arrives over the ease", () => {
    assert.deepStrictEqual(easeColor([0, 0, 0], [1, 0.5, 0], 0), [0, 0, 0])
    const [red, green] = easeColor([0, 0, 0], [1, 0.5, 0], 1.5)
    assert.closeTo(red, 0.95, 0.01)
    assert.closeTo(green, 0.475, 0.01)
  })
})

describe("fbmPixels", () => {
  const pixels = fbmPixels()
  const at = (column: number, row: number, channel: number) => pixels[(row * FBM_SIDE + column) * 4 + channel] ?? 0

  it("is the same every time", () => {
    assert.deepStrictEqual(fbmPixels(), pixels)
    assert.strictEqual(pixels.length, FBM_SIDE * FBM_SIDE * 4)
  })

  it("tiles without seams, so the scenes can read it at any scale", () => {
    let worst = 0
    for (let i = 0; i < FBM_SIDE; i++) {
      worst = Math.max(
        worst,
        Math.abs(at(0, i, 0) - at(FBM_SIDE - 1, i, 0)),
        Math.abs(at(i, 0, 0) - at(i, FBM_SIDE - 1, 0))
      )
    }
    // Neighbors one pixel apart, across the wrap.
    assert.isAtMost(worst, 12)
  })
})

describe("calm music", () => {
  it("keeps every value between 0 and 1, and moves", () => {
    const bands = new Uint8Array(SPECTRUM_BANDS)
    const seen = new Set<number>()
    for (let seconds = 0; seconds < 60; seconds += 0.7) {
      const music = calmMusic(seconds)
      for (const value of [music.energy, music.bass, ...music.bands]) assert.isTrue(value >= 0 && value <= 1)
      writeCalmSpectrum(bands, seconds)
      seen.add(bands[0] ?? 0)
    }
    assert.isAbove(seen.size, 10)
  })
})

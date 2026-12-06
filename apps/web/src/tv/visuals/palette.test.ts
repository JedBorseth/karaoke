// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { assert, describe, it } from "@effect/vitest"
import {
  backdropColor,
  coverColors,
  coverPalette,
  DEFAULT_BACKDROP,
  DEFAULT_COLORS,
  hsv,
  oklabToRgb,
  type Pixels,
  type Rgb,
  rgbToOklab,
  toHex
} from "./palette.ts"

type Rgb8 = readonly [number, number, number]

/** A 64 × 64 RGBA cover drawn by `pixel`, as a canvas would read it. */
const coverOf = (pixel: (x: number, y: number) => Rgb8): Pixels => {
  const data = new Uint8ClampedArray(64 * 64 * 4)
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 64; x++) {
      const [red, green, blue] = pixel(x, y)
      data.set([red, green, blue, 255], (y * 64 + x) * 4)
    }
  }
  return { data, channels: 4 }
}

/** Packed RGB pixels: each color repeated `count` times. */
const runs = (...colors: ReadonlyArray<readonly [Rgb8, number]>): Pixels => ({
  data: Uint8Array.from(colors.flatMap(([color, count]) => Array.from({ length: count }, () => color).flat())),
  channels: 3
})

const hueDegrees = (color: Rgb): number => (hsv(color)[0] ?? 0) * 360
const labOf = ([red, green, blue]: Rgb) => rgbToOklab(red * 255, green * 255, blue * 255)
const labHue = ({ a, b }: { readonly a: number; readonly b: number }) => Math.atan2(b, a)

/** True when the backdrop for `pixels` has the hue of `[red, green, blue]`. */
const backdropHasHue = (pixels: Pixels, [red, green, blue]: Rgb8): boolean => {
  const backdrop = backdropColor(pixels)
  return backdrop !== undefined && Math.abs(labHue(labOf(backdrop)) - labHue(rgbToOklab(red, green, blue))) < 0.1
}

describe("coverColors", () => {
  it("paints a grey cover with a yellow title in strong yellow", () => {
    // Black and white, with a yellow-green title (#c8e632, hue 72°) over a tenth of it.
    const [strong] = coverColors(
      coverOf((x, y) => {
        if (y < 6) return [200, 230, 50]
        const grey = (x * 3 + y) % 200
        return [grey, grey, grey]
      })
    )
    const [, sat, value] = hsv(strong)
    assert.closeTo(hueDegrees(strong), 72, 3)
    assert.isAtLeast(sat ?? 0, 0.9)
    assert.strictEqual(value, 1)
  })

  it("paints a red and blue cover red first and blue second", () => {
    const colors = coverColors(coverOf((x) => (x < 40 ? [200, 20, 30] : [20, 40, 210])))
    const hue = hueDegrees(colors[0])
    assert.isTrue(hue > 350 || hue < 6, `${hue}`)
    assert.closeTo(hueDegrees(colors[3]), 232, 4)
  })

  it("doesn't take a speck of another color as the second", () => {
    // Red, with a blue dot on 2% of it: the second is red's neighbor, 40° round (orange).
    const colors = coverColors(coverOf((x, y) => (x < 9 && y < 9 ? [20, 40, 210] : [200, 20, 30])))
    assert.closeTo(hueDegrees(colors[3]), 37, 4)
  })

  it("makes a dull color strong in its own hue", () => {
    // A muted teal, #5a8c8c (hue 180°, saturation 0.36).
    const [strong] = coverColors(coverOf(() => [90, 140, 140]))
    assert.closeTo(hueDegrees(strong), 180, 1)
    assert.isAtLeast(hsv(strong)[1] ?? 0, 0.9)
  })

  it("doesn't round a hue on a bucket's edge", () => {
    // Hue 45° sits exactly where two of the 24 buckets meet.
    assert.closeTo(hueDegrees(coverColors(coverOf(() => [255, 191, 0]))[0]), 45, 1)
  })

  it("keeps one hue through every shade, each darker", () => {
    const colors = coverColors(coverOf(() => [200, 20, 30]))
    const [strong, deeper, deep] = colors
    for (const shade of [strong, deeper, deep]) assert.closeTo(hueDegrees(shade), hueDegrees(strong), 1)
    assert.isAbove(hsv(strong)[2] ?? 0, hsv(deeper)[2] ?? 0)
    assert.isAbove(hsv(deeper)[2] ?? 0, hsv(deep)[2] ?? 0)
  })

  it("paints a grey cover, or no cover, in the stage's own colors", () => {
    assert.deepStrictEqual(
      coverColors(
        coverOf((x, y) => {
          const grey = (x + y) * 2
          return [grey, grey, grey]
        })
      ),
      DEFAULT_COLORS
    )
    assert.deepStrictEqual(coverColors({ data: [], channels: 4 }), DEFAULT_COLORS)
  })
})

describe("OKLab", () => {
  it("round-trips sRGB through OKLab", () => {
    const colors: ReadonlyArray<Rgb8> = [
      [255, 0, 0],
      [18, 129, 182],
      [139, 206, 0],
      [0, 0, 0],
      [255, 255, 255]
    ]
    for (const [red, green, blue] of colors) {
      assert.deepStrictEqual(oklabToRgb(rgbToOklab(red, green, blue)), [red, green, blue])
    }
  })
})

describe("backdropColor", () => {
  it("gives a single-color cover's hue", () => {
    assert.isTrue(backdropHasHue(runs([[139, 206, 0], 2304]), [139, 206, 0]))
  })

  it("lets a large colorful area beat a small brighter one", () => {
    assert.isTrue(backdropHasHue(runs([[20, 60, 160], 1600], [[250, 220, 20], 120], [[0, 0, 0], 584]), [20, 60, 160]))
  })

  it("merges shades that look alike", () => {
    assert.isTrue(
      backdropHasHue(
        runs([[200, 30, 30], 1000], [[205, 34, 32], 1000], [[30, 200, 30], 20], [[255, 255, 255], 284]),
        [202, 32, 31]
      )
    )
  })

  it("darkens a bright cover in its own hue", () => {
    const backdrop = backdropColor(runs([[250, 200, 30], 2304]))
    assert.isDefined(backdrop)
    const color = labOf(backdrop ?? [0, 0, 0])
    assert.isAtMost(color.l, 0.365)
    assert.isAtLeast(color.l, 0.235)
    assert.isAbove(Math.hypot(color.a, color.b), 0.04)
    assert.isBelow(Math.abs(labHue(color) - labHue(rgbToOklab(250, 200, 30))), 0.1)
  })

  it("lets a colored area beat a larger black one", () => {
    assert.isTrue(backdropHasHue(runs([[0, 0, 0], 1400], [[20, 60, 160], 900]), [20, 60, 160]))
  })

  it("gives a black-and-white cover a dark grey", () => {
    const backdrop = backdropColor(runs([[255, 255, 255], 1800], [[0, 0, 0], 504])) ?? [1, 0, 0]
    assert.isBelow(Math.max(...backdrop) - Math.min(...backdrop), 3 / 255)
    assert.isAtMost(labOf(backdrop).l, 0.365)
  })

  it("gives nothing for an empty image, so the palette falls back to the stage's", () => {
    assert.isUndefined(backdropColor({ data: new Uint8Array(), channels: 3 }))
    assert.deepStrictEqual(coverPalette({ data: [], channels: 4 }).backdrop, DEFAULT_BACKDROP)
  })
})

describe("toHex", () => {
  it("writes channels 0 to 1 as #rrggbb, clamped", () => {
    assert.strictEqual(toHex([1, 0.5, 0]), "#ff8000")
    assert.strictEqual(toHex([2, -1, 0.0039]), "#ff0001")
  })
})

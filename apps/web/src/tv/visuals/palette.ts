// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

/*
 * What the TV's visuals take from a song's cover. Pure functions over packed
 * pixels, so they run (and are tested) anywhere; `coverPixels.ts` reads the
 * pixels in the browser.
 *
 * - `coverColors` is the light the scenes are drawn in: the cover's strong
 *   color in three shades, then a second color (the music TV's `look.rs`).
 * - `backdropColor` is the one dark color the cover reads as, for the plain
 *   gradient shown when WebGL 2 isn't there (the music server's palette).
 */

/** A color, each channel 0 to 1. */
export type Rgb = readonly [number, number, number]

/**
 * The cover's light, for the shaders' `uColorA` to `uColorD`: the strong
 * color at full strength, a little deeper, and deep (one hue throughout),
 * then a second color at full strength.
 */
export type CoverColors = readonly [Rgb, Rgb, Rgb, Rgb]

export interface CoverPalette {
  readonly colors: CoverColors
  /** Dark enough for white text on it. */
  readonly backdrop: Rgb
}

/** Packed 8-bit pixels: `channels` bytes each (3 for RGB, 4 for RGBA; alpha is ignored). */
export interface Pixels {
  readonly data: ArrayLike<number>
  readonly channels: 3 | 4
}

const pixelCount = ({ data, channels }: Pixels): number => Math.floor(data.length / channels)

const forEachPixel = (pixels: Pixels, f: (red: number, green: number, blue: number) => void): void => {
  const { data, channels } = pixels
  const count = pixelCount(pixels)
  for (let i = 0; i < count; i++) {
    const at = i * channels
    f(data[at] ?? 0, data[at + 1] ?? 0, data[at + 2] ?? 0)
  }
}

const withSecond = ([red, green, blue]: Rgb, second: Rgb): CoverColors => [
  [red, green, blue],
  [red * 0.75, green * 0.75, blue * 0.75],
  [red * 0.5, green * 0.5, blue * 0.5],
  second
]

/** The stage's own pink, with its spotlight yellow second: for a song without a colorful cover. */
export const DEFAULT_COLORS: CoverColors = withSecond([1, 0.31, 0.64], [1, 0.84, 0.04])
/** The stage's own background, a touch lifted. */
export const DEFAULT_BACKDROP: Rgb = [0.09, 0.07, 0.14]
export const DEFAULT_PALETTE: CoverPalette = { colors: DEFAULT_COLORS, backdrop: DEFAULT_BACKDROP }

// HSV --------------------------------------------------------------------

/** Hue (0 to 1), saturation and value of `[red, green, blue]` (each 0 to 1). */
export const hsv = ([red, green, blue]: Rgb): Rgb => {
  const max = Math.max(red, green, blue)
  const min = Math.min(red, green, blue)
  const chroma = max - min
  if (chroma <= 0) return [0, 0, max]
  const sector =
    max === red
      ? ((((green - blue) / chroma) % 6) + 6) % 6
      : max === green
        ? (blue - red) / chroma + 2
        : (red - green) / chroma + 4
  return [sector / 6, chroma / max, max]
}

export const fromHsv = (hue: number, sat: number, value: number): Rgb => {
  const channel = (n: number) => {
    const k = (((n + hue * 6) % 6) + 6) % 6
    return value - value * sat * Math.min(1, Math.max(0, Math.min(k, 4 - k)))
  }
  return [channel(5), channel(3), channel(1)]
}

// THE COVER'S LIGHT --------------------------------------------------------

const HUES = 24
/** The cover's color is pushed at least this saturated, so it reads strong. */
const MIN_SATURATION = 0.9
/** A second color is a hue at least this many buckets (60°) from the strong color's... */
const SECOND_APART = 4
/** ...that holds at least this share of what the strong color does, so a speck of color doesn't count. */
const SECOND_SHARE = 0.12
/** A cover of one hue gets its neighbor this far round the color wheel. */
const NEIGHBOR_TURN = 40 / 360

const bucket = (hue: number): number => Math.min(HUES - 1, Math.floor(hue * HUES))

/**
 * The cover's main color, made strong: the hue that covers the most of it,
 * weighed by how colorful each pixel is, at full brightness and at least
 * `MIN_SATURATION`. The hue is the average of the cover's own pixels near
 * it, not a rounded one, so a yellow title paints that same yellow. A grey
 * cover gets `DEFAULT_COLORS`.
 *
 * Then its second color, made strong the same way: the next heaviest hue at
 * least `SECOND_APART` from the first, if the cover holds enough of it, or
 * else the strong color's neighbor, `NEIGHBOR_TURN` round the wheel, a
 * little paler, so a cover of one hue still gets two related colors.
 */
export const coverColors = (pixels: Pixels): CoverColors => {
  const colorful: Array<{ readonly hue: number; readonly sat: number; readonly strength: number }> = []
  forEachPixel(pixels, (red, green, blue) => {
    const [hue, sat, value] = hsv([red / 255, green / 255, blue / 255])
    if (sat >= 0.25 && value >= 0.2) colorful.push({ hue, sat, strength: sat * value })
  })
  const weight = new Array<number>(HUES).fill(0)
  for (const { hue, strength } of colorful) {
    const b = bucket(hue)
    weight[b] = (weight[b] ?? 0) + strength
  }
  const total = weight.reduce((sum, w) => sum + w, 0)
  if (total === 0 || total < pixelCount(pixels) * 0.01) return DEFAULT_COLORS

  // The heaviest run of three neighboring buckets, so a hue that sits on a
  // bucket's edge is not split in two.
  const around = (center: number) => [0, 1, 2].map((step) => (center + HUES - 1 + step) % HUES)
  const run = (center: number) => around(center).reduce((sum, b) => sum + (weight[b] ?? 0), 0)
  const heaviest = (candidates: ReadonlyArray<number>): number | undefined =>
    candidates.reduce<number | undefined>((best, b) => (best === undefined || run(b) > run(best) ? b : best), undefined)
  const buckets = Array.from({ length: HUES }, (_, b) => b)
  const peak = heaviest(buckets) ?? 0

  // The weighted average hue on the color wheel of the pixels in a run, and
  // their average saturation, made strong.
  const strong = (center: number): Rgb => {
    const near = new Set(around(center))
    let x = 0
    let y = 0
    let sat = 0
    let sum = 0
    for (const pixel of colorful) {
      if (!near.has(bucket(pixel.hue))) continue
      const angle = pixel.hue * 2 * Math.PI
      x += Math.cos(angle) * pixel.strength
      y += Math.sin(angle) * pixel.strength
      sat += pixel.sat * pixel.strength
      sum += pixel.strength
    }
    const hue = (((Math.atan2(y, x) / (2 * Math.PI)) % 1) + 1) % 1
    return [hue, Math.min(1, Math.max(MIN_SATURATION, sat / Math.max(sum, 1e-6))), 1]
  }

  const [hue, sat] = strong(peak)
  const apart = (b: number) => {
    const distance = (b + HUES - peak) % HUES
    return Math.min(distance, HUES - distance) >= SECOND_APART
  }
  const other = heaviest(buckets.filter(apart))
  const second =
    other !== undefined && run(other) >= run(peak) * SECOND_SHARE
      ? fromHsv(...strong(other))
      : fromHsv((hue + NEIGHBOR_TURN) % 1, 0.75, 1)
  return withSecond(fromHsv(hue, sat, 1), second)
}

// THE BACKDROP -------------------------------------------------------------
//
// The pixels are clustered with k-means in OKLab, where distance follows how
// different two colors look, and clusters that look alike are merged. The
// cover's color is the cluster that fills the most of it, weighted toward
// colorful ones, so a colored area beats a much larger black one. Greys can
// win, so a black-and-white cover gets a dark grey.

const CLUSTERS = 8
const ITERATIONS = 12
/** Clusters closer than this in OKLab read as one color. */
const MERGE_DISTANCE = 0.08

export interface Lab {
  readonly l: number
  readonly a: number
  readonly b: number
}

const toLinear = (channel: number): number => {
  const value = channel / 255
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
}

const toGamma = (value: number): number => {
  const clamped = Math.min(1, Math.max(0, value))
  const encoded = clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * clamped ** (1 / 2.4) - 0.055
  return Math.round(encoded * 255)
}

/** sRGB (0-255) to OKLab, from Björn Ottosson's reference implementation. */
export const rgbToOklab = (red: number, green: number, blue: number): Lab => {
  const r = toLinear(red)
  const g = toLinear(green)
  const b = toLinear(blue)
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  return {
    l: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
  }
}

/** Linear sRGB of an OKLab color, unclamped. */
const oklabToLinear = ({ l, a, b }: Lab): Rgb => {
  const lp = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const mp = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const sp = (l - 0.0894841775 * a - 1.291485548 * b) ** 3
  return [
    4.0767416621 * lp - 3.3077115913 * mp + 0.2309699292 * sp,
    -1.2684380046 * lp + 2.6097574011 * mp - 0.3413193965 * sp,
    -0.0041960863 * lp - 0.7034186147 * mp + 1.707614701 * sp
  ]
}

/** OKLab to sRGB (0-255). */
export const oklabToRgb = (lab: Lab): Rgb => {
  const [r, g, b] = oklabToLinear(lab)
  return [toGamma(r), toGamma(g), toGamma(b)]
}

const distanceSquared = (x: Lab, y: Lab): number => (x.l - y.l) ** 2 + (x.a - y.a) ** 2 + (x.b - y.b) ** 2

const chroma = ({ a, b }: Lab): number => Math.hypot(a, b)

interface Cluster {
  readonly center: Lab
  readonly count: number
}

/**
 * Deterministic seeding: start from the pixel nearest the average color,
 * then repeatedly take the pixel farthest from every seed so far.
 */
const seed = (pixels: ReadonlyArray<Lab>, count: number): Array<Lab> => {
  let sl = 0
  let sa = 0
  let sb = 0
  for (const pixel of pixels) {
    sl += pixel.l
    sa += pixel.a
    sb += pixel.b
  }
  const mean = { l: sl / pixels.length, a: sa / pixels.length, b: sb / pixels.length }
  const nearest = new Float64Array(pixels.length).fill(Number.POSITIVE_INFINITY)
  let next = pixels.reduce(
    (best, pixel) => (distanceSquared(pixel, mean) < distanceSquared(best, mean) ? pixel : best),
    pixels[0] ?? mean
  )
  const seeds: Array<Lab> = []
  while (seeds.length < count) {
    const current = next
    seeds.push(current)
    let farthest = 0
    pixels.forEach((pixel, index) => {
      const distance = Math.min(nearest[index] ?? Number.POSITIVE_INFINITY, distanceSquared(pixel, current))
      nearest[index] = distance
      if (distance > farthest) {
        farthest = distance
        next = pixel
      }
    })
    if (farthest === 0) break
  }
  return seeds
}

const kMeans = (pixels: ReadonlyArray<Lab>): Array<Cluster> => {
  let centers = seed(pixels, CLUSTERS)
  let counts: Array<number> = []
  for (let iteration = 0; iteration < ITERATIONS; iteration++) {
    const sums = centers.map(() => ({ l: 0, a: 0, b: 0 }))
    counts = centers.map(() => 0)
    for (const pixel of pixels) {
      let bestIndex = 0
      let bestDistance = Number.POSITIVE_INFINITY
      centers.forEach((center, index) => {
        const distance = distanceSquared(pixel, center)
        if (distance < bestDistance) {
          bestDistance = distance
          bestIndex = index
        }
      })
      const sum = sums[bestIndex]
      if (sum !== undefined) {
        sum.l += pixel.l
        sum.a += pixel.a
        sum.b += pixel.b
        counts[bestIndex] = (counts[bestIndex] ?? 0) + 1
      }
    }
    centers = centers.map((center, index) => {
      const count = counts[index] ?? 0
      const sum = sums[index]
      return count === 0 || sum === undefined ? center : { l: sum.l / count, a: sum.a / count, b: sum.b / count }
    })
  }
  return centers.map((center, index) => ({ center, count: counts[index] ?? 0 })).filter(({ count }) => count > 0)
}

/** Folds each cluster into a larger one that looks the same. */
const mergeAlike = (clusters: ReadonlyArray<Cluster>): Array<Cluster> => {
  const merged: Array<Cluster> = []
  for (const cluster of [...clusters].sort((x, y) => y.count - x.count)) {
    const index = merged.findIndex((other) => distanceSquared(other.center, cluster.center) < MERGE_DISTANCE ** 2)
    const other = merged[index]
    if (other === undefined) {
      merged.push(cluster)
      continue
    }
    const count = other.count + cluster.count
    const weigh = (pick: (lab: Lab) => number) =>
      (pick(other.center) * other.count + pick(cluster.center) * cluster.count) / count
    merged[index] = {
      center: { l: weigh(({ l }) => l), a: weigh(({ a }) => a), b: weigh(({ b }) => b) },
      count
    }
  }
  return merged
}

/** The backdrop is this light at most, so white text on it stays crisp... */
const BACKDROP_MAX_LIGHTNESS = 0.36
/** ...and this light at least, so it still reads as the cover's color. */
const BACKDROP_MIN_LIGHTNESS = 0.24
/** Stronger color than this glows too much behind the words. */
const BACKDROP_MAX_CHROMA = 0.13
/**
 * Added to a color's chroma when ranking, so a cover that is nearly all grey
 * or black still gets its own grey, while a colored area beats a much larger
 * dark one.
 */
const CHROMA_FLOOR = 0.03

const inGamut = (lab: Lab): boolean => oklabToLinear(lab).every((channel) => channel >= -0.0001 && channel <= 1.0001)

/**
 * The one dark color the cover reads as, each channel 0 to 1: the biggest
 * cluster weighted toward colorful ones, its lightness clamped so white text
 * sits on it well, and its chroma lowered until sRGB can show it. `undefined`
 * only when there are no pixels.
 */
export const backdropColor = (pixels: Pixels): Rgb | undefined => {
  const labs: Array<Lab> = []
  forEachPixel(pixels, (red, green, blue) => {
    labs.push(rgbToOklab(red, green, blue))
  })
  if (labs.length === 0) return undefined
  const score = ({ center, count }: Cluster) => count * (chroma(center) + CHROMA_FLOOR)
  const main = mergeAlike(kMeans(labs)).reduce<Cluster | undefined>(
    (winner, cluster) => (winner === undefined || score(cluster) > score(winner) ? cluster : winner),
    undefined
  )?.center
  if (main === undefined) return undefined
  const l = Math.min(BACKDROP_MAX_LIGHTNESS, Math.max(BACKDROP_MIN_LIGHTNESS, main.l))
  const hue = Math.atan2(main.b, main.a)
  const at = (c: number): Lab => ({ l, a: c * Math.cos(hue), b: c * Math.sin(hue) })
  let c = Math.min(BACKDROP_MAX_CHROMA, chroma(main))
  while (c > 0 && !inGamut(at(c))) c = Math.max(0, c - 0.005)
  const [red, green, blue] = oklabToRgb(at(c))
  return [red / 255, green / 255, blue / 255]
}

/** Everything the visuals take from a cover, or the stage's own colors when it has no pixels. */
export const coverPalette = (pixels: Pixels): CoverPalette => ({
  colors: coverColors(pixels),
  backdrop: backdropColor(pixels) ?? DEFAULT_BACKDROP
})

/** `#rrggbb` for a color with channels 0 to 1. */
export const toHex = (color: Rgb): string =>
  `#${color
    .map((channel) =>
      Math.round(Math.min(1, Math.max(0, channel)) * 255)
        .toString(16)
        .padStart(2, "0")
    )
    .join("")}`

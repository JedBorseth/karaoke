// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

/*
 * Pure numbers the scenes read: the fractal noise texture (`uFbm`), worked
 * out once on the CPU so a scene reads in one go what would take it four
 * reads and a loop, and the calm made-up music that moves the scenes until
 * the TV listens to the backing track.
 */

/** A well-mixed 32-bit hash. */
export const hash = (input: number): number => {
  let x = input >>> 0
  x ^= x >>> 16
  x = Math.imul(x, 0x7feb352d)
  x ^= x >>> 15
  x = Math.imul(x, 0x846ca68b)
  x ^= x >>> 16
  return x >>> 0
}

/** 0 to 1 from a hash. */
export const unit = (x: number): number => (hash(x) >>> 8) / (1 << 24)

/** Smooth noise along a line, 0 to 1, eased between whole numbers. */
export const smoothNoise = (x: number): number => {
  const i = Math.floor(x)
  const f = x - i
  const u = f * f * (3 - 2 * f)
  const a = unit(i >>> 0)
  const b = unit((i + 1) >>> 0)
  return a + (b - a) * u
}

const clamp01 = (x: number): number => Math.min(1, Math.max(0, x))

/** The fractal noise texture's side in pixels, and the units it spans. */
export const FBM_SIDE = 256
const FBM_UNITS = 8

/**
 * Fractal noise worked out ahead, `FBM_SIDE` square, RGBA: red is the value
 * (0 to 1), green and blue its slope across and up (0.5 is flat), and alpha
 * the same noise turned a quarter and moved, so one read gives two values
 * that don't follow each other. Four octaves, each finer and turned from the
 * last; the turns have whole numbers in them, so the texture tiles without
 * seams.
 */
export const fbmPixels = (): Uint8Array => {
  // Each octave's turn from the first, as rows: (2 -1; 1 2), then (0 -2; 2 0)
  // times the one before, twice.
  const turns: ReadonlyArray<readonly [number, number, number, number]> = [
    [1, 0, 0, 1],
    [2, -1, 1, 2],
    [-2, -4, 4, -2],
    [-8, 4, -4, -8]
  ]
  const total = 0.5 + 0.25 + 0.125 + 0.0625
  const perUnit = FBM_SIDE / FBM_UNITS
  const byte = (value: number) => Math.round(clamp01(value) * 255)
  const wrap = (cell: number) => (((Math.trunc(cell) % FBM_UNITS) + FBM_UNITS) % FBM_UNITS) >>> 0
  const smooth = (octave: number, x: number, y: number) => {
    const lattice = (cx: number, cy: number) => unit((hash((hash(octave) + wrap(cy)) >>> 0) + wrap(cx)) >>> 0)
    const ix = Math.floor(x)
    const iy = Math.floor(y)
    const fx = x - ix
    const fy = y - iy
    const ux = fx * fx * (3 - 2 * fx)
    const uy = fy * fy * (3 - 2 * fy)
    const dx = 6 * fx * (1 - fx)
    const dy = 6 * fy * (1 - fy)
    const a = lattice(ix, iy)
    const b = lattice(ix + 1, iy)
    const c = lattice(ix, iy + 1)
    const d = lattice(ix + 1, iy + 1)
    const twist = a - b - c + d
    return [a + (b - a) * ux + (c - a) * uy + twist * ux * uy, dx * (b - a + twist * uy), dy * (c - a + twist * ux)]
  }
  const fbmAt = (x: number, y: number) => {
    let value = 0
    let across = 0
    let up = 0
    let amplitude = 0.5
    turns.forEach(([a, b, c, d], octave) => {
      const shift = octave * 0.37
      const [n = 0, nx = 0, ny = 0] = smooth(octave, a * x + b * y + shift, c * x + d * y + shift * 1.7)
      value += amplitude * n
      across += amplitude * (a * nx + c * ny)
      up += amplitude * (b * nx + d * ny)
      amplitude *= 0.5
    })
    return [value / total, across / total, up / total] as const
  }
  const pixels = new Uint8Array(FBM_SIDE * FBM_SIDE * 4)
  for (let row = 0; row < FBM_SIDE; row++) {
    for (let column = 0; column < FBM_SIDE; column++) {
      const x = (column + 0.5) / perUnit
      const y = (row + 0.5) / perUnit
      const [value, across, up] = fbmAt(x, y)
      const [turned] = fbmAt(8 - y + 3.3, x + 1.9)
      const at = (row * FBM_SIDE + column) * 4
      pixels[at] = byte(value)
      pixels[at + 1] = byte(0.5 + across / 8)
      pixels[at + 2] = byte(0.5 + up / 8)
      pixels[at + 3] = byte(turned)
    }
  }
  return pixels
}

// CALM MADE-UP MUSIC ---------------------------------------------------------

/** How many bands the spectrum texture has, low to high. */
export const SPECTRUM_BANDS = 32

/** The music values a scene moves with, each 0 to 1. */
export interface MusicFrame {
  readonly energy: number
  readonly bass: number
  readonly bands: readonly [number, number, number, number]
}

/**
 * A slow, calm wander standing in for the backing track at `seconds`: no
 * beat (a made-up beat out of step with the song looks worse than none),
 * just a level and a spectrum that drift, so the scenes breathe.
 */
export const calmMusic = (seconds: number): MusicFrame => {
  const energy = 0.3 + 0.25 * smoothNoise(seconds * 0.11 + 17)
  const bass = 0.25 + 0.4 * smoothNoise(seconds * 0.23 + 3)
  const mids = 0.2 + 0.4 * smoothNoise(seconds * 0.19 + 41)
  const highs = 0.15 + 0.35 * smoothNoise(seconds * 0.29 + 73)
  return { energy, bass, bands: [bass, mids, highs, energy] }
}

/** The spectrum for `calmMusic` at `seconds`, written into `bands` (one byte a band, low to high). */
export const writeCalmSpectrum = (bands: Uint8Array, seconds: number): void => {
  const count = bands.length
  for (let band = 0; band < count; band++) {
    const x = band / Math.max(1, count - 1)
    // Fuller in the lows, each band wandering on its own.
    const level = (0.55 - 0.3 * x) * (0.45 + 0.55 * smoothNoise(seconds * (0.35 + 0.4 * x) + band * 7.3))
    bands[band] = Math.round(clamp01(level) * 255)
  }
}

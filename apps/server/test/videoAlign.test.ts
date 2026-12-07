import { assert, describe, it } from "@effect/vitest"
import {
  ALIGN_SAMPLE_RATE,
  alignFeatures,
  chooseOffsets,
  matchFeatures,
  stretchesOf,
  type WindowFits
} from "../src/video/align.ts"

const RATE = ALIGN_SAMPLE_RATE

/** The same numbers every run: a small linear congruential generator. */
const random = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

/** `seconds` of made-up music: tones starting at uneven times, each fading out. */
const music = (seconds: number, seed: number): Float32Array => {
  const next = random(seed)
  const out = new Float32Array(Math.round(seconds * RATE))
  let at = 0
  while (at < out.length) {
    const hz = 100 + next() * 3000
    const length = Math.round((0.08 + next() * 0.25) * RATE)
    const level = 0.2 + next() * 0.6
    for (let i = 0; i < length && at + i < out.length; i++) {
      out[at + i] = (out[at + i] ?? 0) + level * Math.exp(-i / (0.05 * RATE)) * Math.sin((2 * Math.PI * hz * i) / RATE)
    }
    at += Math.round((0.12 + next() * 0.35) * RATE)
  }
  return out
}

const quiet = (seconds: number, seed: number): Float32Array => {
  const next = random(seed)
  return Float32Array.from({ length: Math.round(seconds * RATE) }, () => (next() - 0.5) * 0.002)
}

const join = (...parts: ReadonlyArray<Float32Array>): Float32Array => {
  const out = new Float32Array(parts.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

const cut = (samples: Float32Array, from: number, to: number) =>
  samples.subarray(Math.round(from * RATE), Math.round(to * RATE))

/** A little of another sound on top, as a video's own mix might have. */
const withHiss = (samples: Float32Array, seed: number) => {
  const next = random(seed)
  return samples.map((value) => 0.9 * value + (next() - 0.5) * 0.05)
}

describe("lining a music video up with its song", () => {
  it("finds a video that starts late, to the hundredth of a second", () => {
    const song = music(60, 1)
    const video = withHiss(join(quiet(3.37, 2), song, quiet(5, 3)), 4)
    const match = matchFeatures(alignFeatures(song), alignFeatures(video))
    assert.strictEqual(match._tag, "Lined")
    if (match._tag !== "Lined") return
    assert.strictEqual(match.segments.length, 1)
    const [segment] = match.segments
    assert.strictEqual(segment?.start, 0)
    assert.closeTo(segment?.end ?? 0, 60, 0.05)
    assert.closeTo(segment?.offset ?? 0, 3.37, 0.02)
    assert.isAbove(match.confidence, 0.7)
  })

  it("follows a video that stops for a skit, jumping past it", () => {
    const song = music(70, 5)
    const video = join(quiet(2, 6), cut(song, 0, 30), music(10, 7), cut(song, 30, 70))
    const match = matchFeatures(alignFeatures(song), alignFeatures(video))
    assert.strictEqual(match._tag, "Lined")
    if (match._tag !== "Lined") return
    assert.strictEqual(match.segments.length, 2)
    const [before, after] = match.segments
    assert.closeTo(before?.offset ?? 0, 2, 0.02)
    assert.closeTo(after?.offset ?? 0, 12, 0.02)
    assert.strictEqual(before?.start, 0)
    // The jump comes within a window of the cut.
    assert.closeTo(before?.end ?? 0, 30, 6)
    assert.strictEqual(before?.end, after?.start)
    assert.closeTo(after?.end ?? 0, 70, 0.05)
    assert.isAbove(match.coverage, 0.9)
  })

  it("keeps one offset through a chorus the song repeats", () => {
    const verse1 = music(15, 8)
    const chorus = music(12, 9)
    const verse2 = music(15, 10)
    const song = join(verse1, chorus, verse2, chorus, music(10, 11))
    const video = join(quiet(4, 12), song)
    const match = matchFeatures(alignFeatures(song), alignFeatures(video))
    assert.strictEqual(match._tag, "Lined")
    if (match._tag !== "Lined") return
    assert.strictEqual(match.segments.length, 1)
    assert.closeTo(match.segments[0]?.offset ?? 0, 4, 0.02)
  })

  it("turns down a video of something else", () => {
    const match = matchFeatures(alignFeatures(music(60, 13)), alignFeatures(music(65, 14)))
    assert.strictEqual(match._tag, "Unlined")
  })

  it("turns down a video too short for most of the song", () => {
    const song = music(60, 15)
    const match = matchFeatures(alignFeatures(song), alignFeatures(cut(song, 0, 20)))
    assert.strictEqual(match._tag, "Unlined")
  })
})

describe("choosing offsets across the song", () => {
  const window = (start: number, fits: WindowFits["fits"]): WindowFits => ({ start, end: start + 12, fits })

  it("prefers staying on one offset to a slightly better fit elsewhere", () => {
    const windows = [
      window(0, [{ offset: 2, score: 0.9 }]),
      window(5, [
        { offset: 30, score: 0.92 },
        { offset: 2, score: 0.88 }
      ]),
      window(10, [{ offset: 2, score: 0.9 }])
    ]
    assert.deepStrictEqual(
      chooseOffsets(windows).map((fit) => fit?.offset),
      [2, 2, 2]
    )
  })

  it("leaves out a lone middling fit", () => {
    const windows = [window(0, [{ offset: 2, score: 0.5 }]), window(5, []), window(10, [])]
    const chosen = chooseOffsets(windows)
    assert.deepStrictEqual(stretchesOf(windows, chosen, 30, 40), [])
  })

  it("keeps stretches inside the video", () => {
    const windows = [window(0, [{ offset: -3, score: 0.9 }]), window(5, [{ offset: -3, score: 0.9 }])]
    const [stretch] = stretchesOf(windows, chooseOffsets(windows), 17, 10)
    assert.strictEqual(stretch?.start, 3)
    assert.strictEqual(stretch?.end, 13)
  })
})

describe("keeping the video playing forward", () => {
  const window = (start: number, offset: number, score = 0.85): WindowFits => ({
    start,
    end: start + 12,
    fits: [{ offset, score }]
  })

  it("drops a chorus matched to an earlier one, but keeps a cut verse", () => {
    // 0 to 40 s at +3; then two windows at -37 (the first chorus again); then +3 on.
    const windows = [0, 5, 10, 15, 20, 25].map((start) => window(start, 3))
    windows.push(window(30, -37), window(35, -37))
    windows.push(...[40, 45, 50, 55, 60].map((start) => window(start, 3.02)))
    const stretches = stretchesOf(
      windows,
      windows.map((w) => w.fits[0] ?? null),
      72,
      100
    )
    assert.deepStrictEqual(
      stretches.map((s) => s.offset),
      [3, 3.02]
    )
  })

  it("keeps a verse the video cuts: a lower offset after a gap as long as the cut", () => {
    const before = [0, 5, 10, 15].map((start) => window(start, 2))
    const after = [50, 55, 60].map((start) => window(start, -18))
    const windows = [
      ...before,
      ...[20, 25, 30, 35, 40, 45].map((start) => ({ start, end: start + 12, fits: [] })),
      ...after
    ]
    const stretches = stretchesOf(
      windows,
      windows.map((w) => w.fits[0] ?? null),
      72,
      100
    )
    assert.deepStrictEqual(
      stretches.map((s) => s.offset),
      [2, -18]
    )
  })
})

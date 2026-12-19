import { assert, describe, it } from "@effect/vitest"
import { Option } from "effect"
import { initialState, nextJob, type PrepState } from "../src/karaoke/status.ts"
import { keptAnalysis, SHOW_VERSION, showText } from "../src/show/analysis.ts"
import {
  BEAT_BINS,
  BEAT_CHUNK,
  BEAT_FPS,
  BEAT_SAMPLE_RATE,
  beatFramesOf,
  beatLogits,
  beatsFrom,
  chunkStarts,
  magnitudes,
  peakFrames
} from "../src/show/beats.ts"
import { CHROMA_RATE, onsetsOf, quantile, SHOW_RATE, STEM_SAMPLE_RATE, showFeatures } from "../src/show/features.ts"
import {
  barsOf,
  repeatedLines,
  type ShapeInput,
  type SungLine,
  shapeOf,
  stopsOf,
  tempoOf
} from "../src/show/sections.ts"

describe("beats", () => {
  it("splits a song into chunks as Beat This! does", () => {
    // A short song is one chunk, starting before 0 by the border.
    assert.deepStrictEqual(chunkStarts(100), [-6])
    // A long one: chunks 1488 frames apart, the last ending at the song's end.
    assert.deepStrictEqual(chunkStarts(4000), [-6, 1482, 4000 - 1494])
  })

  it("counts frames as torch.stft does with center=True", () => {
    assert.strictEqual(beatFramesOf(0), 1)
    assert.strictEqual(beatFramesOf(441), 2)
    assert.strictEqual(beatFramesOf(22_050), 51)
  })

  it("puts a tone in its own bin, scaled by 1/√1024", () => {
    const signal = Float32Array.from({ length: BEAT_SAMPLE_RATE }, (_, i) =>
      Math.sin((2 * Math.PI * 1000 * i) / BEAT_SAMPLE_RATE)
    )
    const { data, frames } = magnitudes(signal)
    const middle = Math.floor(frames / 2) * BEAT_BINS
    const row = Array.from(data.subarray(middle, middle + BEAT_BINS))
    const loudest = row.indexOf(Math.max(...row))
    assert.strictEqual(loudest, Math.round((1000 * 1024) / BEAT_SAMPLE_RATE))
    // A unit sine through a Hann window sums to about 1024 / 4 over its two bins' peak.
    assert.closeTo(Math.max(...row), 512 / 2 / 32, 1.5)
  })

  it("picks peaks over even odds, merging neighbours", () => {
    const logits = Float32Array.from([-5, 2, -5, -5, -5, -5, -5, 1, 1, -5, -5, -5, -1, -5, -5, -5, 3, 4, 3, -5])
    // 1: a lone peak. 7 and 8 tie and merge to 7.5. 12 is under 0. 17 beats its neighbours (16 and 18 don't).
    assert.deepStrictEqual(peakFrames(logits), [1, 7.5, 17])
  })

  it("moves each downbeat to its nearest beat", () => {
    const beat = new Float32Array(200).fill(-5)
    const downbeat = new Float32Array(200).fill(-5)
    for (let t = 10; t < 200; t += 25) beat[t] = 3
    downbeat[11] = 2
    downbeat[109] = 2
    const { beats, downbeats } = beatsFrom({ beat, downbeat })
    assert.deepStrictEqual(
      beats,
      [10, 35, 60, 85, 110, 135, 160, 185].map((t) => t / BEAT_FPS)
    )
    assert.deepStrictEqual(downbeats, [10 / BEAT_FPS, 110 / BEAT_FPS])
  })

  it("reads every frame of a long song, chunk by chunk, earlier chunks first", async () => {
    const frames = 4000
    const spectrum = { data: new Float32Array(frames * BEAT_BINS), frames }
    // Each frame's first bin holds its own index, so the fake model can tell where it is.
    for (let t = 0; t < frames; t++) spectrum.data[t * BEAT_BINS] = t
    const seen: Array<number> = []
    const logits = await beatLogits(spectrum, async (magnitude) => {
      assert.strictEqual(magnitude.length, BEAT_CHUNK * BEAT_BINS)
      const beat = new Float32Array(BEAT_CHUNK)
      for (let t = 0; t < BEAT_CHUNK; t++) {
        const frame = magnitude[t * BEAT_BINS] ?? 0
        beat[t] = frame > 0 && frame % 50 === 0 ? 5 : -5
      }
      seen.push(magnitude[6 * BEAT_BINS] ?? -1)
      return { beat, downbeat: beat }
    })
    assert.strictEqual(seen.length, 3)
    const { beats } = beatsFrom(logits)
    // A beat every second (50 frames), everywhere but frame 0.
    assert.deepStrictEqual(
      beats,
      Array.from({ length: 79 }, (_, i) => i + 1)
    )
  })
})

/** A decaying 60 Hz thump, a kick drum. */
const kick = (out: Float32Array, at: number) => {
  const start = Math.round(at * STEM_SAMPLE_RATE)
  for (let i = 0; i < 0.15 * STEM_SAMPLE_RATE && start + i < out.length; i++) {
    out[start + i] = (out[start + i] ?? 0) + Math.sin((2 * Math.PI * 60 * i) / STEM_SAMPLE_RATE) * Math.exp(-i / 2000)
  }
}

/** A decaying burst of noise, a snare (seeded, so the test is the same every run). */
const snare = (out: Float32Array, at: number, seed: number) => {
  const start = Math.round(at * STEM_SAMPLE_RATE)
  let state = seed
  for (let i = 0; i < 0.12 * STEM_SAMPLE_RATE && start + i < out.length; i++) {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    out[start + i] = (out[start + i] ?? 0) + 0.5 * (state / 2_147_483_648 - 0.5) * Math.exp(-i / 1500)
  }
}

describe("features", () => {
  const seconds = 8
  const length = seconds * STEM_SAMPLE_RATE
  const drums = new Float32Array(length)
  for (let at = 0.5; at < seconds; at += 1) kick(drums, at)
  for (let at = 1; at < seconds; at += 1) snare(drums, at, Math.round(at * 7))
  // The harmony: an A (440 Hz) all along, and a bass note under it.
  const other = Float32Array.from({ length }, (_, i) => 0.2 * Math.sin((2 * Math.PI * 440 * i) / STEM_SAMPLE_RATE))
  const bass = Float32Array.from({ length }, (_, i) => 0.2 * Math.sin((2 * Math.PI * 110 * i) / STEM_SAMPLE_RATE))
  const vocals = new Float32Array(length)
  const features = showFeatures({ drums, bass, other, vocals })

  it("has an envelope frame every 20 ms and a chroma frame every 100 ms", () => {
    assert.strictEqual(features.duration, seconds)
    assert.strictEqual(features.envelopes.mix.length, seconds * SHOW_RATE)
    assert.strictEqual(features.chroma.length, seconds * CHROMA_RATE * 12)
  })

  it("hears the kicks and the snares where they land", () => {
    const kicks = features.hits.filter((hit) => hit.kind === "Kick").map((hit) => hit.at)
    const snares = features.hits.filter((hit) => hit.kind === "Snare").map((hit) => hit.at)
    assert.strictEqual(kicks.length, seconds)
    kicks.forEach((at, i) => {
      assert.closeTo(at, 0.5 + i, 0.03)
    })
    assert.strictEqual(snares.length, seconds - 1)
    snares.forEach((at, i) => {
      assert.closeTo(at, 1 + i, 0.03)
    })
  })

  it("finds the A in the harmony", () => {
    const frame = 40 * 12
    const row = Array.from(features.chroma.subarray(frame, frame + 12))
    assert.strictEqual(row.indexOf(255), 9)
  })

  it("leaves a silent stem silent", () => {
    assert.strictEqual(Math.max(...features.envelopes.vocals), 0)
  })

  it("gives a song without drums no hits", () => {
    assert.deepStrictEqual(onsetsOf(new Float32Array(100), "Kick", 1), [])
    assert.deepStrictEqual(
      onsetsOf(
        Float32Array.from({ length: 100 }, (_, i) => (i % 10 === 0 ? 1 : 0)),
        "Kick",
        0
      ),
      []
    )
  })

  it("takes quantiles", () => {
    assert.strictEqual(quantile([5, 1, 3], 0.5), 3)
    assert.strictEqual(quantile([], 0.5), 0)
  })
})

/** A made-up song: 2 s bars, a quiet intro, a verse, a loud repeated chorus twice, an outro. */
const song = (withLyrics: boolean): ShapeInput => {
  const duration = 112
  const rate = 10
  const frames = duration * rate
  const level = (t: number) => {
    if (t < 8) return 0.15 // intro
    if (t < 40) return 0.45 // verse 1
    if (t < 56) return 0.9 // chorus 1
    if (t < 80) return 0.45 // verse 2
    if (t < 104) return 0.95 // chorus 2
    return 0.1 // outro
  }
  const envelope = Float32Array.from({ length: frames }, (_, i) => level(i / rate))
  const sung = Float32Array.from({ length: frames }, (_, i) => (i / rate >= 8 && i / rate < 104 ? 0.6 : 0))
  const lines: Array<SungLine> = []
  if (withLyrics) {
    for (let t = 8; t < 40; t += 4) lines.push({ start: t, end: t + 3.5, text: `verse one line ${t}` })
    for (const from of [40, 80]) {
      ;["Hold on", "Never let go", "Hold on!", "Never let go."].forEach((text, i) => {
        lines.push({ start: from + i * 4, end: from + i * 4 + 3.5, text })
      })
    }
    for (let t = 56; t < 80; t += 4) lines.push({ start: t, end: t + 3.5, text: `verse two line ${t}` })
    for (let t = 96; t < 104; t += 4)
      lines.push({ start: t, end: t + 3.5, text: t === 96 ? "Hold on" : "Never let go" })
    lines.sort((a, b) => a.start - b.start)
  }
  return {
    duration,
    beats: Array.from({ length: duration * 2 }, (_, i) => i / 2),
    downbeats: Array.from({ length: duration / 2 }, (_, i) => i * 2),
    envelopes: { rate, mix: envelope, drums: envelope, bass: envelope, vocals: sung },
    lines
  }
}

describe("sections", () => {
  it("lays bars end to end over the whole song", () => {
    const bars = barsOf(10, [], [1, 3, 5, 7])
    assert.strictEqual(bars[0]?.start, 0)
    assert.strictEqual(bars.at(-1)?.end, 10)
    bars.slice(1).forEach((bar, i) => {
      assert.strictEqual(bar.start, bars[i]?.end)
    })
    // No beats at all: two-second bars, the last one short.
    assert.deepStrictEqual(
      barsOf(9, [], []).map((bar) => bar.end),
      [2, 4, 6, 8, 9]
    )
  })

  it("reads the tempo from the beats", () => {
    assert.strictEqual(tempoOf([0, 0.5, 1, 1.5, 2]), 120)
    assert.strictEqual(tempoOf([0, 1]), 0)
  })

  it("calls lines that come back with a neighbour chorus-like", () => {
    const at = (text: string, start: number): SungLine => ({ start, end: start + 1, text })
    assert.deepStrictEqual(
      repeatedLines([
        at("a", 0),
        at("Hold on", 1),
        at("Let go", 2),
        at("b", 3),
        at("hold on!", 4),
        at("let go", 5),
        at("c", 6)
      ]),
      [0, 1, 1, 0, 1, 1, 0]
    )
  })

  it("finds the intro, the verses, the choruses and the outro, with lyrics", () => {
    const shape = shapeOf(song(true))
    assert.strictEqual(shape.tempo, 120)
    const kinds = shape.sections.map((s) => [s.kind, s.start, s.end])
    assert.deepStrictEqual(kinds, [
      ["Intro", 0, 8],
      ["Verse", 8, 40],
      ["Chorus", 40, 56],
      ["Verse", 56, 80],
      ["Chorus", 80, 104],
      ["Outro", 104, 112]
    ])
    const drops = shape.moments.filter((m) => m.kind === "Drop").map((m) => m.at)
    assert.includeMembers(drops, [40, 80])
    assert.deepStrictEqual(
      shape.moments.filter((m) => m.kind === "Finale").map((m) => m.at),
      [80]
    )
  })

  it("finds the choruses by loudness alone without lyrics", () => {
    const shape = shapeOf(song(false))
    const choruses = shape.sections.filter((s) => s.kind === "Chorus").map((s) => [s.start, s.end])
    assert.deepStrictEqual(choruses, [
      [40, 56],
      [80, 104]
    ])
  })

  it("keeps the louder of two repeated blocks as the chorus", () => {
    const input = song(true)
    // The verse is sung twice word for word too, but quieter.
    const lines = input.lines.map((line) =>
      line.text.startsWith("verse")
        ? { ...line, text: `verse line ${((line.start - (line.start >= 56 ? 56 : 8)) / 4) % 6}` }
        : line
    )
    const kinds = shapeOf({ ...input, lines }).sections.map((s) => s.kind)
    assert.deepStrictEqual(kinds, ["Intro", "Verse", "Chorus", "Verse", "Chorus", "Outro"])
  })

  it("takes the repeated lines that sing the title as the chorus, however loud the rest", () => {
    const input = song(true)
    // Repeated verses as loud as the choruses, a breath before each chorus:
    // loudness can't tell them apart, the title can.
    const lines = input.lines
      .filter((line) => line.start !== 36 && line.start !== 76)
      .map((line) =>
        line.text.startsWith("verse")
          ? { ...line, text: `verse line ${(line.start - (line.start >= 56 ? 56 : 8)) / 4}` }
          : line
      )
    const mix = Float32Array.from(input.envelopes.mix, (value) => (value > 0.4 ? 0.9 : value))
    const envelopes = { ...input.envelopes, mix, drums: mix, bass: mix }
    const choruses = shapeOf({ ...input, envelopes, lines, title: "Never Let Go (Official Video)" })
      .sections.filter((s) => s.kind === "Chorus")
      .map((s) => [s.start, s.end])
    assert.deepStrictEqual(choruses, [
      [40, 56],
      [80, 104]
    ])
  })

  it("hears the band stop after playing hard", () => {
    const mix = Float32Array.from({ length: 50 }, (_, i) => (i < 30 ? 0.8 : 0.02))
    assert.deepStrictEqual(
      stopsOf(mix, 10).map((m) => m.at),
      [3]
    )
    assert.deepStrictEqual(stopsOf(new Float32Array(50).fill(0.5), 10), [])
  })
})

describe("show analysis on disk", () => {
  const analysis = {
    duration: 1,
    beats: [0.5],
    downbeats: [0.5],
    frameRate: 50,
    envelopes: {
      mix: "AA==",
      drums: "AA==",
      kick: "AA==",
      snare: "AA==",
      hat: "AA==",
      bass: "AA==",
      other: "AA==",
      vocals: "AA==",
      brightness: "AA=="
    },
    chromaRate: 10,
    chroma: "AA==",
    hits: []
  }

  it("reads back what it wrote, and nothing of another version", () => {
    assert.deepStrictEqual(Option.getOrNull(keptAnalysis(showText(analysis, "cpu", 1))), analysis)
    const old = showText(analysis, "cpu", 1).replace(`"version":${SHOW_VERSION}`, `"version":${SHOW_VERSION - 1}`)
    assert.isTrue(Option.isNone(keptAnalysis(old)))
  })
})

describe("nextJob", () => {
  const state = (overrides: Partial<PrepState>): PrepState => ({
    ...initialState,
    model: { _tag: "Ready", path: "model.onnx" },
    ...overrides
  })

  it("separates every song that can be before any show: a singer waits for one, not the other", () => {
    const s = state({ queue: ["a", "b", "c"], stored: new Set(["a", "b"]), ready: new Set(["a"]) })
    assert.deepStrictEqual(Option.getOrNull(nextJob(s, 0, true)), { _tag: "Separate", videoId: "b" })
    assert.deepStrictEqual(Option.getOrNull(nextJob(s, 0, false)), { _tag: "Separate", videoId: "b" })
    // "c" is still downloading, so it holds nothing up.
    const separated = { ...s, ready: new Set(["a", "b"]) }
    assert.deepStrictEqual(Option.getOrNull(nextJob(separated, 0, true)), { _tag: "Show", videoId: "a" })
    assert.deepStrictEqual(Option.getOrNull(nextJob({ ...separated, shown: new Set(["a"]) }, 0, true)), {
      _tag: "Show",
      videoId: "b"
    })
    assert.isTrue(Option.isNone(nextJob(separated, 0, false)))
  })

  it("waits a while after a show fails, and does nothing while separating", () => {
    const s = state({ queue: ["a"], stored: new Set(["a"]), ready: new Set(["a"]), showFailures: new Map([["a", 0]]) })
    assert.isTrue(Option.isNone(nextJob(s, 1000, true)))
    assert.isTrue(Option.isSome(nextJob(s, 60 * 60 * 1000, true)))
    assert.isTrue(
      Option.isNone(
        nextJob({ ...s, showFailures: new Map(), working: Option.some({ videoId: "b", progress: 0 }) }, 0, true)
      )
    )
  })

  it("hears a made song's letters again when another alignment model heard them, before its show", () => {
    const large = "wav2vec2-large-960h"
    const s = state({
      queue: ["a", "b"],
      stored: new Set(["a", "b"]),
      ready: new Set(["a", "b"]),
      shown: new Set(["a"]),
      heardBy: new Map([
        ["a", large],
        ["b", "wav2vec2-base-960h"]
      ])
    })
    assert.deepStrictEqual(Option.getOrNull(nextJob(s, 0, true, large)), { _tag: "Listen", videoId: "b" })
    // Without the show's models too, and for letters it never had.
    assert.deepStrictEqual(Option.getOrNull(nextJob({ ...s, heardBy: new Map([["a", large]]) }, 0, false, large)), {
      _tag: "Listen",
      videoId: "b"
    })
    // No alignment model now, or the one that heard them: nothing to hear again.
    assert.deepStrictEqual(Option.getOrNull(nextJob(s, 0, true)), { _tag: "Show", videoId: "b" })
    const heard = { ...s, heardBy: new Map([...s.heardBy, ["b", large]]) }
    assert.deepStrictEqual(Option.getOrNull(nextJob(heard, 0, true, large)), { _tag: "Show", videoId: "b" })
    // After the separations.
    const another = { ...s, queue: ["a", "b", "c"], stored: new Set(["a", "b", "c"]) }
    assert.deepStrictEqual(Option.getOrNull(nextJob(another, 0, true, large)), { _tag: "Separate", videoId: "c" })
    // A listen that just failed waits, as a show does.
    const failed = { ...s, listenFailures: new Map([["b", 0]]) }
    assert.deepStrictEqual(Option.getOrNull(nextJob(failed, 1000, true, large)), { _tag: "Show", videoId: "b" })
    assert.deepStrictEqual(Option.getOrNull(nextJob(failed, 60 * 60 * 1000, true, large)), {
      _tag: "Listen",
      videoId: "b"
    })
  })
})

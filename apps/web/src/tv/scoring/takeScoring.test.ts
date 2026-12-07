import { assert, describe, it } from "@effect/vitest"
import type { Chart } from "@karaoke/dsp"
import type { MicId } from "../../audio/MicSettings.ts"
import { formatScore, notesOnPage, PAGE_SECONDS, pageAt } from "./stageCanvas.ts"
import { micDelaySeconds, PitchTrace, SCORER_HEADROOM_SECONDS, TakeScoring } from "./takeScoring.ts"

/** Four notes over two lines, the last one golden. */
const chart: Chart = {
  tuning: 0,
  low: 60,
  high: 65,
  notes: [
    { startSeconds: 1, endSeconds: 2, midi: 60 },
    { startSeconds: 2, endSeconds: 3, midi: 62 },
    { startSeconds: 4, endSeconds: 5, midi: 64 },
    { startSeconds: 5, endSeconds: 6.5, midi: 65 }
  ],
  lines: [
    {
      startSeconds: 1,
      endSeconds: 3,
      words: [
        { startSeconds: 1, endSeconds: 2, text: "Hold" },
        { startSeconds: 2, endSeconds: 3, text: "on" }
      ]
    },
    {
      startSeconds: 4,
      endSeconds: 6.5,
      words: [
        { startSeconds: 4, endSeconds: 5, text: "to" },
        { startSeconds: 5, endSeconds: 6.5, text: "me" }
      ]
    }
  ]
}

/** The note the chart has at `seconds`, or NaN (silence) between notes. */
const melodyAt = (seconds: number) =>
  chart.notes.find((note) => seconds >= note.startSeconds && seconds < note.endSeconds)?.midi ?? Number.NaN

/** Sings `mic` through the song, thirty readings a second, the melody changed by `sing`, plus some room noise. */
const singAlong = (take: TakeScoring, mic: MicId, sing: (midi: number, seconds: number) => number) => {
  for (let reading = 0; reading <= 8 * 30; reading++) {
    const seconds = reading / 30
    const midi = melodyAt(seconds)
    take.hear(mic, seconds, Number.isNaN(midi) ? Number.NaN : sing(midi, seconds))
  }
}

const scoreOf = (take: TakeScoring, mic: MicId) => take.part(mic)?.scorer.score() ?? 0

describe("TakeScoring", () => {
  it("scores singing on pitch high, in any octave, and off pitch low", () => {
    const take = new TakeScoring("e1/1", chart, ["mic1", "mic2"])
    // A little wobble and a little late: still on pitch.
    singAlong(take, "mic1", (midi, seconds) => midi + 0.3 * Math.sin(seconds * 20))
    singAlong(take, "mic2", (midi) => midi + 12)
    assert.isAbove(scoreOf(take, "mic1"), 9_000)
    assert.isAbove(scoreOf(take, "mic2"), 9_000)

    const sour = new TakeScoring("e1/2", chart, ["mic1"])
    singAlong(sour, "mic1", (midi) => midi + 3)
    assert.isBelow(scoreOf(sour, "mic1"), 1_000)
    assert.deepStrictEqual(
      sour.summary().map((part) => [part.mic, part.score < 1_000]),
      [[1, true]]
    )
  })

  it("sums up each mic that sang, and leaves out one that only heard the room", () => {
    const take = new TakeScoring("e1/1", chart, ["mic1", "mic2"])
    singAlong(take, "mic1", (midi) => midi)
    // Mic 2 picks up a few pitched sounds now and then.
    singAlong(take, "mic2", (midi, seconds) => (Math.round(seconds * 30) % 10 === 0 ? midi : Number.NaN))
    const summary = take.summary()
    assert.deepStrictEqual(
      summary.map((part) => part.mic),
      [1]
    )
    const [part] = summary
    assert.isDefined(part)
    assert.strictEqual(part.lines, 2)
    assert.strictEqual(part.perfectLines, 2)
    assert.isAbove(part.score, 9_000)
    // Each note is shown hit by whichever mic hit it most.
    assert.strictEqual(take.noteHit(0), 1)
  })

  it("fits the lag the singing came in at, within its headroom", () => {
    const take = new TakeScoring("e1/1", chart, ["mic1"])
    singAlong(take, "mic1", (midi) => midi)
    const part = take.part("mic1")
    assert.isDefined(part)
    assert.closeTo(part.scorer.lagSeconds, SCORER_HEADROOM_SECONDS, 0.041)
    assert.closeTo(take.placedAt(part, 2), 2, 0.041)
  })

  it("starts scoring a mic plugged in mid-take, in mic order", () => {
    const take = new TakeScoring("e1/1", chart, ["mic2"])
    take.listenTo(["mic1", "mic2"])
    assert.deepStrictEqual(
      take.parts.map((part) => part.mic),
      ["mic1", "mic2"]
    )
  })

  it("ignores readings for a mic it isn't scoring, or at no time at all", () => {
    const take = new TakeScoring("e1/1", chart, ["mic1"])
    take.hear("mic2", 1.5, 60)
    take.hear("mic1", Number.NaN, 60)
    assert.strictEqual(take.part("mic1")?.trace.length, 0)
  })
})

describe("PitchTrace", () => {
  it("keeps the latest readings, oldest first", () => {
    const trace = new PitchTrace()
    for (let i = 0; i < 700; i++) trace.add(i, 60 + (i % 3))
    assert.strictEqual(trace.length, 640)
    assert.strictEqual(trace.secondsAt(0), 60)
    assert.strictEqual(trace.secondsAt(639), 699)
    assert.strictEqual(trace.midiAt(639), 60 + (699 % 3))
  })
})

describe("micDelaySeconds", () => {
  it("takes the measured round trip when the latency test was run", () => {
    assert.strictEqual(
      micDelaySeconds({ measuredRoundTripMs: 42, outputLatency: 0.02, baseLatency: 0.01, avOffsetMs: 80 }),
      0.042
    )
  })

  it("otherwise adds up the reported output latency and the A/V offset", () => {
    assert.closeTo(
      micDelaySeconds({ measuredRoundTripMs: null, outputLatency: 0.02, baseLatency: 0.005, avOffsetMs: 80 }),
      0.105,
      1e-9
    )
    // An offset that has the sound early, or a browser that reports nothing, adds nothing.
    assert.strictEqual(
      micDelaySeconds({ measuredRoundTripMs: null, outputLatency: Number.NaN, baseLatency: 0, avOffsetMs: -40 }),
      0
    )
  })
})

describe("the stage's page", () => {
  it("shows the line being sung, then the next, with a little either side", () => {
    assert.deepStrictEqual(pageAt(chart, 0), { from: 0.6, to: 3.6 })
    assert.deepStrictEqual(pageAt(chart, 2.5), { from: 0.6, to: 3.6 })
    assert.deepStrictEqual(pageAt(chart, 3.5), { from: 3.6, to: 7.1 })
    assert.strictEqual(pageAt(chart, 7.5), undefined)
    const first = pageAt(chart, 1)
    assert.isDefined(first)
    assert.deepStrictEqual(notesOnPage(chart, first), [0, 1])
  })

  it("goes by in pages of notes when the song has no lyrics", () => {
    const noLyrics: Chart = { ...chart, lines: [] }
    assert.deepStrictEqual(pageAt(noLyrics, 3), { from: 0, to: PAGE_SECONDS })
    assert.deepStrictEqual(pageAt(noLyrics, PAGE_SECONDS + 1), { from: PAGE_SECONDS, to: 2 * PAGE_SECONDS })
    assert.strictEqual(pageAt({ ...noLyrics, notes: [] }, 3), undefined)
  })

  it("writes scores with thousands separators", () => {
    assert.strictEqual(formatScore(8450.4), "8,450")
    assert.strictEqual(formatScore(0), "0")
  })
})

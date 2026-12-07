import { assert, describe, it } from "@effect/vitest"
import type { Chart } from "@karaoke/dsp"
import {
  AHEAD_SECONDS,
  approach,
  COMBO_HIT,
  Combo,
  fitCamera,
  GRAVITY,
  HIGHWAY_SPEED,
  JUDGE_AFTER_SECONDS,
  MAX_SPARKS,
  noteBar,
  noteHeightFor,
  octaveLanes,
  onScreen,
  PAST_SECONDS,
  PITCH_BOTTOM,
  PITCH_TOP,
  SING_AT,
  Sparks3D,
  voiceDepth,
  xAt,
  yOfPlace
} from "./highwayGeometry.ts"

/** A random source that walks through the same values every run. */
const steady = () => {
  let i = 0
  return () => [0.1, 0.5, 0.9, 0.3, 0.7][i++ % 5] ?? 0.5
}

const chart: Chart = {
  tuning: 0,
  low: 60,
  high: 64,
  notes: [
    { startSeconds: 1, endSeconds: 2, midi: 60 },
    { startSeconds: 2, endSeconds: 3, midi: 62 },
    { startSeconds: 3, endSeconds: 4, midi: 64 },
    { startSeconds: 5, endSeconds: 6, midi: 62 }
  ],
  lines: []
}

describe("the highway", () => {
  it("puts the moment being sung on the sing line, what's coming to the right, and what's gone to the left", () => {
    assert.strictEqual(xAt(10, 10), 0)
    assert.strictEqual(xAt(10, 12), 2 * HIGHWAY_SPEED)
    assert.strictEqual(xAt(10, 9), -HIGHWAY_SPEED)
  })

  it("stacks the lanes from the top lane down to the bottom one", () => {
    assert.strictEqual(yOfPlace(0), PITCH_TOP)
    assert.strictEqual(yOfPlace(1), PITCH_BOTTOM)
    assert.closeTo(yOfPlace(0.5), (PITCH_TOP + PITCH_BOTTOM) / 2, 1e-9)
  })

  it("makes a note a little thinner than its lane, within reason", () => {
    const lane = (PITCH_TOP - PITCH_BOTTOM) / 19
    assert.closeTo(noteHeightFor(20), lane * 0.9, 1e-9)
    assert.strictEqual(noteHeightFor(3), 0.26)
    assert.strictEqual(noteHeightFor(200), 0.1)
  })
})

describe("a note's bar", () => {
  it("is all to come before it is sung", () => {
    assert.deepStrictEqual(noteBar(0, 1, 2), { sung: null, coming: { from: HIGHWAY_SPEED, to: 2 * HIGHWAY_SPEED } })
  })

  it("is split at the sing line while it is sung: what's sung to the left, the rest still coming", () => {
    const bar = noteBar(1.25, 1, 2)
    assert.closeTo(bar.sung?.from ?? 0, -0.25 * HIGHWAY_SPEED, 1e-9)
    assert.strictEqual(bar.sung?.to, 0)
    assert.strictEqual(bar.coming?.from, 0)
    assert.closeTo(bar.coming?.to ?? 0, 0.75 * HIGHWAY_SPEED, 1e-9)
  })

  it("is cut to what's drawn at either end, and is gone once it's past", () => {
    assert.strictEqual(noteBar(0, 1, 100).coming?.to, AHEAD_SECONDS * HIGHWAY_SPEED)
    assert.strictEqual(noteBar(50, 1, 49).sung?.from, -PAST_SECONDS * HIGHWAY_SPEED)
    assert.deepStrictEqual(noteBar(10, 1, 2), { sung: null, coming: null })
  })
})

describe("the camera", () => {
  const view = { width: 1920, height: 1080 }
  const aim = { left: 56, top: 300, right: 1864, bottom: 740 }
  const fit = fitCamera(view, aim)
  const at = (x: number, y: number, z = 0) => onScreen(view, fit, { x, y, z })

  it("fills the aim with the lanes on the sing line, the sing line part way across it", () => {
    const singX = aim.left + (aim.right - aim.left) * SING_AT
    assert.closeTo(at(0, PITCH_TOP).y, aim.top, 1e-6)
    assert.closeTo(at(0, PITCH_BOTTOM).y, aim.bottom, 1e-6)
    assert.closeTo(at(0, PITCH_TOP).x, singX, 1e-6)
    assert.closeTo(at(0, PITCH_BOTTOM).x, singX, 1e-6)
  })

  it("stands the sing line upright, and runs the song's future off into the distance on the right", () => {
    // Upright: the top and bottom of the lanes are one above the other anywhere along the highway.
    const later = xAt(0, 3)
    assert.closeTo(at(later, PITCH_TOP).x, at(later, PITCH_BOTTOM).x, 1e-6)
    // Further off, the lanes are narrower; the past, nearer, is taller.
    const height = (x: number) => at(x, PITCH_BOTTOM).y - at(x, PITCH_TOP).y
    assert.isBelow(height(later), height(0))
    assert.isAbove(height(xAt(0, -1)), height(0))
    // A second ahead is to the right, but less far than a second behind is to the left.
    const right = at(xAt(0, 1), PITCH_TOP).x - at(0, PITCH_TOP).x
    const left = at(0, PITCH_TOP).x - at(xAt(0, -1), PITCH_TOP).x
    assert.isAbove(right, 0)
    assert.isBelow(right, left)
  })

  it("shows the song a few seconds ahead before the edge of the screen", () => {
    assert.isBelow(at(xAt(0, 3.5), PITCH_TOP).x, view.width)
  })
})

describe("the voices", () => {
  it("sit in the lanes' plane for one mic, and either side of it for two", () => {
    assert.strictEqual(voiceDepth(0, 1), 0)
    assert.isBelow(voiceDepth(0, 2), 0)
    assert.isAbove(voiceDepth(1, 2), 0)
  })
})

describe("a combo", () => {
  it("judges each note once it's over: hit well enough grows the run, less breaks it", () => {
    const hits = [0.9, COMBO_HIT, 0.2, 1]
    const combo = new Combo()
    const hitOf = (index: number) => hits[index] ?? 0
    // The first note isn't judged until its last readings are in.
    assert.deepStrictEqual(combo.judge(chart, 2 + JUDGE_AFTER_SECONDS / 2, hitOf), [])
    assert.deepStrictEqual(combo.judge(chart, 3 + JUDGE_AFTER_SECONDS, hitOf), [
      { index: 0, judgement: "Hit" },
      { index: 1, judgement: "Hit" }
    ])
    assert.strictEqual(combo.current, 2)
    assert.deepStrictEqual(combo.judge(chart, 10, hitOf), [
      { index: 2, judgement: "Missed" },
      { index: 3, judgement: "Hit" }
    ])
    assert.strictEqual(combo.current, 1)
    assert.strictEqual(combo.best, 2)
    // Judged notes stay judged.
    assert.deepStrictEqual(combo.judge(chart, 20, hitOf), [])
  })

  it("doesn't count notes it joined too late for as missed", () => {
    const combo = new Combo()
    combo.skipTo(chart, 3.5)
    assert.deepStrictEqual(
      combo.judge(chart, 10, () => 1).map((judged) => judged.index),
      [2, 3]
    )
    assert.strictEqual(combo.current, 2)
  })
})

describe("sparks", () => {
  it("fly up off the sing line, carried left with the song, then fall and go out", () => {
    const sparks = new Sparks3D(steady())
    sparks.burst(0, 1, 0, 5, 200)
    assert.strictEqual(sparks.all.length, 5)
    for (const spark of sparks.all) assert.isAbove(spark.vy, 0)
    const drift = sparks.all.reduce((sum, spark) => sum + spark.vx, 0) / sparks.all.length
    assert.isBelow(drift, 0)
    const first = sparks.all[0]
    const vy = first?.vy ?? 0
    sparks.step(0.1)
    assert.closeTo(first?.vy ?? 0, vy - GRAVITY * 0.1, 1e-9)
    sparks.step(2)
    assert.strictEqual(sparks.all.length, 0)
  })

  it("keeps only the newest when there are too many", () => {
    const sparks = new Sparks3D(steady())
    sparks.burst(0, 0, 0, MAX_SPARKS + 50, 200)
    assert.strictEqual(sparks.all.length, MAX_SPARKS)
  })
})

describe("the octave lines", () => {
  it("are at every C between the bottom lane and the top one", () => {
    assert.deepStrictEqual(octaveLanes(50, 75), [60, 72])
    assert.deepStrictEqual(octaveLanes(-5, 13), [0, 12])
    assert.deepStrictEqual(octaveLanes(61, 71), [])
  })
})

describe("easing", () => {
  it("closes on its target smoothly, the same whatever the frame rate", () => {
    const once = approach(0, 1, 0.2, 10)
    const twice = approach(approach(0, 1, 0.1, 10), 1, 0.1, 10)
    assert.closeTo(once, twice, 1e-9)
    assert.isAbove(once, 0.8)
    assert.isBelow(once, 1)
    assert.strictEqual(approach(Number.NaN, 3, 0.1, 10), 3)
  })
})

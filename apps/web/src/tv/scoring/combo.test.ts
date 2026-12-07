import { assert, describe, it } from "@effect/vitest"
import type { Chart } from "@karaoke/dsp"
import { COMBO_HIT, Combo, JUDGE_AFTER_SECONDS } from "./combo.ts"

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

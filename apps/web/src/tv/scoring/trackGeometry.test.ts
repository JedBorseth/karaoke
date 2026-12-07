import { assert, describe, it } from "@effect/vitest"
import type { Chart } from "@karaoke/dsp"
import {
  approach,
  CAMERA_DISTANCE,
  COMBO_HIT,
  Combo,
  fitCamera,
  GRAVITY,
  JUDGE_AFTER_SECONDS,
  MAX_SHARDS,
  MAX_SPARKS,
  NOTE_HALF_WIDTH,
  noteHeightFor,
  noteSpan,
  octaveLanes,
  PITCH_BOTTOM,
  PITCH_TOP,
  SHARD_SECONDS,
  Shards,
  Sparks3D,
  saberSpan,
  spacedWords,
  TRACK_PAST_SECONDS,
  TRACK_SPEED,
  WORD_GAP_SECONDS,
  yOfPlace,
  zAt
} from "./trackGeometry.ts"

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

describe("the track", () => {
  it("puts the moment being sung at the gate, what's coming far off down -z, and what's gone behind it", () => {
    assert.strictEqual(zAt(10, 10), -0)
    assert.strictEqual(zAt(10, 12), -2 * TRACK_SPEED)
    assert.strictEqual(zAt(10, 9), TRACK_SPEED)
  })

  it("stacks the lanes from the top lane down to the bottom one", () => {
    assert.strictEqual(yOfPlace(0), PITCH_TOP)
    assert.strictEqual(yOfPlace(1), PITCH_BOTTOM)
    assert.closeTo(yOfPlace(0.5), (PITCH_TOP + PITCH_BOTTOM) / 2, 1e-9)
  })

  it("makes a note a little taller than its lane, within reason", () => {
    const lane = (PITCH_TOP - PITCH_BOTTOM) / 19
    assert.closeTo(noteHeightFor(20), lane * 1.45, 1e-9)
    assert.strictEqual(noteHeightFor(3), 0.32)
    assert.strictEqual(noteHeightFor(200), 0.12)
  })
})

describe("a note's block", () => {
  it("is all ahead of the gate before it is sung", () => {
    const span = noteSpan(0, 1, 2)
    assert.deepStrictEqual(span.ahead, { near: -TRACK_SPEED, far: -2 * TRACK_SPEED })
    assert.isNull(span.past)
  })

  it("is split at the gate while it is sung: the rest still coming, the sung part running on behind", () => {
    const span = noteSpan(1.2, 1, 2)
    assert.strictEqual(span.ahead?.near, 0)
    assert.closeTo(span.ahead?.far ?? 0, -0.8 * TRACK_SPEED, 1e-9)
    assert.closeTo(span.past?.near ?? 0, 0.2 * TRACK_SPEED, 1e-9)
    assert.strictEqual(span.past?.far, 0)
  })

  it("keeps only a short stretch of what was sung behind the gate, then nothing", () => {
    const longGone = noteSpan(5, 1, 4.9)
    assert.isNull(longGone.ahead)
    assert.isNotNull(longGone.past)
    assert.strictEqual(longGone.past?.near, TRACK_PAST_SECONDS * TRACK_SPEED)
    assert.deepStrictEqual(noteSpan(10, 1, 2), { ahead: null, past: null })
  })
})

describe("the camera", () => {
  const view = { width: 1920, height: 1080 }
  const aim = { left: 56, top: 300, right: 1864, bottom: 740 }

  /** Where the camera fitted to `aim` shows the point (x, y, z), in screen pixels. */
  const project = (x: number, y: number, z: number) => {
    const fit = fitCamera(view, aim)
    const focal = view.height / (fit.frustum.top - fit.frustum.bottom)
    const depth = CAMERA_DISTANCE - z
    return {
      x: -fit.frustum.left * focal + (focal * (x - fit.x)) / depth,
      y: fit.frustum.top * focal + (focal * (fit.y - y)) / depth
    }
  }

  it("fills the aim with the lanes at the gate, centred across it", () => {
    assert.closeTo(project(0, PITCH_TOP, 0).y, aim.top, 1e-6)
    assert.closeTo(project(0, PITCH_BOTTOM, 0).y, aim.bottom, 1e-6)
    assert.closeTo(project(0, PITCH_TOP, 0).x, (aim.left + aim.right) / 2, 1e-6)
  })

  it("runs the track off to a horizon inside the lanes, so the notes come straight at the audience", () => {
    const far = project(0, PITCH_BOTTOM, -1e6).y
    assert.isAbove(far, aim.top)
    assert.isBelow(far, (aim.top + aim.bottom) / 2)
    // A note a second ahead is smaller, nearer the horizon, than one at the gate.
    const gate = project(NOTE_HALF_WIDTH, PITCH_BOTTOM, 0)
    const ahead = project(NOTE_HALF_WIDTH, PITCH_BOTTOM, zAt(0, 1))
    assert.isBelow(ahead.y, gate.y)
    assert.isBelow(ahead.x, gate.x)
  })
})

describe("the sabers", () => {
  it("span the gate for one mic, and split it left and right for two", () => {
    assert.deepStrictEqual(saberSpan(0, 1), { left: -NOTE_HALF_WIDTH, right: NOTE_HALF_WIDTH })
    assert.deepStrictEqual(saberSpan(0, 2), { left: -NOTE_HALF_WIDTH, right: 0 })
    assert.deepStrictEqual(saberSpan(1, 2), { left: 0, right: NOTE_HALF_WIDTH })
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
      { index: 0, judgement: "Sliced" },
      { index: 1, judgement: "Sliced" }
    ])
    assert.strictEqual(combo.current, 2)
    assert.deepStrictEqual(combo.judge(chart, 10, hitOf), [
      { index: 2, judgement: "Missed" },
      { index: 3, judgement: "Sliced" }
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
  it("fly up and out off the gate, towards the camera, then fall and go out", () => {
    const sparks = new Sparks3D(steady())
    sparks.burst(0, 1, 0, 5, 200)
    assert.strictEqual(sparks.all.length, 5)
    for (const spark of sparks.all) {
      assert.isAbove(spark.vy, 0)
      assert.isAbove(spark.vz, 0)
    }
    const first = sparks.all[0]
    const vy = first?.vy ?? 0
    sparks.step(0.1)
    assert.closeTo(first?.vy ?? 0, vy - GRAVITY * 0.1, 1e-9)
    assert.isAbove(first?.z ?? 0, 0)
    sparks.step(2)
    assert.strictEqual(sparks.all.length, 0)
  })

  it("keeps only the newest when there are too many", () => {
    const sparks = new Sparks3D(steady())
    sparks.burst(0, 0, 0, MAX_SPARKS + 50, 200)
    assert.strictEqual(sparks.all.length, MAX_SPARKS)
  })
})

describe("a sliced note", () => {
  it("falls apart in two halves, flying and spinning away from the cut, gone once they've tumbled", () => {
    const shards = new Shards(steady())
    shards.slice(0, 2, 0, { width: 1.4, height: 0.2, depth: 0.3 }, 200, false)
    const [left, right] = shards.all
    assert.strictEqual(shards.all.length, 2)
    assert.isBelow(left?.x ?? 0, 0)
    assert.isAbove(right?.x ?? 0, 0)
    assert.isBelow(left?.vx ?? 0, 0)
    assert.isAbove(right?.vx ?? 0, 0)
    assert.strictEqual(left?.width, 0.7)
    assert.notStrictEqual(Math.sign(left?.spin ?? 0), Math.sign(right?.spin ?? 0))
    shards.step(SHARD_SECONDS / 2)
    assert.isBelow(left?.x ?? 0, -0.35)
    shards.step(SHARD_SECONDS)
    assert.strictEqual(shards.all.length, 0)
  })

  it("keeps only the newest halves when there are too many", () => {
    const shards = new Shards(steady())
    for (let i = 0; i < MAX_SHARDS; i++) shards.slice(0, 0, 0, { width: 1, height: 0.2, depth: 0.3 }, 200, false)
    assert.strictEqual(shards.all.length, MAX_SHARDS)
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

describe("the words on the track", () => {
  it("always writes the word being sung, and leaves out any too close to the ones written either side of it", () => {
    const starts = [0, 0.2, 1, 1.1, 1.3, 2, 2.1]
    assert.deepStrictEqual(spacedWords(starts, 1.05), [1, 2, 5])
    assert.deepStrictEqual(spacedWords(starts, 1.15), [1, 3, 5])
    // Before the first word, the first is the one to come.
    assert.deepStrictEqual(spacedWords([3, 3 + WORD_GAP_SECONDS, 3.5], 0), [0, 1])
    assert.deepStrictEqual(spacedWords([], 0), [])
  })
})

import { assert, describe, it } from "@effect/vitest"
import { prepLabel } from "./Prep.ts"

describe("prepLabel", () => {
  it("shows how far the backing track is", () => {
    assert.isUndefined(prepLabel(undefined))
    assert.deepStrictEqual(prepLabel({ _tag: "Downloading" }), { text: "Downloading…", tone: "working" })
    assert.deepStrictEqual(prepLabel({ _tag: "Queued" }), { text: "Preparing…", tone: "working" })
    assert.deepStrictEqual(prepLabel({ _tag: "Separating", progress: 0.4 }), {
      text: "Preparing… 40%",
      tone: "working"
    })
    // Never 100% until it is actually ready.
    assert.strictEqual(prepLabel({ _tag: "Separating", progress: 0.999 })?.text, "Preparing… 99%")
    assert.deepStrictEqual(prepLabel({ _tag: "Ready" }), { text: "Ready", tone: "ready" })
  })

  it("says the song keeps its vocals when separation can't happen", () => {
    assert.deepStrictEqual(prepLabel({ _tag: "Failed", message: "out of memory" }), {
      text: "Original vocals",
      tone: "off"
    })
    assert.deepStrictEqual(prepLabel({ _tag: "Unavailable", message: "No model" }), {
      text: "Original vocals",
      tone: "off"
    })
  })

  it("shows the key change, and says when the song stays in its own key", () => {
    assert.deepStrictEqual(prepLabel({ _tag: "ChangingKey", progress: 0.25 }), {
      text: "Changing key… 25%",
      tone: "working"
    })
    assert.deepStrictEqual(prepLabel({ _tag: "KeyFailed", message: "no rubberband" }), {
      text: "Original key",
      tone: "off"
    })
  })
})

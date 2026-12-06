import { assert, describe, it } from "@effect/vitest"
import { canStepKey, keyLabel, stepKey } from "./Key.ts"

describe("keyLabel", () => {
  it("names the key in semitones from the song's own", () => {
    assert.strictEqual(keyLabel(0), "Original key")
    assert.strictEqual(keyLabel(2), "Key +2")
    assert.strictEqual(keyLabel(-3), "Key −3")
  })
})

describe("stepKey", () => {
  it("moves a semitone at a time, from -6 to +6", () => {
    assert.strictEqual(stepKey(0, 1), 1)
    assert.strictEqual(stepKey(0, -1), -1)
    assert.strictEqual(stepKey(6, 1), 6)
    assert.strictEqual(stepKey(-6, -1), -6)
    assert.isFalse(canStepKey(6, 1))
    assert.isTrue(canStepKey(6, -1))
    assert.isFalse(canStepKey(-6, -1))
  })
})

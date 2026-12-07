import { assert, describe, it } from "@effect/vitest"
import { comboText, HOT_COMBO } from "./drawStage.ts"

describe("the combo on the HUD", () => {
  it("reads nothing until two notes in a row are hit, then counts the run", () => {
    assert.strictEqual(comboText(0), "")
    assert.strictEqual(comboText(1), "")
    assert.strictEqual(comboText(2), "2 combo")
    assert.strictEqual(comboText(HOT_COMBO), `${HOT_COMBO} combo`)
  })
})

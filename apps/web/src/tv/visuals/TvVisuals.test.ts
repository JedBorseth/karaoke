import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { KeyValueStore } from "effect/persistence"
import { PaintVisuals } from "./PaintVisuals.ts"
import { LoadVisualsSetting, SaveVisualsSetting, TvVisualsMessage, TvVisualsNoDeps, visualsKey } from "./TvVisuals.ts"

const cover = "https://lh3.googleusercontent.com/cover=w544-h544"
const props = { cover, seed: "e1" }
const visuals = Locator.attr("data-visuals")
const toggle = HtmlLocator.role("button", { name: "Visuals (V)" })

describe("TvVisuals", () => {
  it.effect("paints the song's cover once it knows the host left the visuals on", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvVisualsNoDeps, props)
      s.expectExact(LoadVisualsSetting)
        .expect(visuals)
        .toBeAbsent()
        .resolve(LoadVisualsSetting, TvVisualsMessage.CompletedLoadVisualsSetting({ enabled: true }))
        .expectMount(PaintVisuals({ cover, seed: "e1" }))
        .expect(toggle)
        .toHaveAttributes({ "aria-pressed": "true" })
    })
  )

  it.effect("turns off with the V key and remembers it", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvVisualsNoDeps, props)
      s.resolve(LoadVisualsSetting, TvVisualsMessage.CompletedLoadVisualsSetting({ enabled: true }))
        .expectMount(PaintVisuals({ cover, seed: "e1" }))
        .fireDocument("keydown", { key: "v" })
        .expectExact(SaveVisualsSetting)
      assert.deepStrictEqual(s.pending[0]?.command.args, { enabled: false })
      s.resolve(SaveVisualsSetting, Component.noop)
        .expect(visuals)
        .toBeAbsent()
        .expect(toggle)
        .toHaveAttributes({ "aria-pressed": "false" })
    })
  )

  it.effect("stays off on a TV that turned them off, until the button turns them on", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvVisualsNoDeps, { cover: null, seed: "stage" })
      s.resolve(LoadVisualsSetting, TvVisualsMessage.CompletedLoadVisualsSetting({ enabled: false }))
        .expect(visuals)
        .toBeAbsent()
        .click(toggle)
        .expectExact(SaveVisualsSetting)
        .resolve(SaveVisualsSetting, Component.noop)
        .expectMount(PaintVisuals({ cover: null, seed: "stage" }))
    })
  )
})

it.layer(
  Layer.mergeAll(LoadVisualsSetting.layer, SaveVisualsSetting.layer).pipe(
    Layer.provideMerge(KeyValueStore.layerMemory)
  ),
  {
    buildPerTest: true
  }
)("the visuals setting", (it) => {
  it.effect("is on until the host turns it off, and is kept in storage", () =>
    Effect.gen(function* () {
      const load = LoadVisualsSetting.make().effect
      assert.deepStrictEqual(yield* load, TvVisualsMessage.CompletedLoadVisualsSetting({ enabled: true }))
      yield* SaveVisualsSetting.make({ enabled: false }).effect
      assert.strictEqual(yield* (yield* KeyValueStore.KeyValueStore).get(visualsKey), "off")
      assert.deepStrictEqual(yield* load, TvVisualsMessage.CompletedLoadVisualsSetting({ enabled: false }))
      yield* SaveVisualsSetting.make({ enabled: true }).effect
      assert.deepStrictEqual(yield* load, TvVisualsMessage.CompletedLoadVisualsSetting({ enabled: true }))
    })
  )
})

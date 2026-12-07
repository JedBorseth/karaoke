import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { assert, describe, it } from "@effect/vitest"
import { SongId } from "@karaoke/api"
import { Effect, Layer } from "effect"
import { KeyValueStore } from "effect/persistence"
import { PaintVisuals } from "./PaintVisuals.ts"
import {
  LoadVisualsSetting,
  modeOf,
  SaveVisualsSetting,
  TvVisualsMessage,
  TvVisualsNoDeps,
  visualsKey
} from "./TvVisuals.ts"

const cover = "https://lh3.googleusercontent.com/cover=w544-h544"
const videoId = SongId.make("dQw4w9WgXcQ")
const props = { cover, seed: "e1", videoId }
const visuals = Locator.attr("data-visuals")
const toggle = (mode: string) => HtmlLocator.role("button", { name: `Visuals: ${mode} (V)` })

describe("TvVisuals", () => {
  it.effect("plays the song's music video over its cover once it knows how the host left the visuals", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvVisualsNoDeps, props)
      s.expectExact(LoadVisualsSetting)
        .expect(visuals)
        .toBeAbsent()
        .resolve(LoadVisualsSetting, TvVisualsMessage.CompletedLoadVisualsSetting({ mode: "Video" }))
        .expectMount(PaintVisuals({ ...props, musicVideo: true }))
        .expect(toggle("Music video"))
        .toHaveAttributes({ "aria-pressed": "true" })
    })
  )

  it.effect("steps to the visuals alone, then off, with the V key, and remembers each", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvVisualsNoDeps, props)
      s.resolve(LoadVisualsSetting, TvVisualsMessage.CompletedLoadVisualsSetting({ mode: "Video" }))
        .expectMount(PaintVisuals({ ...props, musicVideo: true }))
        .fireDocument("keydown", { key: "v" })
        .expectExact(SaveVisualsSetting)
      assert.deepStrictEqual(s.pending[0]?.command.args, { mode: "Visuals" })
      s.resolve(SaveVisualsSetting, Component.noop)
        .expectMount(PaintVisuals({ ...props, musicVideo: false }))
        .expect(toggle("Visuals"))
        .toHaveAttributes({ "aria-pressed": "true" })
        .fireDocument("keydown", { key: "v" })
        .expectExact(SaveVisualsSetting)
      assert.deepStrictEqual(s.pending[0]?.command.args, { mode: "Off" })
      s.resolve(SaveVisualsSetting, Component.noop)
        .expect(visuals)
        .toBeAbsent()
        .expect(toggle("Off"))
        .toHaveAttributes({ "aria-pressed": "false" })
    })
  )

  it.effect("stays off on a TV that turned them off, until the button turns them back on", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvVisualsNoDeps, { cover: null, seed: "stage", videoId: null })
      s.resolve(LoadVisualsSetting, TvVisualsMessage.CompletedLoadVisualsSetting({ mode: "Off" }))
        .expect(visuals)
        .toBeAbsent()
        .click(toggle("Off"))
        .expectExact(SaveVisualsSetting)
        .resolve(SaveVisualsSetting, Component.noop)
        .expectMount(PaintVisuals({ cover: null, seed: "stage", videoId: null, musicVideo: true }))
    })
  )
})

describe("modeOf", () => {
  it("reads the stored setting, keeping a TV from before the music video on the visuals alone", () => {
    assert.strictEqual(modeOf(undefined), "Video")
    assert.strictEqual(modeOf("video"), "Video")
    assert.strictEqual(modeOf("on"), "Visuals")
    assert.strictEqual(modeOf("off"), "Off")
  })
})

it.layer(
  Layer.mergeAll(LoadVisualsSetting.layer, SaveVisualsSetting.layer).pipe(
    Layer.provideMerge(KeyValueStore.layerMemory)
  ),
  {
    buildPerTest: true
  }
)("the visuals setting", (it) => {
  it.effect("is the music video until the host chooses otherwise, and is kept in storage", () =>
    Effect.gen(function* () {
      const load = LoadVisualsSetting.make().effect
      assert.deepStrictEqual(yield* load, TvVisualsMessage.CompletedLoadVisualsSetting({ mode: "Video" }))
      yield* SaveVisualsSetting.make({ mode: "Off" }).effect
      assert.strictEqual(yield* (yield* KeyValueStore.KeyValueStore).get(visualsKey), "off")
      assert.deepStrictEqual(yield* load, TvVisualsMessage.CompletedLoadVisualsSetting({ mode: "Off" }))
      yield* SaveVisualsSetting.make({ mode: "Visuals" }).effect
      assert.deepStrictEqual(yield* load, TvVisualsMessage.CompletedLoadVisualsSetting({ mode: "Visuals" }))
    })
  )
})

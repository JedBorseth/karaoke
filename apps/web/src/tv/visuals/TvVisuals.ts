import { Command, Component, UiSchema } from "@effect/ui"
import { Html, HtmlSubscription } from "@effect/ui/html"
import { SongId } from "@karaoke/api"
import { Effect, Schema } from "effect"
import { KeyValueStore } from "effect/persistence"
import { PaintVisuals } from "./PaintVisuals.ts"

/*
 * The visuals behind the TV's stage, cued by the song's show
 * (`PaintVisuals`), and the host's switch for them: the "V" key, or the
 * button in the corner. The TV remembers the choice in localStorage (the
 * entry module provides `KeyValueStore`).
 */

export const visualsKey = "karaoke.tv.visuals"

export const TvVisualsMessage = UiSchema.TaggedEnum({
  CompletedLoadVisualsSetting: { enabled: Schema.Boolean },
  RequestedToggle: {}
})
export type TvVisualsMessage = typeof TvVisualsMessage.Type

/** Reads whether the host left the visuals on. On unless turned off; on when storage is unavailable. */
export class LoadVisualsSetting extends Command.Service<LoadVisualsSetting>()("tv/LoadVisualsSetting", {
  success: TvVisualsMessage
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* KeyValueStore.KeyValueStore
      return () =>
        store.get(visualsKey).pipe(
          Effect.map((stored) => stored !== "off"),
          Effect.orElseSucceed(() => true),
          Effect.map((enabled) => TvVisualsMessage.CompletedLoadVisualsSetting({ enabled }))
        )
    })
  )
}

/** Remembers the host's choice on this TV. Best effort: storage may be off. */
export class SaveVisualsSetting extends Command.Service<SaveVisualsSetting>()("tv/SaveVisualsSetting", {
  args: { enabled: Schema.Boolean }
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* KeyValueStore.KeyValueStore
      return ({ enabled }) => store.set(visualsKey, enabled ? "on" : "off").pipe(Effect.ignore)
    })
  )
}

export const TvVisualsNoDeps = Html.component({
  name: "TvVisuals",
  props: Schema.Struct({
    /** The current song's artwork URL; null for the stage's own colors. */
    cover: Schema.NullOr(Schema.String),
    /** Names the current performance, so each gets its own scenes. */
    seed: Schema.String,
    /** The song on stage, whose show cues the visuals; null for none. */
    videoId: Schema.NullOr(SongId)
  }),
  // `enabled` is null until the stored setting is read, so a TV that turned
  // them off never flashes them on.
  model: Schema.Struct({ enabled: Schema.NullOr(Schema.Boolean) }),
  message: TvVisualsMessage,
  // The stored setting is the truth; nothing to restore from history.
  restore: false
}).make({
  init: ($) => $.set({ enabled: null }).run(LoadVisualsSetting.make()),
  update: {
    CompletedLoadVisualsSetting: ($, { enabled }) => $.evolve({ enabled }),
    RequestedToggle: ($) => {
      if ($.model.enabled === null) return $.model
      const enabled = !$.model.enabled
      return $.evolve({ enabled }).run(SaveVisualsSetting.make({ enabled }))
    }
  },
  subscriptions: ({ model }) => [
    model.enabled !== null && HtmlSubscription.shortcuts([{ key: "v", message: TvVisualsMessage.RequestedToggle() }])
  ],
  // `contents`: the layers are fixed to the screen, so the wrapper takes no
  // room in the stage's layout.
  view: (h, { enabled }) =>
    h.div.class("contents").children(
      enabled === true &&
        h.div
          .attrs({ "aria-hidden": "true", "data-visuals": "" })
          .class("pointer-events-none fixed inset-0 -z-10")
          .onMount(PaintVisuals({ cover: h.props.cover, seed: h.props.seed, videoId: h.props.videoId })),
      enabled !== null &&
        h.button
          .attrs({
            type: "button",
            "aria-pressed": enabled ? "true" : "false",
            title: "Turn the visuals on or off (V)"
          })
          .class(
            "fixed bottom-3 left-3 z-10 rounded-full px-3 py-1 text-sm text-white/25 hover:text-white/70 focus-visible:text-white/80 focus-visible:outline-2 focus-visible:outline-spot"
          )
          .on("click", TvVisualsMessage.RequestedToggle())
          .children("Visuals (V)")
    )
})

export const TvVisuals = TvVisualsNoDeps.pipe(
  Component.provide(LoadVisualsSetting.layer),
  Component.provide(SaveVisualsSetting.layer)
)

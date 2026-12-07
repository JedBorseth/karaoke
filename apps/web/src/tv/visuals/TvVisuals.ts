import { Command, Component, UiSchema } from "@effect/ui"
import { Html, HtmlSubscription } from "@effect/ui/html"
import { SongId } from "@karaoke/api"
import { Effect, Schema } from "effect"
import { KeyValueStore } from "effect/persistence"
import { PaintVisuals } from "./PaintVisuals.ts"

/*
 * The visuals behind the TV's stage, cued by the song's show
 * (`PaintVisuals`), and the host's switch for them: the "V" key, or the
 * button in the corner, steps from the music video (with the show's light
 * over it, and the cover where there's no video) to the visuals alone (the
 * cover and the show) to off. The TV remembers the choice in localStorage
 * (the entry module provides `KeyValueStore`).
 */

export const visualsKey = "karaoke.tv.visuals"

/** `Video`: the music video where there is one; `Visuals`: the cover and the show alone; `Off`: the stage plain. */
export const VisualsMode = Schema.Literals(["Video", "Visuals", "Off"])
export type VisualsMode = typeof VisualsMode.Type

const STORED: Readonly<Record<VisualsMode, string>> = { Video: "video", Visuals: "on", Off: "off" }
const NEXT: Readonly<Record<VisualsMode, VisualsMode>> = { Video: "Visuals", Visuals: "Off", Off: "Video" }
const LABEL: Readonly<Record<VisualsMode, string>> = { Video: "Music video", Visuals: "Visuals", Off: "Off" }

/** The mode a stored setting means. A TV from before the music video ("on") keeps the visuals alone. */
export const modeOf = (stored: string | undefined): VisualsMode =>
  stored === "off" ? "Off" : stored === "on" ? "Visuals" : "Video"

export const TvVisualsMessage = UiSchema.TaggedEnum({
  CompletedLoadVisualsSetting: { mode: VisualsMode },
  RequestedToggle: {}
})
export type TvVisualsMessage = typeof TvVisualsMessage.Type

/** Reads how the host left the visuals: the music video unless they chose otherwise, or storage is unavailable. */
export class LoadVisualsSetting extends Command.Service<LoadVisualsSetting>()("tv/LoadVisualsSetting", {
  success: TvVisualsMessage
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* KeyValueStore.KeyValueStore
      return () =>
        store.get(visualsKey).pipe(
          Effect.map(modeOf),
          Effect.orElseSucceed((): VisualsMode => "Video"),
          Effect.map((mode) => TvVisualsMessage.CompletedLoadVisualsSetting({ mode }))
        )
    })
  )
}

/** Remembers the host's choice on this TV. Best effort: storage may be off. */
export class SaveVisualsSetting extends Command.Service<SaveVisualsSetting>()("tv/SaveVisualsSetting", {
  args: { mode: VisualsMode }
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* KeyValueStore.KeyValueStore
      return ({ mode }) => store.set(visualsKey, STORED[mode]).pipe(Effect.ignore)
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
  // `mode` is null until the stored setting is read, so a TV that turned
  // them off never flashes them on.
  model: Schema.Struct({ mode: Schema.NullOr(VisualsMode) }),
  message: TvVisualsMessage,
  // The stored setting is the truth; nothing to restore from history.
  restore: false
}).make({
  init: ($) => $.set({ mode: null }).run(LoadVisualsSetting.make()),
  update: {
    CompletedLoadVisualsSetting: ($, { mode }) => $.evolve({ mode }),
    RequestedToggle: ($) => {
      if ($.model.mode === null) return $.model
      const mode = NEXT[$.model.mode]
      return $.evolve({ mode }).run(SaveVisualsSetting.make({ mode }))
    }
  },
  subscriptions: ({ model }) => [
    model.mode !== null && HtmlSubscription.shortcuts([{ key: "v", message: TvVisualsMessage.RequestedToggle() }])
  ],
  // `contents`: the layers are fixed to the screen, so the wrapper takes no
  // room in the stage's layout.
  view: (h, { mode }) =>
    h.div.class("contents").children(
      mode !== null &&
        mode !== "Off" &&
        h.div
          .attrs({ "aria-hidden": "true", "data-visuals": "" })
          .class("pointer-events-none fixed inset-0 -z-10")
          .onMount(
            PaintVisuals({
              cover: h.props.cover,
              seed: h.props.seed,
              videoId: h.props.videoId,
              musicVideo: mode === "Video"
            })
          ),
      mode !== null &&
        h.button
          .attrs({
            type: "button",
            "aria-pressed": mode === "Off" ? "false" : "true",
            title: "Music video, visuals alone, or off (V)"
          })
          .class(
            "fixed bottom-3 left-3 z-10 rounded-full px-3 py-1 text-sm text-white/25 hover:text-white/70 focus-visible:text-white/80 focus-visible:outline-2 focus-visible:outline-spot"
          )
          .on("click", TvVisualsMessage.RequestedToggle())
          .children(`Visuals: ${LABEL[mode]} (V)`)
    )
})

export const TvVisuals = TvVisualsNoDeps.pipe(
  Component.provide(LoadVisualsSetting.layer),
  Component.provide(SaveVisualsSetting.layer)
)

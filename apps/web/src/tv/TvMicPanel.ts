import { Command, Component, UiSchema, UiStruct } from "@effect/ui"
import { Html, HtmlCommand, HtmlSubscription } from "@effect/ui/html"
import { Effect, Layer, Schema } from "effect"
import { KeyValueStore } from "effect/persistence"
import { MicInput } from "../audio/MicInput.ts"
import {
  clampMicSettings,
  defaultMicSettings,
  type MicId,
  MicSettings,
  persistMicMonitoring,
  persistMicSettings,
  storedMicMonitoring,
  storedMicSettings
} from "../audio/MicSettings.ts"
import { AppRoute } from "../routes.ts"
import { AnimateMicMeter } from "./AnimateMicMeter.ts"

/** How long the compact mic panel stays open without input before hiding. */
export const micPanelAutoHideMs = 6_000

export const MonitoringSwitchRef = Html.ref("MonitoringSwitch", "button")
export const Mic1VolumeRef = Html.ref("Mic1Volume", "input")
export const Mic2VolumeRef = Html.ref("Mic2Volume", "input")
export const ReverbRef = Html.ref("Reverb", "input")
export const SetupLinkRef = Html.ref("SetupLink", "a")

const panelControlRefs = [MonitoringSwitchRef, Mic1VolumeRef, Mic2VolumeRef, ReverbRef, SetupLinkRef] as const

const focusControl = (index: number) => {
  const ref = panelControlRefs[index] ?? MonitoringSwitchRef
  return HtmlCommand.Focus.make({ ref }).pipe(Command.asNoop)
}

export const TvMicPanelModel = Schema.Struct({
  loaded: Schema.Boolean,
  open: Schema.Boolean,
  settings: MicSettings,
  monitoring: Schema.Boolean,
  inputsActive: Schema.Boolean,
  /** True when monitoring was left enabled and is waiting for the first user gesture. */
  pendingGesture: Schema.Boolean,
  focusedControl: Schema.Number,
  error: Schema.NullOr(Schema.String)
})
export type TvMicPanelModel = typeof TvMicPanelModel.Type

export const TvMicPanelMessage = UiSchema.TaggedEnum({
  CompletedLoadMicConfig: {
    settings: MicSettings,
    monitoring: Schema.Boolean,
    needsGesture: Schema.Boolean
  },
  RequestedTogglePanel: {},
  RequestedClosePanel: {},
  InteractedForAudio: {},
  ClickedToggleMonitoring: {},
  UpdatedMic1Volume: { volume: Schema.Number },
  UpdatedMic2Volume: { volume: Schema.Number },
  UpdatedReverbAmount: { amount: Schema.Number },
  MovedFocus: { delta: Schema.Number },
  FocusedControl: { index: Schema.Number },
  InteractedWithPanel: {},
  CompletedWaitBeforeHiding: {},
  SucceededApplyMicSettings: {},
  FailedApplyMicSettings: { reason: Schema.String }
})
export type TvMicPanelMessage = typeof TvMicPanelMessage.Type

/** Reads saved mic settings, monitoring preference, and whether the shared AudioContext is suspended. */
export class LoadTvMicConfig extends Command.Service<LoadTvMicConfig>()("tv/LoadTvMicConfig", {
  success: TvMicPanelMessage
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* KeyValueStore.KeyValueStore
      const micInput = yield* MicInput
      return () =>
        Effect.gen(function* () {
          const settings = yield* storedMicSettings.pipe(Effect.provideService(KeyValueStore.KeyValueStore, store))
          const monitoring = yield* storedMicMonitoring.pipe(Effect.provideService(KeyValueStore.KeyValueStore, store))
          const needsGesture = micInput.getAudioInfo().contextState === "suspended"
          return TvMicPanelMessage.CompletedLoadMicConfig({ settings, monitoring, needsGesture })
        })
    })
  )
}

/** Applies mixer settings and monitoring state to the TV's shared `MicInput`. */
export class ApplyTvMicSettings extends Command.Service<ApplyTvMicSettings>()("tv/ApplyTvMicSettings", {
  args: { settings: MicSettings, monitoring: Schema.Boolean },
  success: TvMicPanelMessage,
  mode: "switch"
}) {
  static readonly layer = this.toLayer(
    MicInput.useSync(
      (micInput) =>
        ({ settings, monitoring }) =>
          micInput.applySettings(settings, monitoring).pipe(
            Effect.match({
              onSuccess: () => TvMicPanelMessage.SucceededApplyMicSettings(),
              onFailure: (error) => TvMicPanelMessage.FailedApplyMicSettings({ reason: error.message })
            })
          )
    )
  )
}

/** Persists mixer settings to the shared localStorage key read by `/tv/mics`. */
export class SaveTvMicSettings extends Command.Service<SaveTvMicSettings>()("tv/SaveTvMicSettings", {
  args: { settings: MicSettings },
  mode: "switch"
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* KeyValueStore.KeyValueStore
      return ({ settings }) =>
        persistMicSettings(settings).pipe(Effect.provideService(KeyValueStore.KeyValueStore, store))
    })
  )
}

/** Persists whether live monitoring was left enabled on this TV. */
export class SaveTvMicMonitoring extends Command.Service<SaveTvMicMonitoring>()("tv/SaveTvMicMonitoring", {
  args: { enabled: Schema.Boolean },
  mode: "switch"
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* KeyValueStore.KeyValueStore
      return ({ enabled }) =>
        persistMicMonitoring(enabled).pipe(Effect.provideService(KeyValueStore.KeyValueStore, store))
    })
  )
}

/** Auto-hides the compact mic panel after a few seconds of no input so lyrics stay clear. */
export const WaitBeforeHidingMicPanel = Command.make("tv/WaitBeforeHidingMicPanel", { mode: "switch" }, () =>
  Effect.sleep(`${micPanelAutoHideMs} millis`).pipe(Effect.as(TvMicPanelMessage.CompletedWaitBeforeHiding()))
)

const parsePercent = (raw: string, maxRatio: number, fallback: number): number => {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(maxRatio, Math.round(n) / 100))
}

const TvMicPanelDef = Html.component({
  name: "TvMicPanel",
  model: TvMicPanelModel,
  message: TvMicPanelMessage,
  // Stored settings and live audio state are the truth; nothing to restore from history.
  restore: false
})

type H = Html.H<TvMicPanelMessage>

const CompactMeter = (h: H, mic: MicId, active: boolean, label: string) =>
  h.div
    .attr("aria-label", `${label} level meter`)
    .class("flex flex-col gap-1")
    .onMount(AnimateMicMeter({ mic, active }))
    .children(
      h.div
        .class("flex items-center justify-between text-xs text-white/55")
        .children(
          h.span(active ? "Live" : "Idle"),
          h.span.attr("data-meter-db", "").class("font-mono text-white/75").children("−∞ dB")
        ),
      h.div
        .class("relative h-2.5 w-full overflow-hidden rounded-full bg-stage ring-1 ring-line")
        .children(
          h.div.attr("data-meter-fill", "").class("mic-meter-fill h-full rounded-full"),
          h.div.attr("data-meter-peak", "").class("mic-meter-peak absolute top-0 bottom-0 w-0.5 bg-white/90")
        )
    )

const MicVolumeControl = (
  h: H,
  options: {
    readonly id: string
    readonly label: string
    readonly mic: MicId
    readonly active: boolean
    readonly valueRatio: number
    readonly controlIndex: number
    readonly ref: typeof Mic1VolumeRef | typeof Mic2VolumeRef
    readonly accentClass: string
    readonly onInput: (value: number) => TvMicPanelMessage
  }
) => {
  const pct = Math.round(options.valueRatio * 100)
  return h.div.class("flex flex-col gap-1.5 rounded-xl border border-line/70 bg-stage/50 px-3.5 py-2.5").children(
    h.div
      .class("flex items-center justify-between text-sm font-bold")
      .children(
        h.label.attr("for", options.id).class(options.accentClass).children(options.label),
        h.span.class("font-mono text-white/90").children(`${pct}%`)
      ),
    CompactMeter(h, options.mic, options.active, options.label),
    h.input
      .ref(options.ref)
      .attrs({
        id: options.id,
        type: "range",
        min: "0",
        max: "150",
        step: "5",
        "aria-label": `${options.label} volume`
      })
      .class("mt-0.5 h-2 w-full cursor-pointer rounded accent-spot focus-visible:outline-2 focus-visible:outline-spot")
      .value(String(pct))
      .on("focus", TvMicPanelMessage.FocusedControl({ index: options.controlIndex }))
      .on("input", ({ value }) => options.onInput(parsePercent(value, 1.5, options.valueRatio)))
      .on("change", ({ value }) => options.onInput(parsePercent(value, 1.5, options.valueRatio)))
  )
}

const dotClass = (model: TvMicPanelModel): string => {
  if (model.error !== null) return "bg-red-400"
  if (model.monitoring) return "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.8)]"
  if (model.pendingGesture) return "bg-amber-400"
  return "bg-white/30"
}

const tvMicPanelView = TvMicPanelDef.view((h, model) => {
  if (!model.loaded) return h.div.class("contents")

  const { settings } = model
  const isStereo = settings.inputMode === "stereo-interface"
  const mic2Active = model.inputsActive && (isStereo || settings.mic2DeviceId !== "")
  const reverbPct = Math.round(settings.reverbAmount * 100)

  // `contents`: fixed controls sit above the stage without shifting TvShell's flex layout.
  return h.div.class("contents").children(
    !model.open &&
      model.pendingGesture &&
      h.p
        .attr("role", "status")
        .class(
          "fixed top-4 right-36 z-20 cursor-auto rounded-full border border-amber-400/30 bg-panel/90 px-4 py-1.5 text-sm font-semibold text-amber-200 shadow-lg"
        )
        .children("Click or press any key to turn mics on"),

    h.button
      .attrs({
        type: "button",
        "aria-expanded": model.open ? "true" : "false",
        "aria-controls": "tv-mic-panel",
        title: "Toggle microphone controls (M)"
      })
      .class(
        "fixed top-4 right-4 z-20 flex cursor-pointer items-center gap-2 rounded-full border px-3.5 py-1.5 text-sm font-semibold transition focus-visible:outline-2 focus-visible:outline-spot",
        model.open || model.monitoring || model.error !== null
          ? "border-line bg-panel/90 text-white/90 hover:border-spot"
          : "border-transparent bg-panel/40 text-white/40 hover:border-line hover:text-white/80 focus-visible:text-white/90"
      )
      .on("click", TvMicPanelMessage.RequestedTogglePanel())
      .children(
        h.span.attr("aria-hidden", "true").class("h-2 w-2 rounded-full", dotClass(model)),
        h.span(model.monitoring ? "Mics on (M)" : "Mics (M)")
      ),

    model.open &&
      h.section
        .attrs({ id: "tv-mic-panel", "aria-label": "Microphone controls" })
        .class(
          "fixed top-16 right-4 z-30 flex w-96 max-w-[calc(100vw-2rem)] cursor-auto flex-col gap-3.5 rounded-2xl border border-line bg-panel/95 p-5 shadow-2xl backdrop-blur-md"
        )
        .on("pointerdown", TvMicPanelMessage.InteractedWithPanel())
        .children(
          h.div
            .class("flex items-center justify-between gap-2")
            .children(
              h.div.children(
                h.h2.class("text-lg font-black tracking-tight text-white").children("Microphones"),
                h.p.class("text-xs text-white/45").children("↑↓ move · ←→ adjust · M / Esc hide")
              ),
              h.button
                .attrs({ type: "button", "aria-label": "Close microphone controls" })
                .class(
                  "cursor-pointer rounded-lg px-2 py-1 text-lg leading-none text-white/50 transition hover:bg-white/10 hover:text-white focus-visible:outline-2 focus-visible:outline-spot"
                )
                .on("click", TvMicPanelMessage.RequestedClosePanel())
                .children("×")
            ),

          model.error !== null &&
            h.p
              .attr("role", "alert")
              .class(
                "rounded-xl border border-red-500/40 bg-red-500/15 px-3.5 py-2.5 text-sm font-semibold text-red-200"
              )
              .children(model.error),

          model.error === null &&
            model.pendingGesture &&
            h.p
              .attr("role", "status")
              .class(
                "rounded-xl border border-amber-400/30 bg-amber-500/15 px-3.5 py-2.5 text-sm font-semibold text-amber-200"
              )
              .children("Click or press any key to turn microphones on."),

          h.button
            .ref(MonitoringSwitchRef)
            .attrs({
              type: "button",
              role: "switch",
              "aria-checked": model.monitoring ? "true" : "false",
              "aria-label": "Live monitoring"
            })
            .class(
              "flex w-full cursor-pointer items-center justify-between rounded-xl border px-3.5 py-2.5 text-left transition focus-visible:outline-2 focus-visible:outline-spot",
              model.monitoring
                ? "border-spot/60 bg-spot/15 text-white"
                : "border-line bg-stage/60 text-white/80 hover:border-white/30"
            )
            .on("focus", TvMicPanelMessage.FocusedControl({ index: 0 }))
            .on("click", TvMicPanelMessage.ClickedToggleMonitoring())
            .children(
              h.span
                .class("flex flex-col")
                .children(
                  h.span.class("text-sm font-bold").children("Live monitoring"),
                  h.span
                    .class("text-xs text-white/55")
                    .children(model.monitoring ? "Voices mixed with backing track" : "Use headphones to avoid feedback")
                ),
              h.span
                .class(
                  "rounded-full px-3 py-1 text-xs font-black tracking-wide uppercase",
                  model.monitoring ? "bg-spot text-stage" : "bg-white/10 text-white/60"
                )
                .children(model.monitoring ? "ON" : "OFF")
            ),

          MicVolumeControl(h, {
            id: "tv-mic1-volume",
            label: isStereo ? "Mic 1 (Ch 1)" : "Mic 1",
            mic: "mic1",
            active: model.inputsActive,
            valueRatio: settings.mic1Volume,
            controlIndex: 1,
            ref: Mic1VolumeRef,
            accentClass: "text-spot",
            onInput: (volume) => TvMicPanelMessage.UpdatedMic1Volume({ volume })
          }),

          MicVolumeControl(h, {
            id: "tv-mic2-volume",
            label: isStereo ? "Mic 2 (Ch 2)" : "Mic 2",
            mic: "mic2",
            active: mic2Active,
            valueRatio: settings.mic2Volume,
            controlIndex: 2,
            ref: Mic2VolumeRef,
            accentClass: "text-glow",
            onInput: (volume) => TvMicPanelMessage.UpdatedMic2Volume({ volume })
          }),

          h.div.class("flex flex-col gap-1.5 rounded-xl border border-line/70 bg-stage/50 px-3.5 py-2.5").children(
            h.div
              .class("flex items-center justify-between text-sm font-bold")
              .children(
                h.label.attr("for", "tv-mic-reverb").class("text-white/85").children("Reverb"),
                h.span.class("font-mono text-spot").children(`${reverbPct}%`)
              ),
            h.input
              .ref(ReverbRef)
              .attrs({
                id: "tv-mic-reverb",
                type: "range",
                min: "0",
                max: "100",
                step: "5",
                "aria-label": "Reverb amount"
              })
              .class("h-2 w-full cursor-pointer rounded accent-spot focus-visible:outline-2 focus-visible:outline-spot")
              .value(String(reverbPct))
              .on("focus", TvMicPanelMessage.FocusedControl({ index: 3 }))
              .on("input", ({ value }) =>
                TvMicPanelMessage.UpdatedReverbAmount({ amount: parsePercent(value, 1, settings.reverbAmount) })
              )
              .on("change", ({ value }) =>
                TvMicPanelMessage.UpdatedReverbAmount({ amount: parsePercent(value, 1, settings.reverbAmount) })
              )
          ),

          h.a
            .ref(SetupLinkRef)
            .attr("href", AppRoute.TvMics.href())
            .class(
              "flex items-center justify-between rounded-xl border border-line bg-stage/60 px-3.5 py-2 text-sm font-semibold text-white/80 transition hover:border-spot hover:text-white focus-visible:outline-2 focus-visible:outline-spot"
            )
            .on("focus", TvMicPanelMessage.FocusedControl({ index: 4 }))
            .children(h.span("Device setup & latency test"), h.span.attr("aria-hidden", "true").children("→"))
        )
  )
})

const updatedMic1Volume = TvMicPanelDef.update("UpdatedMic1Volume", ($, { volume }) => {
  const clamped = clampMicSettings(UiStruct.evolve($.model.settings, { mic1Volume: volume }))
  const step = $.evolve({ settings: clamped, error: null }).run(
    SaveTvMicSettings.make({ settings: clamped }),
    WaitBeforeHidingMicPanel.make()
  )
  return $.model.inputsActive || $.model.monitoring
    ? step.run(ApplyTvMicSettings.make({ settings: clamped, monitoring: $.model.monitoring }))
    : step
})

type UpdateContext = Parameters<typeof updatedMic1Volume>[0]

const updateAndSave = ($: UpdateContext, nextSettings: MicSettings) => {
  const clamped = clampMicSettings(nextSettings)
  const step = $.evolve({ settings: clamped, error: null }).run(
    SaveTvMicSettings.make({ settings: clamped }),
    WaitBeforeHidingMicPanel.make()
  )
  return $.model.inputsActive || $.model.monitoring
    ? step.run(ApplyTvMicSettings.make({ settings: clamped, monitoring: $.model.monitoring }))
    : step
}

export const TvMicPanelNoDeps = TvMicPanelDef.make({
  init: ($) =>
    $.set({
      loaded: false,
      open: false,
      settings: defaultMicSettings,
      monitoring: false,
      inputsActive: false,
      pendingGesture: false,
      focusedControl: 0,
      error: null
    }).run(LoadTvMicConfig.make()),

  update: {
    CompletedLoadMicConfig: ($, { settings, monitoring, needsGesture }) => {
      const clamped = clampMicSettings(settings)
      if (!monitoring) {
        return $.evolve({ loaded: true, settings: clamped, monitoring: false, pendingGesture: false, error: null })
      }
      if (needsGesture) {
        return $.evolve({ loaded: true, settings: clamped, monitoring: false, pendingGesture: true, error: null })
      }
      return $.evolve({ loaded: true, settings: clamped, monitoring: true, pendingGesture: false, error: null }).run(
        ApplyTvMicSettings.make({ settings: clamped, monitoring: true })
      )
    },

    RequestedTogglePanel: ($) => {
      if (!$.model.loaded) return $.model
      if ($.model.open) return $.evolve({ open: false })
      if ($.model.pendingGesture) {
        return $.evolve({
          open: true,
          focusedControl: 0,
          monitoring: true,
          pendingGesture: false,
          error: null
        }).run(
          ApplyTvMicSettings.make({ settings: $.model.settings, monitoring: true }),
          focusControl(0),
          WaitBeforeHidingMicPanel.make()
        )
      }
      return $.evolve({ open: true, focusedControl: 0 }).run(focusControl(0), WaitBeforeHidingMicPanel.make())
    },

    RequestedClosePanel: ($) => ($.model.open ? $.evolve({ open: false }) : $.model),

    InteractedForAudio: ($) => {
      if (!$.model.pendingGesture) return $.model
      return $.evolve({ monitoring: true, pendingGesture: false, error: null }).run(
        ApplyTvMicSettings.make({ settings: $.model.settings, monitoring: true })
      )
    },

    ClickedToggleMonitoring: ($) => {
      const nextMonitoring = !$.model.monitoring
      if (nextMonitoring) {
        return $.evolve({ monitoring: true, pendingGesture: false, error: null }).run(
          ApplyTvMicSettings.make({ settings: $.model.settings, monitoring: true }),
          SaveTvMicMonitoring.make({ enabled: true }),
          WaitBeforeHidingMicPanel.make()
        )
      }
      const step = $.evolve({ monitoring: false, pendingGesture: false, error: null }).run(
        SaveTvMicMonitoring.make({ enabled: false }),
        WaitBeforeHidingMicPanel.make()
      )
      return $.model.inputsActive
        ? step.run(ApplyTvMicSettings.make({ settings: $.model.settings, monitoring: false }))
        : step
    },

    UpdatedMic1Volume: updatedMic1Volume,

    UpdatedMic2Volume: ($, { volume }) => updateAndSave($, UiStruct.evolve($.model.settings, { mic2Volume: volume })),

    UpdatedReverbAmount: ($, { amount }) =>
      updateAndSave($, UiStruct.evolve($.model.settings, { reverbAmount: amount })),

    MovedFocus: ($, { delta }) => {
      if (!$.model.open) return $.model
      const count = panelControlRefs.length
      const next = (((($.model.focusedControl + delta) % count) + count) % count) as number
      return $.evolve({ focusedControl: next }).run(focusControl(next), WaitBeforeHidingMicPanel.make())
    },

    FocusedControl: ($, { index }) =>
      $.model.open ? $.evolve({ focusedControl: index }).run(WaitBeforeHidingMicPanel.make()) : $.model,

    InteractedWithPanel: ($) => ($.model.open ? $.run(WaitBeforeHidingMicPanel.make()) : $.model),

    CompletedWaitBeforeHiding: ($) => ($.model.open ? $.evolve({ open: false }) : $.model),

    SucceededApplyMicSettings: ($) => $.evolve({ inputsActive: true, error: null }),

    FailedApplyMicSettings: ($, { reason }) =>
      $.evolve({ monitoring: false, pendingGesture: false, open: true, error: reason }).run(
        SaveTvMicMonitoring.make({ enabled: false }),
        WaitBeforeHidingMicPanel.make()
      )
  },

  subscriptions: ({ model }) => [
    model.loaded &&
      HtmlSubscription.shortcuts([
        { key: "m", message: TvMicPanelMessage.RequestedTogglePanel() },
        { key: "M", message: TvMicPanelMessage.RequestedTogglePanel() },
        ...(model.open
          ? [
              { key: "Escape", message: TvMicPanelMessage.RequestedClosePanel(), whileTyping: true },
              { key: "ArrowDown", message: TvMicPanelMessage.MovedFocus({ delta: 1 }) },
              { key: "ArrowUp", message: TvMicPanelMessage.MovedFocus({ delta: -1 }) }
            ]
          : [])
      ]),
    // Capture-phase keydown + pointerup hear the exact same first interaction that
    // unlocks browser autoplay so mic access is requested inside that user gesture.
    model.pendingGesture &&
      HtmlSubscription.onDocument("keydown", () => TvMicPanelMessage.InteractedForAudio(), { capture: true }),
    model.pendingGesture && HtmlSubscription.onDocument("pointerup", () => TvMicPanelMessage.InteractedForAudio())
  ],

  view: tvMicPanelView
})

export const TvMicPanel = TvMicPanelNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(LoadTvMicConfig.layer, ApplyTvMicSettings.layer, SaveTvMicSettings.layer, SaveTvMicMonitoring.layer)
  )
)

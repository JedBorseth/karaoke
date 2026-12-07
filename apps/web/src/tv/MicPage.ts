import { Command, Component, Head, UiSchema, UiStruct } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Layer, Schema } from "effect"
import { KeyValueStore } from "effect/persistence"
import { AudioOutput } from "../audio/AudioOutput.ts"
import { AudioLatencyInfo, LoopbackTestResult, MicDevice, MicInput } from "../audio/MicInput.ts"
import {
  clampMicSettings,
  defaultMicSettings,
  InputMode,
  type MicId,
  MicSettings,
  micSettingsKey,
  persistMicLatency,
  persistMicMonitoring,
  serializeMicSettings
} from "../audio/MicSettings.ts"
import { AppRoute } from "../routes.ts"
import { AnimateMicMeter } from "./AnimateMicMeter.ts"

export const MicPageProps = Schema.Struct({
  initialSettings: MicSettings
})
export type MicPageProps = typeof MicPageProps.Type

export const MicPageModel = Schema.Struct({
  settings: MicSettings,
  /** Live speaker monitoring. Always starts OFF to prevent feedback howling. */
  monitoring: Schema.Boolean,
  /** True once mic capture streams have been opened (even while monitoring is OFF). */
  inputsActive: Schema.Boolean,
  devices: Schema.Array(MicDevice),
  audioInfo: Schema.NullOr(AudioLatencyInfo),
  latencyResult: Schema.NullOr(LoopbackTestResult),
  error: Schema.NullOr(Schema.String)
})
export type MicPageModel = typeof MicPageModel.Type

export const MicPageMessage = UiSchema.TaggedEnum({
  ClickedDetectDevices: {},
  ClickedToggleMonitoring: {},
  SelectedInputMode: { mode: InputMode },
  SelectedMic1Device: { deviceId: Schema.String },
  SelectedMic2Device: { deviceId: Schema.String },
  UpdatedMic1Volume: { volume: Schema.Number },
  UpdatedMic2Volume: { volume: Schema.Number },
  UpdatedReverbAmount: { amount: Schema.Number },
  UpdatedMasterVolume: { volume: Schema.Number },
  ClickedRunLatencyTest: {},
  ClickedResetDefaults: {},
  SucceededDetectDevices: {
    devices: Schema.Array(MicDevice),
    audioInfo: AudioLatencyInfo,
    startInputs: Schema.Boolean
  },
  FailedDetectDevices: { reason: Schema.String },
  SucceededApplyMicSettings: { audioInfo: AudioLatencyInfo },
  FailedApplyMicSettings: { reason: Schema.String },
  SucceededRunLatencyTest: { result: LoopbackTestResult },
  FailedRunLatencyTest: { reason: Schema.String }
})
export type MicPageMessage = typeof MicPageMessage.Type

export class DetectMicDevices extends Command.Service<DetectMicDevices>()("tv/DetectMicDevices", {
  args: { requestPermission: Schema.Boolean, startInputs: Schema.Boolean },
  success: MicPageMessage,
  mode: "switch"
}) {
  static readonly layer = this.toLayer(
    MicInput.useSync(
      (micInput) =>
        ({ requestPermission, startInputs }) =>
          micInput.listDevices(requestPermission).pipe(
            Effect.match({
              onSuccess: ({ devices, audioInfo }) =>
                MicPageMessage.SucceededDetectDevices({ devices, audioInfo, startInputs }),
              onFailure: (error) => MicPageMessage.FailedDetectDevices({ reason: error.message })
            })
          )
    )
  )
}

export class ApplyMicSettings extends Command.Service<ApplyMicSettings>()("tv/ApplyMicSettings", {
  args: { settings: MicSettings, monitoring: Schema.Boolean },
  success: MicPageMessage,
  mode: "switch"
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const micInput = yield* MicInput
      const store = yield* KeyValueStore.KeyValueStore
      // Only update the shared monitoring preference when monitoring was toggled on
      // (or back off after being enabled here), so "Detect microphones" doesn't
      // overwrite a saved ON preference for /tv.
      let enabledThisVisit = false
      return ({ settings, monitoring }) =>
        micInput.applySettings(settings, monitoring).pipe(
          Effect.tap(() => {
            if (monitoring) {
              enabledThisVisit = true
              return persistMicMonitoring(true).pipe(Effect.provideService(KeyValueStore.KeyValueStore, store))
            }
            if (enabledThisVisit) {
              enabledThisVisit = false
              return persistMicMonitoring(false).pipe(Effect.provideService(KeyValueStore.KeyValueStore, store))
            }
            return Effect.void
          }),
          Effect.match({
            onSuccess: (audioInfo) => MicPageMessage.SucceededApplyMicSettings({ audioInfo }),
            onFailure: (error) => MicPageMessage.FailedApplyMicSettings({ reason: error.message })
          })
        )
    })
  )
}

export class SaveMicSettings extends Command.Service<SaveMicSettings>()("tv/SaveMicSettings", {
  args: { settings: MicSettings },
  mode: "switch"
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* KeyValueStore.KeyValueStore
      return ({ settings }) => store.set(micSettingsKey, serializeMicSettings(settings)).pipe(Effect.ignore)
    })
  )
}

export class RunLatencyTest extends Command.Service<RunLatencyTest>()("tv/RunLatencyTest", {
  args: { settings: MicSettings, monitoring: Schema.Boolean },
  success: MicPageMessage,
  mode: "switch"
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const micInput = yield* MicInput
      const store = yield* KeyValueStore.KeyValueStore
      return ({ settings, monitoring }) =>
        micInput.runLatencyTest(settings, monitoring, "mic1").pipe(
          // The TV takes the measured round trip off each sung pitch when it scores.
          Effect.tap((result) =>
            persistMicLatency(result.roundTripMs).pipe(Effect.provideService(KeyValueStore.KeyValueStore, store))
          ),
          Effect.match({
            onSuccess: (result) => MicPageMessage.SucceededRunLatencyTest({ result }),
            onFailure: (error) => MicPageMessage.FailedRunLatencyTest({ reason: error.message })
          })
        )
    })
  )
}

const MicPageDef = Html.component({
  name: "MicPage",
  props: MicPageProps,
  model: MicPageModel,
  message: MicPageMessage,
  // Never restore transient monitoring/test state from history.
  restore: false
})

type H = Html.H<MicPageMessage>

const parsePercent = (raw: string, maxRatio: number, fallback: number): number => {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.min(maxRatio, Math.round(n) / 100))
}

const formatMs = (ms: number | null): string => (ms === null ? "n/a" : `${ms.toFixed(1)} ms`)

const MeterBar = (h: H, mic: MicId, active: boolean, label: string) =>
  h.div
    .attr("aria-label", `${label} level meter`)
    .class("flex flex-col gap-1.5")
    .onMount(AnimateMicMeter({ mic, active }))
    .children(
      h.div
        .class("flex items-center justify-between text-xs font-semibold tracking-wider text-white/60 uppercase")
        .children(
          h.span(active ? "Input level" : "Input idle"),
          h.span.attr("data-meter-db", "").class("font-mono text-white/80").children("−∞ dB")
        ),
      h.div
        .class("relative h-3.5 w-full overflow-hidden rounded-full bg-stage ring-1 ring-line")
        .children(
          h.div.attr("data-meter-fill", "").class("mic-meter-fill h-full rounded-full"),
          h.div.attr("data-meter-peak", "").class("mic-meter-peak absolute top-0 bottom-0 w-0.5 bg-white/90")
        )
    )

const SliderRow = (
  h: H,
  options: {
    readonly id: string
    readonly label: string
    readonly valueRatio: number
    readonly maxPercent: number
    readonly onInput: (value: number) => MicPageMessage
  }
) => {
  const pct = Math.round(options.valueRatio * 100)
  return h.div.class("flex flex-col gap-2").children(
    h.div
      .class("flex items-center justify-between text-sm font-semibold")
      .children(
        h.label.attr("for", options.id).class("text-white/80").children(options.label),
        h.span.class("font-mono text-spot").children(`${pct}%`)
      ),
    h.input
      .attrs({
        id: options.id,
        type: "range",
        min: "0",
        max: String(options.maxPercent),
        step: "1",
        "aria-label": options.label
      })
      .class("h-2 w-full cursor-pointer accent-spot")
      .value(String(pct))
      .on("input", ({ value }) => options.onInput(parsePercent(value, options.maxPercent / 100, options.valueRatio)))
      .on("change", ({ value }) => options.onInput(parsePercent(value, options.maxPercent / 100, options.valueRatio)))
  )
}

const DeviceSelect = (
  h: H,
  options: {
    readonly id: string
    readonly label: string
    readonly value: string
    readonly emptyLabel: string
    readonly devices: ReadonlyArray<MicDevice>
    readonly onChange: (deviceId: string) => MicPageMessage
  }
) => {
  const hasSaved = options.value !== "" && options.devices.some((d) => d.deviceId === options.value)
  return h.div.class("flex flex-col gap-1.5").children(
    h.label
      .attr("for", options.id)
      .class("text-xs font-bold tracking-wider text-white/60 uppercase")
      .children(options.label),
    h.select
      .attrs({ id: options.id, "aria-label": options.label })
      .class(
        "w-full rounded-xl border border-line bg-stage px-3 py-2.5 text-base text-white outline-none focus:border-spot"
      )
      .value(options.value)
      .on("change", ({ value }) => options.onChange(value))
      .children(
        h.option.attr("value", "").children(options.emptyLabel),
        !hasSaved &&
          options.value !== "" &&
          h.option.attr("value", options.value).children(`Saved device (${options.value.slice(0, 8)}…)`),
        options.devices.map((device) =>
          h.option.key(device.deviceId).attr("value", device.deviceId).children(device.label)
        )
      )
  )
}

const AudioInfoLine = (h: H, info: AudioLatencyInfo | null) =>
  info === null
    ? h.p.class("text-sm text-white/50").children("AudioContext metrics appear once microphone audio is active.")
    : h.dl
        .class("grid grid-cols-3 gap-3 rounded-xl bg-stage/70 p-3 text-sm")
        .children(
          h.div.children(
            h.dt.class("text-xs text-white/50 uppercase").children("baseLatency"),
            h.dd.class("font-mono font-semibold text-white/90").children(formatMs(info.baseLatencyMs))
          ),
          h.div.children(
            h.dt.class("text-xs text-white/50 uppercase").children("outputLatency"),
            h.dd.class("font-mono font-semibold text-white/90").children(formatMs(info.outputLatencyMs))
          ),
          h.div.children(
            h.dt.class("text-xs text-white/50 uppercase").children("Sample rate"),
            h.dd.class("font-mono font-semibold text-white/90").children(`${(info.sampleRate / 1000).toFixed(1)} kHz`)
          )
        )

const verdictToneClasses = (tier: "great" | "borderline" | "high"): string => {
  switch (tier) {
    case "great":
      return "border-emerald-400/40 bg-emerald-500/15 text-emerald-200"
    case "borderline":
      return "border-amber-400/40 bg-amber-500/15 text-amber-200"
    case "high":
      return "border-red-400/40 bg-red-500/15 text-red-200"
  }
}

const LatencyResultCard = (h: H, result: LoopbackTestResult) =>
  h.div
    .attr("role", "status")
    .class("flex flex-col gap-4 rounded-2xl border p-5", verdictToneClasses(result.verdict.tier))
    .children(
      h.div
        .class("flex flex-wrap items-baseline justify-between gap-4")
        .children(
          h.div.children(
            h.p.class("text-xs font-bold tracking-widest uppercase opacity-80").children("Measured round-trip latency"),
            h.p.class("mt-1 font-mono text-5xl font-black text-white").children(`${result.roundTripMs.toFixed(1)} ms`)
          ),
          h.div
            .class("text-right text-sm")
            .children(
              h.p.class("font-bold").children(result.verdict.headline),
              h.p
                .class("mt-0.5 font-mono text-xs opacity-80")
                .children(
                  `min ${result.minMs.toFixed(1)} ms · max ${result.maxMs.toFixed(1)} ms · jitter ${result.jitterMs.toFixed(1)} ms`
                ),
              h.p
                .class("font-mono text-xs opacity-80")
                .children(
                  `${result.validBursts}/${result.totalBursts} bursts · ${Math.round(result.confidence * 100)}% match`
                )
            )
        ),
      h.p.class("text-sm text-white/90").children(result.verdict.guidance),
      AudioInfoLine(h, result.audioInfo)
    )

const micPageView = MicPageDef.view((h, model) => {
  const { settings } = model
  const isStereo = settings.inputMode === "stereo-interface"
  const mic2Active = model.inputsActive && (isStereo || settings.mic2DeviceId !== "")
  const measuring = h.isRunning(RunLatencyTest)
  const detecting = h.isRunning(DetectMicDevices)

  return h.main.class("mx-auto flex min-h-dvh max-w-5xl flex-col gap-6 px-6 py-8").children(
    h.header.class("flex flex-wrap items-center justify-between gap-4").children(
      h.div.children(
        h.a
          .attr("href", AppRoute.Tv.href())
          .class("text-sm font-semibold text-white/60 transition hover:text-spot")
          .children("← Back to TV stage"),
        h.h1.class("mt-1 text-4xl font-black tracking-tight").children("Mic monitoring & latency test"),
        h.p
          .class("mt-1 text-sm text-white/60")
          .children("Raw vocal chain: 90 Hz HPF → Gain → Noise gate (−45 dBFS) → Room reverb → Soft clipper")
      ),
      h.button
        .attrs({ type: "button" })
        .class(
          "rounded-full border border-line bg-panel px-5 py-2.5 text-sm font-bold text-white transition hover:border-spot disabled:opacity-50"
        )
        .disabled(detecting)
        .on("click", MicPageMessage.ClickedDetectDevices())
        .children(detecting ? "Detecting…" : "Detect microphones")
    ),

    model.error !== null &&
      h.p
        .attr("role", "alert")
        .class("rounded-2xl border border-red-500/40 bg-red-500/15 px-5 py-4 text-sm font-semibold text-red-200")
        .children(model.error),

    // Monitoring control + prominent headphones warning.
    h.section
      .attr("aria-labelledby", "monitoring-heading")
      .class("flex flex-col gap-4 rounded-3xl bg-panel p-6")
      .children(
        h.div.class("flex flex-wrap items-center justify-between gap-4").children(
          h.div.children(
            h.h2.attr("id", "monitoring-heading").class("text-xl font-black").children("Live vocal monitoring"),
            h.p
              .class("mt-1 text-sm text-amber-200/90")
              .children(
                "Use headphones (or keep cardioid mics behind speakers) before turning monitoring on to avoid feedback howling."
              )
          ),
          h.button
            .attrs({
              type: "button",
              role: "switch",
              "aria-checked": model.monitoring ? "true" : "false",
              "aria-label": "Live monitoring"
            })
            .class(
              "rounded-full px-6 py-3 text-base font-black transition active:scale-95",
              model.monitoring
                ? "bg-spot text-stage shadow-lg shadow-spot/20"
                : "border border-line bg-stage text-white/80 hover:border-white/40"
            )
            .on("click", MicPageMessage.ClickedToggleMonitoring())
            .children(model.monitoring ? "Monitoring: ON" : "Monitoring: OFF")
        ),
        AudioInfoLine(h, model.audioInfo)
      ),

    // Input routing & per-mic strips.
    h.section
      .attr("aria-labelledby", "mics-heading")
      .class("flex flex-col gap-5 rounded-3xl bg-panel p-6")
      .children(
        h.div.class("flex flex-wrap items-center justify-between gap-4").children(
          h.div.children(
            h.h2.attr("id", "mics-heading").class("text-xl font-black").children("Microphones"),
            h.p
              .class("mt-0.5 text-xs text-white/60")
              .children(
                isStereo
                  ? "Single 2-channel USB interface split with ChannelSplitterNode (shared clock, zero inter-mic drift)."
                  : "Up to two separate USB microphones (PipeWire adaptive resampling handles clock drift; 2-ch interface preferred for long duets)."
              )
          ),
          h.div
            .attr("role", "group")
            .attr("aria-label", "Input mode")
            .class("flex rounded-xl bg-stage p-1 text-sm font-semibold")
            .children(
              h.button
                .attrs({ type: "button", "aria-pressed": !isStereo ? "true" : "false" })
                .class(
                  "rounded-lg px-3 py-1.5 transition",
                  !isStereo ? "bg-spot text-stage" : "text-white/70 hover:text-white"
                )
                .on("click", MicPageMessage.SelectedInputMode({ mode: "separate" }))
                .children("Separate mics"),
              h.button
                .attrs({ type: "button", "aria-pressed": isStereo ? "true" : "false" })
                .class(
                  "rounded-lg px-3 py-1.5 transition",
                  isStereo ? "bg-spot text-stage" : "text-white/70 hover:text-white"
                )
                .on("click", MicPageMessage.SelectedInputMode({ mode: "stereo-interface" }))
                .children("2-ch interface")
            )
        ),

        h.div.class("grid gap-5 md:grid-cols-2").children(
          // Mic 1 card
          h.div.class("flex flex-col gap-4 rounded-2xl border border-line bg-stage/40 p-5").children(
            h.div
              .class("flex items-center justify-between")
              .children(
                h.h3.class("text-lg font-bold text-spot").children(isStereo ? "Mic 1 (Interface Ch 1)" : "Mic 1"),
                h.span.class("text-xs text-white/50").children("Primary · Latency probe")
              ),
            DeviceSelect(h, {
              id: "mic1-device",
              label: isStereo ? "2-channel interface device" : "Mic 1 device",
              value: settings.mic1DeviceId,
              emptyLabel: "Default microphone",
              devices: model.devices,
              onChange: (deviceId) => MicPageMessage.SelectedMic1Device({ deviceId })
            }),
            MeterBar(h, "mic1", model.inputsActive, "Mic 1"),
            SliderRow(h, {
              id: "mic1-volume",
              label: "Mic 1 volume",
              valueRatio: settings.mic1Volume,
              maxPercent: 150,
              onInput: (volume) => MicPageMessage.UpdatedMic1Volume({ volume })
            })
          ),

          // Mic 2 card
          h.div.class("flex flex-col gap-4 rounded-2xl border border-line bg-stage/40 p-5").children(
            h.div
              .class("flex items-center justify-between")
              .children(
                h.h3.class("text-lg font-bold text-glow").children(isStereo ? "Mic 2 (Interface Ch 2)" : "Mic 2"),
                h.span.class("text-xs text-white/50").children("Duet channel")
              ),
            isStereo
              ? h.p
                  .class("rounded-xl border border-line/60 bg-stage px-3 py-2.5 text-sm text-white/60")
                  .children("Uses channel 2 of the selected 2-channel USB interface.")
              : DeviceSelect(h, {
                  id: "mic2-device",
                  label: "Mic 2 device",
                  value: settings.mic2DeviceId,
                  emptyLabel: "Off (single mic)",
                  devices: model.devices,
                  onChange: (deviceId) => MicPageMessage.SelectedMic2Device({ deviceId })
                }),
            MeterBar(h, "mic2", mic2Active, "Mic 2"),
            SliderRow(h, {
              id: "mic2-volume",
              label: "Mic 2 volume",
              valueRatio: settings.mic2Volume,
              maxPercent: 150,
              onInput: (volume) => MicPageMessage.UpdatedMic2Volume({ volume })
            })
          )
        )
      ),

    // Vocal reverb & master mix controls.
    h.section
      .attr("aria-labelledby", "mix-heading")
      .class("flex flex-col gap-5 rounded-3xl bg-panel p-6")
      .children(
        h.div
          .class("flex items-center justify-between")
          .children(
            h.h2.attr("id", "mix-heading").class("text-xl font-black").children("Reverb & master mix"),
            h.button
              .attrs({ type: "button" })
              .class("text-sm font-semibold text-white/60 underline-offset-4 hover:text-white hover:underline")
              .on("click", MicPageMessage.ClickedResetDefaults())
              .children("Reset defaults")
          ),
        h.div.class("grid gap-6 md:grid-cols-2").children(
          SliderRow(h, {
            id: "reverb-amount",
            label: "Reverb amount",
            valueRatio: settings.reverbAmount,
            maxPercent: 100,
            onInput: (amount) => MicPageMessage.UpdatedReverbAmount({ amount })
          }),
          SliderRow(h, {
            id: "master-volume",
            label: "Master monitor volume",
            valueRatio: settings.masterVolume,
            maxPercent: 100,
            onInput: (volume) => MicPageMessage.UpdatedMasterVolume({ volume })
          })
        )
      ),

    // Loopback latency test section.
    h.section
      .attr("aria-labelledby", "latency-heading")
      .class("flex flex-col gap-4 rounded-3xl bg-panel p-6")
      .children(
        h.div.class("flex flex-wrap items-center justify-between gap-4").children(
          h.div
            .class("max-w-2xl")
            .children(
              h.h2.attr("id", "latency-heading").class("text-xl font-black").children("Round-trip latency test"),
              h.p
                .class("mt-1 text-sm text-white/70")
                .children(
                  "Plays 5 short MLS test pulses through the speakers, records them on Mic 1, and cross-correlates to measure real round-trip latency. Hold Mic 1 near the speaker or patch line-out to line-in (gain low). Target: ≤ 20 ms."
                )
            ),
          h.button
            .attrs({ type: "button" })
            .class(
              "shrink-0 rounded-full bg-glow px-6 py-3 text-base font-black text-white transition active:scale-95 disabled:opacity-50"
            )
            .disabled(measuring)
            .on("click", MicPageMessage.ClickedRunLatencyTest())
            .children(measuring ? "Measuring…" : "Run latency test")
        ),
        model.latencyResult !== null && LatencyResultCard(h, model.latencyResult)
      )
  )
})

const updateSettings = MicPageDef.update("ClickedResetDefaults", ($) => {
  const clamped = clampMicSettings(defaultMicSettings)
  const step = $.evolve({ settings: clamped, error: null }).run(SaveMicSettings.make({ settings: clamped }))
  return $.model.inputsActive || $.model.monitoring
    ? step.run(ApplyMicSettings.make({ settings: clamped, monitoring: $.model.monitoring }))
    : step
})

type UpdateContext = Parameters<typeof updateSettings>[0]

const applyAndSave = ($: UpdateContext, nextSettings: MicSettings) => {
  const clamped = clampMicSettings(nextSettings)
  const step = $.evolve({ settings: clamped, error: null }).run(SaveMicSettings.make({ settings: clamped }))
  return $.model.inputsActive || $.model.monitoring
    ? step.run(ApplyMicSettings.make({ settings: clamped, monitoring: $.model.monitoring }))
    : step
}

export const MicPageNoDeps = MicPageDef.make({
  init: ($) =>
    $.set({
      settings: clampMicSettings($.props.initialSettings),
      monitoring: false,
      inputsActive: false,
      devices: [],
      audioInfo: null,
      latencyResult: null,
      error: null
    }).run(DetectMicDevices.make({ requestPermission: false, startInputs: false })),
  update: {
    ClickedDetectDevices: ($) =>
      $.evolve({ error: null }).run(DetectMicDevices.make({ requestPermission: true, startInputs: true })),

    ClickedToggleMonitoring: ($) => {
      const nextMonitoring = !$.model.monitoring
      return $.evolve({ monitoring: nextMonitoring, error: null }).run(
        ApplyMicSettings.make({ settings: $.model.settings, monitoring: nextMonitoring })
      )
    },

    SelectedInputMode: ($, { mode }) => applyAndSave($, UiStruct.evolve($.model.settings, { inputMode: mode })),

    SelectedMic1Device: ($, { deviceId }) =>
      applyAndSave($, UiStruct.evolve($.model.settings, { mic1DeviceId: deviceId })),

    SelectedMic2Device: ($, { deviceId }) =>
      applyAndSave($, UiStruct.evolve($.model.settings, { mic2DeviceId: deviceId })),

    UpdatedMic1Volume: ($, { volume }) => applyAndSave($, UiStruct.evolve($.model.settings, { mic1Volume: volume })),

    UpdatedMic2Volume: ($, { volume }) => applyAndSave($, UiStruct.evolve($.model.settings, { mic2Volume: volume })),

    UpdatedReverbAmount: ($, { amount }) =>
      applyAndSave($, UiStruct.evolve($.model.settings, { reverbAmount: amount })),

    UpdatedMasterVolume: ($, { volume }) =>
      applyAndSave($, UiStruct.evolve($.model.settings, { masterVolume: volume })),

    ClickedRunLatencyTest: ($) =>
      $.evolve({ error: null }).run(
        RunLatencyTest.make({ settings: $.model.settings, monitoring: $.model.monitoring })
      ),

    ClickedResetDefaults: updateSettings,

    SucceededDetectDevices: ($, { devices, audioInfo, startInputs }) => {
      const step = $.evolve({ devices, audioInfo, error: null })
      return startInputs
        ? step.run(ApplyMicSettings.make({ settings: $.model.settings, monitoring: $.model.monitoring }))
        : step
    },

    FailedDetectDevices: ($, { reason }) => $.evolve({ error: reason }),

    SucceededApplyMicSettings: ($, { audioInfo }) => $.evolve({ audioInfo, inputsActive: true, error: null }),

    FailedApplyMicSettings: ($, { reason }) => $.evolve({ monitoring: false, error: reason }),

    SucceededRunLatencyTest: ($, { result }) =>
      $.evolve({ latencyResult: result, audioInfo: result.audioInfo, inputsActive: true, error: null }),

    FailedRunLatencyTest: ($, { reason }) => $.evolve({ error: reason })
  },
  head: () => [Head.title("Mic setup")],
  view: micPageView
})

const micInputStandalone: Layer.Layer<MicInput> = Layer.suspend(() =>
  typeof AudioContext === "undefined"
    ? MicInput.layerUnavailable
    : MicInput.layerBrowser.pipe(Layer.provide(AudioOutput.layerStandalone))
)

/**
 * Standalone `/tv/mics` setup & latency test page with its own scoped
 * `AudioOutput`, sharing persisted mic settings with `/tv`.
 */
export const MicPage = MicPageNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(DetectMicDevices.layer, ApplyMicSettings.layer, RunLatencyTest.layer).pipe(
      Layer.provideMerge(micInputStandalone),
      Layer.merge(SaveMicSettings.layer)
    )
  )
)

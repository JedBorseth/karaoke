import { Component } from "@effect/ui"
import { HtmlLocator, HtmlPlay, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story, TestHost } from "@effect/ui/testing"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { KeyValueStore } from "effect/persistence"
import { classifyLatency } from "../audio/latency.ts"
import { type AudioLatencyInfo, type LoopbackTestResult, type MicDevice, MicInput } from "../audio/MicInput.ts"
import {
  defaultMicSettings,
  micLatencyKey,
  micMonitoringKey,
  micSettingsKey,
  parseMicLatency,
  parseMicMonitoring,
  parseMicSettings
} from "../audio/MicSettings.ts"
import { AnimateMicMeter } from "./AnimateMicMeter.ts"
import {
  ApplyMicSettings,
  DetectMicDevices,
  MicPageMessage,
  MicPageNoDeps,
  RunLatencyTest,
  SaveMicSettings
} from "./MicPage.ts"

const sampleAudioInfo: AudioLatencyInfo = {
  baseLatencyMs: 2.67,
  outputLatencyMs: 10.67,
  sampleRate: 48_000,
  contextState: "running"
}

const sampleDevices: ReadonlyArray<MicDevice> = [
  { deviceId: "dev-scarlett", label: "Scarlett 2i2 USB", groupId: "g1" },
  { deviceId: "dev-sm58", label: "USB Mic 2", groupId: "g2" }
]

const greatResult: LoopbackTestResult = {
  roundTripMs: 14.2,
  minMs: 13.8,
  maxMs: 14.7,
  jitterMs: 0.9,
  confidence: 0.94,
  validBursts: 5,
  totalBursts: 5,
  verdict: classifyLatency(14.2),
  audioInfo: sampleAudioInfo
}

const highResult: LoopbackTestResult = {
  roundTripMs: 42.6,
  minMs: 41.0,
  maxMs: 44.5,
  jitterMs: 3.5,
  confidence: 0.88,
  validBursts: 5,
  totalBursts: 5,
  verdict: classifyLatency(42.6),
  audioInfo: sampleAudioInfo
}

describe("MicPage (Story)", () => {
  it.effect("defaults monitoring OFF, toggles safely, and handles mic errors", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(MicPageNoDeps, { initialSettings: defaultMicSettings })
      assert.isFalse(s.model.monitoring)
      assert.isFalse(s.model.inputsActive)

      // Initial passive device enumeration on mount.
      s.expectExact(DetectMicDevices).resolve(
        DetectMicDevices,
        MicPageMessage.SucceededDetectDevices({
          devices: sampleDevices,
          audioInfo: sampleAudioInfo,
          startInputs: false
        })
      )
      assert.strictEqual(s.model.devices.length, 2)
      assert.isFalse(s.model.inputsActive)

      // Enabling monitoring applies settings and activates inputs.
      s.send(MicPageMessage.ClickedToggleMonitoring()).expectExact(ApplyMicSettings)
      assert.isTrue(s.model.monitoring)
      assert.deepStrictEqual(s.pending[0]?.command.args, {
        settings: defaultMicSettings,
        monitoring: true
      })

      s.resolve(ApplyMicSettings, MicPageMessage.SucceededApplyMicSettings({ audioInfo: sampleAudioInfo }))
      assert.isTrue(s.model.inputsActive)
      assert.isNull(s.model.error)

      // If turning on/updating fails, monitoring safely reverts to OFF with an error message.
      s.send(MicPageMessage.SelectedMic1Device({ deviceId: "dev-scarlett" }))
        .expectExact(SaveMicSettings, ApplyMicSettings)
        .resolve(SaveMicSettings, Component.noop)
        .resolve(
          ApplyMicSettings,
          MicPageMessage.FailedApplyMicSettings({ reason: "Microphone permission was denied." })
        )
      assert.isFalse(s.model.monitoring)
      assert.strictEqual(s.model.error, "Microphone permission was denied.")
    })
  )

  it.effect("persists mixer/routing edits and applies live only once inputs are active", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(MicPageNoDeps, { initialSettings: defaultMicSettings })
      s.resolve(
        DetectMicDevices,
        MicPageMessage.SucceededDetectDevices({
          devices: sampleDevices,
          audioInfo: sampleAudioInfo,
          startInputs: false
        })
      )

      // Before inputs are active, changing reverb saves without opening getUserMedia.
      s.send(MicPageMessage.UpdatedReverbAmount({ amount: 0.45 }))
        .expectExact(SaveMicSettings)
        .resolve(SaveMicSettings, Component.noop)
      assert.strictEqual(s.model.settings.reverbAmount, 0.45)

      // Detecting microphones requests permission and starts inputs (still with monitoring OFF).
      s.send(MicPageMessage.ClickedDetectDevices())
        .expectExact(DetectMicDevices)
        .resolve(
          DetectMicDevices,
          MicPageMessage.SucceededDetectDevices({
            devices: sampleDevices,
            audioInfo: sampleAudioInfo,
            startInputs: true
          })
        )
        .expectExact(ApplyMicSettings)
        .resolve(ApplyMicSettings, MicPageMessage.SucceededApplyMicSettings({ audioInfo: sampleAudioInfo }))
      assert.isTrue(s.model.inputsActive)
      assert.isFalse(s.model.monitoring)

      // Now edits both save and apply live.
      s.send(MicPageMessage.UpdatedMasterVolume({ volume: 0.6 }))
        .expectExact(SaveMicSettings, ApplyMicSettings)
        .resolve(SaveMicSettings, Component.noop)
        .resolve(ApplyMicSettings, MicPageMessage.SucceededApplyMicSettings({ audioInfo: sampleAudioInfo }))
      assert.strictEqual(s.model.settings.masterVolume, 0.6)

      // Resetting defaults restores defaults, persists, and applies.
      s.send(MicPageMessage.ClickedResetDefaults())
        .expectExact(SaveMicSettings, ApplyMicSettings)
        .resolve(SaveMicSettings, Component.noop)
        .resolve(ApplyMicSettings, MicPageMessage.SucceededApplyMicSettings({ audioInfo: sampleAudioInfo }))
      assert.deepStrictEqual(s.model.settings, defaultMicSettings)
    })
  )

  it.effect("runs the loopback latency test and stores results or failure", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(MicPageNoDeps, { initialSettings: defaultMicSettings })
      s.resolve(
        DetectMicDevices,
        MicPageMessage.SucceededDetectDevices({
          devices: sampleDevices,
          audioInfo: sampleAudioInfo,
          startInputs: false
        })
      )

      s.send(MicPageMessage.ClickedRunLatencyTest())
        .expectExact(RunLatencyTest)
        .resolve(RunLatencyTest, MicPageMessage.SucceededRunLatencyTest({ result: greatResult }))
      assert.deepStrictEqual(s.model.latencyResult, greatResult)
      assert.isTrue(s.model.inputsActive)

      s.send(MicPageMessage.ClickedRunLatencyTest())
        .expectExact(RunLatencyTest)
        .resolve(RunLatencyTest, MicPageMessage.FailedRunLatencyTest({ reason: "No loopback signal detected." }))
      assert.strictEqual(s.model.error, "No loopback signal detected.")
    })
  )
})

describe("MicPage (HtmlScene)", () => {
  it.effect("shows headphones warning, monitoring OFF default, meters, and latency guidance", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MicPageNoDeps, { initialSettings: defaultMicSettings })
      s.expectMount(AnimateMicMeter({ mic: "mic1", active: false }))
        .expectMount(AnimateMicMeter({ mic: "mic2", active: false }))
        .resolve(
          DetectMicDevices,
          MicPageMessage.SucceededDetectDevices({
            devices: sampleDevices,
            audioInfo: sampleAudioInfo,
            startInputs: false
          })
        )
        .expect(HtmlLocator.role("switch", { name: "Live monitoring" }))
        .toHaveAttribute("aria-checked", "false")
        .expect(
          Locator.text(
            "Use headphones (or keep cardioid mics behind speakers) before turning monitoring on to avoid feedback howling."
          )
        )
        .toExist()
        .expect(HtmlLocator.role("link", { name: "← Back to TV stage" }))
        .toHaveAttribute("href", "/tv")

      // Switch to 2-channel USB interface mode and turn monitoring ON.
      s.click(HtmlLocator.role("button", { name: "2-ch interface" }))
        .expectExact(SaveMicSettings)
        .resolve(SaveMicSettings, Component.noop)
        .expect(Locator.text("Uses channel 2 of the selected 2-channel USB interface."))
        .toExist()

      s.click(HtmlLocator.role("switch", { name: "Live monitoring" }))
        .expectExact(ApplyMicSettings)
        .resolve(ApplyMicSettings, MicPageMessage.SucceededApplyMicSettings({ audioInfo: sampleAudioInfo }))
        .expectMount(AnimateMicMeter({ mic: "mic1", active: true }))
        .expectMount(AnimateMicMeter({ mic: "mic2", active: true }))
        .expect(HtmlLocator.role("switch", { name: "Live monitoring" }))
        .toHaveAttribute("aria-checked", "true")

      // Run latency test with high result -> shows prominent ms and PipeWire fallback guidance.
      s.click(HtmlLocator.role("button", { name: "Run latency test" }))
        .expectExact(RunLatencyTest)
        .resolve(RunLatencyTest, MicPageMessage.SucceededRunLatencyTest({ result: highResult }))
        .expect(Locator.text("42.6 ms"))
        .toExist()
        .expect(Locator.text("Too high for browser monitoring (> 35 ms)"))
        .toExist()
        .expect(Locator.text("2.7 ms"))
        .toExist()
        .expect(Locator.text("10.7 ms"))
        .toExist()
    })
  )
})

describe("MicPage (HtmlPlay with persistence)", () => {
  const testLayer = Layer.mergeAll(DetectMicDevices.layer, ApplyMicSettings.layer, RunLatencyTest.layer).pipe(
    Layer.provideMerge(MicInput.layerTest({ devices: sampleDevices, audioInfo: sampleAudioInfo, roundTripMs: 15.4 })),
    Layer.merge(SaveMicSettings.layer),
    Layer.provideMerge(KeyValueStore.layerMemory),
    Layer.provideMerge(TestHost.layer())
  )

  it.layer(testLayer, { buildPerTest: true })("persists mic settings across page loads", (it) => {
    it.effect("saves device selection and sliders while keeping monitoring OFF on reload", () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(MicPageNoDeps, { initialSettings: defaultMicSettings })
        yield* play
          .expect(HtmlLocator.role("switch", { name: "Live monitoring" }))
          .toHaveAttribute("aria-checked", "false")

        yield* play.change(HtmlLocator.role("combobox", { name: "Mic 1 device" }), "dev-scarlett")
        yield* play.change(HtmlLocator.role("slider", { name: "Reverb amount" }), "40")
        yield* play.click(HtmlLocator.role("switch", { name: "Live monitoring" }))
        yield* play
          .expect(HtmlLocator.role("switch", { name: "Live monitoring" }))
          .toHaveAttribute("aria-checked", "true")

        yield* play.click(HtmlLocator.role("button", { name: "Run latency test" }))
        yield* play.expect(Locator.text("15.4 ms")).toExist()
        yield* play.expect(Locator.text("Great for live monitoring (≤ 20 ms)")).toExist()

        const store = yield* KeyValueStore.KeyValueStore
        const raw = yield* store.get(micSettingsKey)
        const persisted = parseMicSettings(raw)
        assert.strictEqual(persisted.mic1DeviceId, "dev-scarlett")
        assert.strictEqual(persisted.reverbAmount, 0.4)
        assert.isTrue(parseMicMonitoring(yield* store.get(micMonitoringKey)))
        // The measured round trip is kept for live scoring on /tv.
        assert.strictEqual(parseMicLatency(yield* store.get(micLatencyKey)), 15.4)

        // Turning monitoring back off updates the shared monitoring preference for /tv.
        yield* play.click(HtmlLocator.role("switch", { name: "Live monitoring" }))
        yield* play
          .expect(HtmlLocator.role("switch", { name: "Live monitoring" }))
          .toHaveAttribute("aria-checked", "false")
        assert.isFalse(parseMicMonitoring(yield* store.get(micMonitoringKey)))
      })
    )
  })
})

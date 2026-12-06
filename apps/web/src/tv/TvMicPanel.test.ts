import { Component } from "@effect/ui"
import { HtmlCommand } from "@effect/ui/html"
import { HtmlLocator, HtmlPlay, HtmlScene } from "@effect/ui/html/testing"
import { TestHost } from "@effect/ui/testing"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { KeyValueStore } from "effect/persistence"
import { MicInput } from "../audio/MicInput.ts"
import {
  defaultMicSettings,
  type MicSettings,
  micMonitoringKey,
  micSettingsKey,
  parseMicMonitoring,
  parseMicSettings,
  persistMicMonitoring,
  persistMicSettings
} from "../audio/MicSettings.ts"
import { AnimateMicMeter } from "./AnimateMicMeter.ts"
import {
  ApplyTvMicSettings,
  LoadTvMicConfig,
  Mic1VolumeRef,
  Mic2VolumeRef,
  MonitoringSwitchRef,
  ReverbRef,
  SaveTvMicMonitoring,
  SetupLinkRef,
  TvMicPanel,
  TvMicPanelMessage,
  TvMicPanelNoDeps,
  WaitBeforeHidingMicPanel
} from "./TvMicPanel.ts"

const micButton = HtmlLocator.role("button", { name: "Mics (M)" })
const micButtonOn = HtmlLocator.role("button", { name: "Mics on (M)" })
const micPanel = HtmlLocator.role("region", { name: "Microphone controls" })
const monitoringSwitch = HtmlLocator.role("switch", { name: "Live monitoring" })
const mic1Slider = HtmlLocator.role("slider", { name: "Mic 1 volume" })
const mic2Slider = HtmlLocator.role("slider", { name: "Mic 2 volume" })
const reverbSlider = HtmlLocator.role("slider", { name: "Reverb amount" })
const setupLink = HtmlLocator.role("link", { name: "Device setup & latency test" })

describe("TvMicPanel (HtmlScene)", () => {
  it.effect("stays closed and off when monitoring was not left enabled, toggles with M / button / Escape", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvMicPanelNoDeps, {})
      s.expectExact(LoadTvMicConfig)
        .expect(micButton)
        .toBeAbsent()
        .resolve(
          LoadTvMicConfig,
          TvMicPanelMessage.CompletedLoadMicConfig({
            settings: defaultMicSettings,
            monitoring: false,
            needsGesture: false
          })
        )
        .expect(micButton)
        .toHaveAttribute("aria-expanded", "false")
        .expect(micPanel)
        .toBeAbsent()

      // Press M to open the compact panel, focus Live monitoring, mount AnimateMicMeter, and start auto-hide.
      s.fireDocument("keydown", { key: "m" })
        .expectDefaultPrevented()
        .expectMount(AnimateMicMeter({ mic: "mic1", active: false }))
        .expectMount(AnimateMicMeter({ mic: "mic2", active: false }))
        .expectExact(HtmlCommand.Focus, WaitBeforeHidingMicPanel)
      assert.deepStrictEqual(s.pending[0]?.command.args, { ref: MonitoringSwitchRef })
      s.resolve(HtmlCommand.Focus, { found: true })
        .expect(micPanel)
        .toExist()
        .expect(micButton)
        .toHaveAttribute("aria-expanded", "true")
        .expect(monitoringSwitch)
        .toHaveAttribute("aria-checked", "false")
        .expect(setupLink)
        .toHaveAttribute("href", "/tv/mics")

      // Pressing M again hides the panel.
      s.fireDocument("keydown", { key: "M" }).expectDefaultPrevented().expect(micPanel).toBeAbsent()

      // Clicking the mic button opens it again; Escape closes it.
      s.click(micButton)
        .expectMount(AnimateMicMeter({ mic: "mic1", active: false }))
        .expectMount(AnimateMicMeter({ mic: "mic2", active: false }))
        .expectExact(HtmlCommand.Focus, WaitBeforeHidingMicPanel)
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(micPanel)
        .toExist()
        .fireDocument("keydown", { key: "Escape" })
        .expectDefaultPrevented()
        .expect(micPanel)
        .toBeAbsent()
        // Stale auto-hide timer firing after closing leaves the panel closed.
        .resolve(WaitBeforeHidingMicPanel, TvMicPanelMessage.CompletedWaitBeforeHiding())
        .expect(micPanel)
        .toBeAbsent()
    })
  )

  it.effect("navigates focusable controls with ArrowDown / ArrowUp and auto-hides after inactivity", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvMicPanelNoDeps, {})
      s.resolve(
        LoadTvMicConfig,
        TvMicPanelMessage.CompletedLoadMicConfig({
          settings: defaultMicSettings,
          monitoring: false,
          needsGesture: false
        })
      )
        .fireDocument("keydown", { key: "m" })
        .expectMount(AnimateMicMeter({ mic: "mic1", active: false }))
        .expectMount(AnimateMicMeter({ mic: "mic2", active: false }))
        .resolve(HtmlCommand.Focus, { found: true })

      // Step down through Mic 1 -> Mic 2 -> Reverb -> Setup link -> wrap to Monitoring switch.
      for (const expectedRef of [Mic1VolumeRef, Mic2VolumeRef, ReverbRef, SetupLinkRef, MonitoringSwitchRef]) {
        s.fireDocument("keydown", { key: "ArrowDown" })
          .expectDefaultPrevented()
          .expectExact(HtmlCommand.Focus, WaitBeforeHidingMicPanel)
        assert.deepStrictEqual(s.pending[0]?.command.args, { ref: expectedRef })
        s.resolve(HtmlCommand.Focus, { found: true })
      }

      // ArrowUp wraps back to the setup link.
      s.fireDocument("keydown", { key: "ArrowUp" })
        .expectDefaultPrevented()
        .expectExact(HtmlCommand.Focus, WaitBeforeHidingMicPanel)
      assert.deepStrictEqual(s.pending[0]?.command.args, { ref: SetupLinkRef })
      s.resolve(HtmlCommand.Focus, { found: true })

      // Turning monitoring ON activates inputs and keeps running even after the panel auto-hides.
      s.click(monitoringSwitch)
        .expectExact(ApplyTvMicSettings, SaveTvMicMonitoring, WaitBeforeHidingMicPanel)
        .resolve(SaveTvMicMonitoring, Component.noop)
        .resolve(ApplyTvMicSettings, TvMicPanelMessage.SucceededApplyMicSettings())
        .expectMount(AnimateMicMeter({ mic: "mic1", active: true }))
        .expect(monitoringSwitch)
        .toHaveAttribute("aria-checked", "true")
        .expect(micButtonOn)
        .toExist()

      // Auto-hide timer fires: panel closes so lyrics stay unobstructed, while monitoring remains ON.
      s.resolve(WaitBeforeHidingMicPanel, TvMicPanelMessage.CompletedWaitBeforeHiding())
        .expect(micPanel)
        .toBeAbsent()
        .expect(micButtonOn)
        .toHaveAttribute("aria-expanded", "false")
    })
  )

  it.effect(
    "requests mic access on the first user gesture when monitoring was left enabled and audio is suspended",
    () =>
      Effect.gen(function* () {
        const saved: MicSettings = {
          ...defaultMicSettings,
          inputMode: "stereo-interface",
          mic1DeviceId: "scarlett-2i2",
          mic1Volume: 1.1,
          reverbAmount: 0.35
        }
        const s = yield* HtmlScene.make(TvMicPanelNoDeps, {})
        s.resolve(
          LoadTvMicConfig,
          TvMicPanelMessage.CompletedLoadMicConfig({
            settings: saved,
            monitoring: true,
            needsGesture: true
          })
        )
          // Waiting for the user's first interaction: no getUserMedia call yet.
          .expect(HtmlLocator.role("status"))
          .toHaveText("Click or press any key to turn mics on")

        // First pointer interaction unlocks mics with the saved settings without popping the panel open.
        s.fireDocument("pointerup").expectExact(ApplyTvMicSettings)
        assert.deepStrictEqual(s.pending[0]?.command.args, { settings: saved, monitoring: true })
        s.resolve(ApplyTvMicSettings, TvMicPanelMessage.SucceededApplyMicSettings())
          .expect(micPanel)
          .toBeAbsent()
          .expect(micButtonOn)
          .toExist()
      })
  )

  it.effect("shows a clear alert when mic permission is denied or the origin is insecure", () =>
    Effect.gen(function* () {
      const deniedMsg = "Microphone permission was denied. Allow mic access in browser settings and retry."
      const insecureMsg =
        "Microphone access requires a secure origin (http://localhost, https://, or the TV kiosk flag)."

      // Case 1: denied when toggling monitoring from the panel.
      const s = yield* HtmlScene.make(TvMicPanelNoDeps, {})
      s.resolve(
        LoadTvMicConfig,
        TvMicPanelMessage.CompletedLoadMicConfig({
          settings: defaultMicSettings,
          monitoring: false,
          needsGesture: false
        })
      )
        .fireDocument("keydown", { key: "m" })
        .expectMount(AnimateMicMeter({ mic: "mic1", active: false }))
        .expectMount(AnimateMicMeter({ mic: "mic2", active: false }))
        .resolve(HtmlCommand.Focus, { found: true })
        .click(monitoringSwitch)
        .expectExact(ApplyTvMicSettings, SaveTvMicMonitoring, WaitBeforeHidingMicPanel)
        .resolve(SaveTvMicMonitoring, Component.noop)
        .resolve(ApplyTvMicSettings, TvMicPanelMessage.FailedApplyMicSettings({ reason: deniedMsg }))
        .expectExact(SaveTvMicMonitoring, WaitBeforeHidingMicPanel)
      assert.deepStrictEqual(s.pending[0]?.command.args, { enabled: false })
      s.resolve(SaveTvMicMonitoring, Component.noop)
        .expect(monitoringSwitch)
        .toHaveAttribute("aria-checked", "false")
        .expect(HtmlLocator.role("alert"))
        .toHaveText(deniedMsg)
        .resolve(WaitBeforeHidingMicPanel, TvMicPanelMessage.CompletedWaitBeforeHiding())
        .expect(micPanel)
        .toBeAbsent()

      // Case 2: insecure origin on first interaction when monitoring was left enabled -> pops panel open with alert.
      const s2 = yield* HtmlScene.make(TvMicPanelNoDeps, {})
      s2.resolve(
        LoadTvMicConfig,
        TvMicPanelMessage.CompletedLoadMicConfig({
          settings: defaultMicSettings,
          monitoring: true,
          needsGesture: true
        })
      )
        .fireDocument("keydown", { key: "Enter" })
        .expectExact(ApplyTvMicSettings)
        .resolve(ApplyTvMicSettings, TvMicPanelMessage.FailedApplyMicSettings({ reason: insecureMsg }))
        .expectMount(AnimateMicMeter({ mic: "mic1", active: false }))
        .expectMount(AnimateMicMeter({ mic: "mic2", active: false }))
        .expectExact(SaveTvMicMonitoring, WaitBeforeHidingMicPanel)
        .resolve(SaveTvMicMonitoring, Component.noop)
        .expect(micPanel)
        .toExist()
        .expect(HtmlLocator.role("alert"))
        .toHaveText(insecureMsg)
        .resolve(WaitBeforeHidingMicPanel, TvMicPanelMessage.CompletedWaitBeforeHiding())
        .expect(micPanel)
        .toBeAbsent()
    })
  )
})

describe("TvMicPanel (HtmlPlay with persistence)", () => {
  const playLayer = (options?: { readonly contextState?: string; readonly failApply?: string }) =>
    Layer.mergeAll(
      MicInput.layerTest({
        audioInfo: {
          baseLatencyMs: 2.67,
          outputLatencyMs: 10.67,
          sampleRate: 48_000,
          contextState: options?.contextState ?? "running"
        },
        ...(options?.failApply !== undefined ? { failApply: options.failApply } : {})
      }),
      KeyValueStore.layerMemory,
      TestHost.layer()
    )

  it.layer(playLayer(), { buildPerTest: true })(
    "shares persisted settings and monitoring state with /tv/mics",
    (it) => {
      it.effect("persists volume, reverb, and monitoring changes to KeyValueStore", () =>
        Effect.gen(function* () {
          const play = yield* HtmlPlay.make(TvMicPanel, {})
          yield* play.expect(micButton).toExist()

          yield* play.click(micButton)
          yield* play.expect(micPanel).toExist()
          yield* play.change(mic1Slider, "120")
          yield* play.change(mic2Slider, "65")
          yield* play.change(reverbSlider, "45")
          yield* play.click(monitoringSwitch)
          yield* play.expect(monitoringSwitch).toHaveAttribute("aria-checked", "true")

          const store = yield* KeyValueStore.KeyValueStore
          const persisted = parseMicSettings(yield* store.get(micSettingsKey))
          assert.strictEqual(persisted.mic1Volume, 1.2)
          assert.strictEqual(persisted.mic2Volume, 0.65)
          assert.strictEqual(persisted.reverbAmount, 0.45)
          assert.isTrue(parseMicMonitoring(yield* store.get(micMonitoringKey)))

          // Turning monitoring off persists false so the next TV visit stays off.
          yield* play.click(monitoringSwitch)
          yield* play.expect(monitoringSwitch).toHaveAttribute("aria-checked", "false")
          assert.isFalse(parseMicMonitoring(yield* store.get(micMonitoringKey)))
        })
      )

      it.effect("starts mics automatically with saved settings when monitoring was left enabled", () =>
        Effect.gen(function* () {
          yield* persistMicSettings({
            ...defaultMicSettings,
            mic1Volume: 1.15,
            mic2Volume: 0.7,
            reverbAmount: 0.4
          })
          yield* persistMicMonitoring(true)

          const play = yield* HtmlPlay.make(TvMicPanel, {})
          yield* play.expect(micButtonOn).toExist()
          yield* play.click(micButtonOn)
          yield* play.expect(monitoringSwitch).toHaveAttribute("aria-checked", "true")
          yield* play.expect(mic1Slider).toHaveValue("115")
          yield* play.expect(mic2Slider).toHaveValue("70")
          yield* play.expect(reverbSlider).toHaveValue("40")
        })
      )
    }
  )

  it.layer(
    playLayer({ failApply: "Microphone permission was denied. Allow mic access in browser settings and retry." }),
    {
      buildPerTest: true
    }
  )("handles denied permission end-to-end", (it) => {
    it.effect("displays the error and clears saved monitoring state", () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(TvMicPanel, {})
        yield* play.click(micButton)
        yield* play.click(monitoringSwitch)
        yield* play
          .expect(HtmlLocator.role("alert"))
          .toHaveText("Microphone permission was denied. Allow mic access in browser settings and retry.")
        yield* play.expect(monitoringSwitch).toHaveAttribute("aria-checked", "false")

        const store = yield* KeyValueStore.KeyValueStore
        assert.isFalse(parseMicMonitoring(yield* store.get(micMonitoringKey)))
      })
    )
  })
})

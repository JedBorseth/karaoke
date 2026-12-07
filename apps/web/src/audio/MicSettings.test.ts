import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { KeyValueStore } from "effect/persistence"
import {
  clampMicSettings,
  defaultMicSettings,
  loadMicMonitoringFromLocalStorage,
  loadMicSettingsFromLocalStorage,
  type MicSettings,
  micLatencyKey,
  micMonitoringKey,
  micSettingsKey,
  parseMicLatency,
  parseMicMonitoring,
  parseMicSettings,
  persistMicLatency,
  persistMicMonitoring,
  persistMicSettings,
  saveMicMonitoringToLocalStorage,
  saveMicSettingsToLocalStorage,
  serializeMicSettings,
  storedMicLatency,
  storedMicMonitoring,
  storedMicSettings
} from "./MicSettings.ts"

describe("MicSettings", () => {
  it("serializes and parses valid settings cleanly", () => {
    const custom: MicSettings = {
      inputMode: "stereo-interface",
      mic1DeviceId: "scarlett-2i2",
      mic2DeviceId: "",
      mic1Volume: 1.15,
      mic2Volume: 0.75,
      reverbAmount: 0.35,
      masterVolume: 0.9
    }
    assert.deepStrictEqual(parseMicSettings(serializeMicSettings(custom)), custom)
  })

  it("clamps out-of-range numbers and recovers from invalid or partial JSON", () => {
    assert.deepStrictEqual(parseMicSettings(null), defaultMicSettings)
    assert.deepStrictEqual(parseMicSettings(""), defaultMicSettings)
    assert.deepStrictEqual(parseMicSettings("{bad json"), defaultMicSettings)
    assert.deepStrictEqual(parseMicSettings('"just a string"'), defaultMicSettings)

    const partial = parseMicSettings(
      JSON.stringify({
        inputMode: "invalid-mode",
        mic1DeviceId: "usb-1",
        mic1Volume: 4.5,
        mic2Volume: -1,
        reverbAmount: 2.0,
        masterVolume: "not-a-number"
      })
    )
    assert.deepStrictEqual(partial, {
      inputMode: "separate",
      mic1DeviceId: "usb-1",
      mic2DeviceId: "",
      mic1Volume: 1.5,
      mic2Volume: 0,
      reverbAmount: 1,
      masterVolume: defaultMicSettings.masterVolume
    })

    assert.strictEqual(clampMicSettings({ ...defaultMicSettings, masterVolume: Number.NaN }).masterVolume, 0.8)
  })

  it("persists to localStorage with try/catch error safety", () => {
    const map = new Map<string, string>()
    const fakeStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, v)
      }
    }

    const saved = saveMicSettingsToLocalStorage({ ...defaultMicSettings, reverbAmount: 0.42 }, fakeStorage)
    assert.isTrue(saved)
    assert.isTrue(map.has(micSettingsKey))
    assert.strictEqual(loadMicSettingsFromLocalStorage(fakeStorage).reverbAmount, 0.42)

    const throwingStorage = {
      getItem: () => {
        throw new Error("SecurityError")
      },
      setItem: () => {
        throw new Error("QuotaExceededError")
      }
    }
    assert.deepStrictEqual(loadMicSettingsFromLocalStorage(throwingStorage), defaultMicSettings)
    assert.isFalse(saveMicSettingsToLocalStorage(defaultMicSettings, throwingStorage))
  })

  it.effect("persists and reloads through Effect KeyValueStore", () =>
    Effect.gen(function* () {
      const initial = yield* storedMicSettings
      assert.deepStrictEqual(initial, defaultMicSettings)

      const updated: MicSettings = {
        ...defaultMicSettings,
        inputMode: "stereo-interface",
        mic1DeviceId: "dev-1",
        reverbAmount: 0.4
      }
      yield* persistMicSettings(updated)
      assert.deepStrictEqual(yield* storedMicSettings, updated)
    }).pipe(Effect.provide(KeyValueStore.layerMemory))
  )

  it("persists monitoring enabled state safely and defaults to false", () => {
    assert.isFalse(parseMicMonitoring(null))
    assert.isFalse(parseMicMonitoring(undefined))
    assert.isFalse(parseMicMonitoring("off"))
    assert.isFalse(parseMicMonitoring("anything"))
    assert.isTrue(parseMicMonitoring("on"))

    const map = new Map<string, string>()
    const fakeStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, v)
      }
    }

    assert.isFalse(loadMicMonitoringFromLocalStorage(fakeStorage))
    assert.isTrue(saveMicMonitoringToLocalStorage(true, fakeStorage))
    assert.strictEqual(map.get(micMonitoringKey), "on")
    assert.isTrue(loadMicMonitoringFromLocalStorage(fakeStorage))
    assert.isTrue(saveMicMonitoringToLocalStorage(false, fakeStorage))
    assert.isFalse(loadMicMonitoringFromLocalStorage(fakeStorage))
  })

  it.effect("persists and reloads monitoring state through Effect KeyValueStore", () =>
    Effect.gen(function* () {
      assert.isFalse(yield* storedMicMonitoring)
      yield* persistMicMonitoring(true)
      assert.isTrue(yield* storedMicMonitoring)
      yield* persistMicMonitoring(false)
      assert.isFalse(yield* storedMicMonitoring)
    }).pipe(Effect.provide(KeyValueStore.layerMemory))
  )

  it("reads back a measured mic round trip, and nothing it can't trust", () => {
    assert.strictEqual(parseMicLatency("42.5"), 42.5)
    assert.strictEqual(parseMicLatency("0"), 0)
    assert.isNull(parseMicLatency(null))
    assert.isNull(parseMicLatency("-3"))
    assert.isNull(parseMicLatency("1500"))
    assert.isNull(parseMicLatency("fast"))
  })

  it.effect("remembers the measured round trip for scoring", () =>
    Effect.gen(function* () {
      assert.isNull(yield* storedMicLatency)
      yield* persistMicLatency(23.456)
      const store = yield* KeyValueStore.KeyValueStore
      assert.strictEqual(yield* store.get(micLatencyKey), "23.5")
      assert.strictEqual(yield* storedMicLatency, 23.5)
    }).pipe(Effect.provide(KeyValueStore.layerMemory))
  )
})

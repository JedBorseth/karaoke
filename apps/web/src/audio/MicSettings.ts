import { Effect, Option, Schema } from "effect"
import { KeyValueStore } from "effect/persistence"

export const micSettingsKey = "karaoke.mics.v1"
export const micMonitoringKey = "karaoke.mics.monitoring.v1"

export const MicId = Schema.Literals(["mic1", "mic2"])
export type MicId = typeof MicId.Type

export const InputMode = Schema.Literals(["separate", "stereo-interface"])
export type InputMode = typeof InputMode.Type

/**
 * Persisted microphone routing and mixer settings shared between `/tv` and `/tv/mics`.
 *
 * Whether live monitoring was left enabled is stored separately under
 * `micMonitoringKey` (defaulting to `false` to avoid unexpected feedback).
 */
export const MicSettings = Schema.Struct({
  inputMode: InputMode,
  mic1DeviceId: Schema.String,
  mic2DeviceId: Schema.String,
  mic1Volume: Schema.Number,
  mic2Volume: Schema.Number,
  reverbAmount: Schema.Number,
  masterVolume: Schema.Number
})
export type MicSettings = typeof MicSettings.Type

export const defaultMicSettings: MicSettings = {
  inputMode: "separate",
  mic1DeviceId: "",
  mic2DeviceId: "",
  mic1Volume: 0.85,
  mic2Volume: 0.85,
  reverbAmount: 0.25,
  masterVolume: 0.8
}

const clampNumber = (value: unknown, min: number, max: number, fallback: number): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, value))
}

const cleanString = (value: unknown, fallback: string): string => (typeof value === "string" ? value : fallback)

export const clampMicSettings = (settings: MicSettings): MicSettings => ({
  inputMode: settings.inputMode === "stereo-interface" ? "stereo-interface" : "separate",
  mic1DeviceId: settings.mic1DeviceId,
  mic2DeviceId: settings.mic2DeviceId,
  mic1Volume: clampNumber(settings.mic1Volume, 0, 1.5, defaultMicSettings.mic1Volume),
  mic2Volume: clampNumber(settings.mic2Volume, 0, 1.5, defaultMicSettings.mic2Volume),
  reverbAmount: clampNumber(settings.reverbAmount, 0, 1, defaultMicSettings.reverbAmount),
  masterVolume: clampNumber(settings.masterVolume, 0, 1, defaultMicSettings.masterVolume)
})

/** Parses persisted JSON, recovering gracefully from partial or invalid data. */
export const parseMicSettings = (raw: string | null | undefined): MicSettings => {
  if (typeof raw !== "string" || raw.trim() === "") return defaultMicSettings
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== "object" || parsed === null) return defaultMicSettings
    const record = parsed as Record<string, unknown>
    return {
      inputMode: record.inputMode === "stereo-interface" ? "stereo-interface" : "separate",
      mic1DeviceId: cleanString(record.mic1DeviceId, defaultMicSettings.mic1DeviceId),
      mic2DeviceId: cleanString(record.mic2DeviceId, defaultMicSettings.mic2DeviceId),
      mic1Volume: clampNumber(record.mic1Volume, 0, 1.5, defaultMicSettings.mic1Volume),
      mic2Volume: clampNumber(record.mic2Volume, 0, 1.5, defaultMicSettings.mic2Volume),
      reverbAmount: clampNumber(record.reverbAmount, 0, 1, defaultMicSettings.reverbAmount),
      masterVolume: clampNumber(record.masterVolume, 0, 1, defaultMicSettings.masterVolume)
    }
  } catch {
    return defaultMicSettings
  }
}

export const serializeMicSettings = (settings: MicSettings): string => JSON.stringify(clampMicSettings(settings))

/** Direct localStorage reader wrapped in try/catch for restricted contexts. */
export const loadMicSettingsFromLocalStorage = (storage?: Pick<Storage, "getItem">): MicSettings => {
  try {
    const target = storage ?? globalThis.localStorage
    if (target === undefined) return defaultMicSettings
    return parseMicSettings(target.getItem(micSettingsKey))
  } catch {
    return defaultMicSettings
  }
}

/** Direct localStorage writer wrapped in try/catch for quota/privacy errors. */
export const saveMicSettingsToLocalStorage = (settings: MicSettings, storage?: Pick<Storage, "setItem">): boolean => {
  try {
    const target = storage ?? globalThis.localStorage
    if (target === undefined) return false
    target.setItem(micSettingsKey, serializeMicSettings(settings))
    return true
  } catch {
    return false
  }
}

/** Reads persisted mic settings through Effect's KeyValueStore (backed by localStorage in the browser). */
export const storedMicSettings: Effect.Effect<MicSettings, never, KeyValueStore.KeyValueStore> = Effect.gen(
  function* () {
    const store = yield* KeyValueStore.KeyValueStore
    const raw = yield* store.get(micSettingsKey)
    return parseMicSettings(raw)
  }
).pipe(Effect.orElseSucceed(() => defaultMicSettings))

/** Writes mic settings through Effect's KeyValueStore. Best effort: storage may be disabled. */
export const persistMicSettings = (settings: MicSettings): Effect.Effect<void, never, KeyValueStore.KeyValueStore> =>
  Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore
    yield* store.set(micSettingsKey, serializeMicSettings(settings))
  }).pipe(Effect.ignore)

export const parseMicMonitoring = (raw: string | null | undefined): boolean => raw === "on"

/** Direct localStorage reader for whether live monitoring was left enabled. */
export const loadMicMonitoringFromLocalStorage = (storage?: Pick<Storage, "getItem">): boolean => {
  try {
    const target = storage ?? globalThis.localStorage
    if (target === undefined) return false
    return parseMicMonitoring(target.getItem(micMonitoringKey))
  } catch {
    return false
  }
}

/** Direct localStorage writer for whether live monitoring was left enabled. */
export const saveMicMonitoringToLocalStorage = (enabled: boolean, storage?: Pick<Storage, "setItem">): boolean => {
  try {
    const target = storage ?? globalThis.localStorage
    if (target === undefined) return false
    target.setItem(micMonitoringKey, enabled ? "on" : "off")
    return true
  } catch {
    return false
  }
}

/** Reads whether live mic monitoring was left enabled. Defaults to `false` to prevent feedback. */
export const storedMicMonitoring: Effect.Effect<boolean, never, KeyValueStore.KeyValueStore> = Effect.gen(function* () {
  const store = yield* KeyValueStore.KeyValueStore
  const raw = yield* store.get(micMonitoringKey)
  return parseMicMonitoring(raw)
}).pipe(Effect.orElseSucceed(() => false))

/** Remembers whether live mic monitoring was left enabled. Best effort: storage may be disabled. */
export const persistMicMonitoring = (enabled: boolean): Effect.Effect<void, never, KeyValueStore.KeyValueStore> =>
  Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore
    yield* store.set(micMonitoringKey, enabled ? "on" : "off")
  }).pipe(Effect.ignore)

/** The loopback latency test's last measured round trip on this TV, in milliseconds, for live scoring. */
export const micLatencyKey = "karaoke.mics.latency.v1"

const decodeLatency = Schema.decodeUnknownOption(Schema.FiniteFromString)

/** A stored round trip, if it is a sane one (0 to 1000 ms). */
export const parseMicLatency = (raw: string | null | undefined): number | null => {
  if (typeof raw !== "string") return null
  const ms = decodeLatency(raw)
  return Option.isSome(ms) && ms.value >= 0 && ms.value <= 1000 ? ms.value : null
}

/** Reads the last measured round trip, or null when the test was never run (or storage is off). */
export const storedMicLatency: Effect.Effect<number | null, never, KeyValueStore.KeyValueStore> = Effect.gen(
  function* () {
    const store = yield* KeyValueStore.KeyValueStore
    return parseMicLatency(yield* store.get(micLatencyKey))
  }
).pipe(Effect.orElseSucceed(() => null))

/** Remembers a measured round trip. Best effort: storage may be disabled. */
export const persistMicLatency = (roundTripMs: number): Effect.Effect<void, never, KeyValueStore.KeyValueStore> =>
  Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore
    yield* store.set(micLatencyKey, String(Math.round(roundTripMs * 10) / 10))
  }).pipe(Effect.ignore)

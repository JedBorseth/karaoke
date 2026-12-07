/*
 * The song clock: where in the song the room is hearing, at any
 * `performance.now()`. Pure math, so it's tested without a browser; the
 * AudioEngine feeds it the AudioContext's readings.
 *
 * Two pieces:
 *
 * - `OutputClock` maps `performance.now()` to AudioContext time for the
 *   sample leaving the speakers now. `AudioContext.getOutputTimestamp()`
 *   reports pairs of the two clocks for the sample being output, so output
 *   latency is already in the pair. Each reading is a little noisy (it moves
 *   in audio-buffer steps), so the offset between the clocks is smoothed, and
 *   a reading far from the estimate is dropped unless several in a row agree
 *   (the device changed, or the context was suspended and resumed).
 *
 * - `Transport` maps AudioContext time to song time: when the current source
 *   started (in context time) and from which second of the song, or where it
 *   is paused.
 */

/** One reading of `AudioContext.getOutputTimestamp()`. */
export interface OutputTimestamp {
  /** AudioContext time, in seconds, of the sample at the speakers. */
  readonly contextTime: number
  /** `performance.now()`, in milliseconds, at which that sample is output. */
  readonly performanceTime: number
}

/** The smoothed mapping between `performance.now()` and AudioContext time. */
export interface OutputClock {
  /**
   * `performanceTime - contextTime * 1000` for the sample at the speakers, in
   * milliseconds. `undefined` until the first usable reading.
   */
  readonly offsetMs: number | undefined
  /** Readings accepted so far, up to `warmup`. */
  readonly samples: number
  /** Readings rejected in a row as outliers. */
  readonly outliers: number
}

export const emptyOutputClock: OutputClock = { offsetMs: undefined, samples: 0, outliers: 0 }

export interface ClockTuning {
  /** A reading further than this from the estimate is an outlier, in milliseconds. */
  readonly outlierMs: number
  /** This many outliers in a row mean the clocks really moved: start over from the latest. */
  readonly resyncAfter: number
  /** Readings averaged evenly before the estimate becomes an exponential average. */
  readonly warmup: number
  /** Weight of each new reading once warmed up. */
  readonly smoothing: number
}

export const defaultTuning: ClockTuning = { outlierMs: 15, resyncAfter: 8, warmup: 20, smoothing: 0.05 }

/** Folds one `getOutputTimestamp()` reading into the clock. */
export const observeOutput = (
  clock: OutputClock,
  reading: OutputTimestamp,
  tuning: ClockTuning = defaultTuning
): OutputClock => {
  // A suspended or just-created context reports zeros.
  if (!(reading.contextTime > 0 && reading.performanceTime > 0)) return clock
  const offset = reading.performanceTime - reading.contextTime * 1000
  if (clock.offsetMs === undefined) return { offsetMs: offset, samples: 1, outliers: 0 }
  const deviation = offset - clock.offsetMs
  if (Math.abs(deviation) > tuning.outlierMs) {
    const outliers = clock.outliers + 1
    return outliers >= tuning.resyncAfter ? { offsetMs: offset, samples: 1, outliers: 0 } : { ...clock, outliers }
  }
  const samples = Math.min(clock.samples + 1, tuning.warmup)
  const weight = clock.samples < tuning.warmup ? 1 / samples : tuning.smoothing
  return { offsetMs: clock.offsetMs + deviation * weight, samples, outliers: 0 }
}

/**
 * The AudioContext time of the sample the room hears at `performanceNow`, or
 * `undefined` before the clock has a reading.
 */
export const audibleContextTime = (clock: OutputClock, performanceNow: number): number | undefined =>
  clock.offsetMs === undefined ? undefined : (performanceNow - clock.offsetMs) / 1000

/**
 * The same, for browsers without `getOutputTimestamp()`: the context's own
 * time less the latency it reports.
 */
export const estimatedAudibleContextTime = (currentTime: number, outputLatency: number, baseLatency: number): number =>
  currentTime - Math.max(0, outputLatency) - Math.max(0, baseLatency)

/** Where the song is in context time. */
export type Transport =
  | { readonly _tag: "Stopped" }
  | {
      readonly _tag: "Running"
      /** Context time at which the source starts. */
      readonly startContextTime: number
      /** Second of the song it starts from. */
      readonly startSongSeconds: number
      readonly durationSeconds: number
    }
  | { readonly _tag: "Paused"; readonly songSeconds: number; readonly durationSeconds: number }

export const stopped: Transport = { _tag: "Stopped" }

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

/**
 * The second of the song at context time `contextTime`, or `undefined` when
 * nothing is loaded. Before a scheduled start it holds at the start.
 */
export const songSecondsAt = (transport: Transport, contextTime: number): number | undefined => {
  switch (transport._tag) {
    case "Stopped":
      return undefined
    case "Paused":
      return transport.songSeconds
    case "Running":
      return clamp(
        transport.startSongSeconds + Math.max(0, contextTime - transport.startContextTime),
        0,
        transport.durationSeconds
      )
  }
}

/** Starts the song at `songSeconds`, `leadSeconds` after context time `now`. */
export const startAt = (
  now: number,
  songSeconds: number,
  durationSeconds: number,
  leadSeconds: number
): Extract<Transport, { _tag: "Running" }> => ({
  _tag: "Running",
  startContextTime: now + leadSeconds,
  startSongSeconds: clamp(songSeconds, 0, durationSeconds),
  durationSeconds
})

/** Pauses at the song time scheduled for context time `now`, so resuming repeats and skips nothing. */
export const pauseAt = (transport: Transport, now: number): Transport =>
  transport._tag === "Running"
    ? { _tag: "Paused", songSeconds: songSecondsAt(transport, now) ?? 0, durationSeconds: transport.durationSeconds }
    : transport

/**
 * The song second the room hears at `audibleContextTime`, less the A/V
 * offset calibration: positive when the speakers play later than the system
 * reports (a TV's sound processing adds 40 to 150 ms), so the lyrics wait
 * for the sound.
 */
export const heardSongSeconds = (
  transport: Transport,
  audibleContextTime: number,
  avOffsetMs: number
): number | undefined => {
  const seconds = songSecondsAt(transport, audibleContextTime)
  return seconds === undefined ? undefined : Math.max(0, seconds - avOffsetMs / 1000)
}

/**
 * The second of the song rendered at context time `contextTime` while it
 * plays: `undefined` when nothing is loaded, it is paused, or the time is
 * before its scheduled start or after its end. For placing what the mics
 * hear on the song, where only time the song really played counts.
 */
export const playingSongSecondsAt = (transport: Transport, contextTime: number): number | undefined => {
  if (transport._tag !== "Running" || contextTime < transport.startContextTime) return undefined
  const seconds = transport.startSongSeconds + (contextTime - transport.startContextTime)
  return seconds <= transport.durationSeconds ? seconds : undefined
}

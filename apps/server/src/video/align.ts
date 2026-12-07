import type { VideoSegment } from "@karaoke/api"
import { hannWindow, makeFft } from "../karaoke/fft.ts"

/*
 * Where a music video's sound lines up with the song's. Both are heard
 * (`alignFeatures`) as how much new sound starts in each of a dozen bands
 * each hundredth of a second, and how loud each band is against the last
 * few seconds: a different mix, a louder master or a video's own sound
 * effects barely change either.
 *
 * The song is cut into overlapping windows (12 s, every 5 s). Each window
 * is slid along the whole video (one FFT cross-correlation) and its best
 * few places kept, each scored by normalized correlation. A song's chorus
 * fits each of the video's choruses nearly as well, so the places are
 * chosen across the song together (`chooseOffsets`, a Viterbi pass): one
 * offset is kept for as long as it keeps fitting, and a change of offset (a
 * skit, a cut verse) must be earned by several windows that fit better
 * after it. Windows that keep one offset become a `VideoSegment`.
 *
 * Pure functions over samples, so they are tested on made-up sounds.
 */

/** The sample rate songs are decoded at for lining up. */
export const ALIGN_SAMPLE_RATE = 12_000
/** Envelope frames a second: one each 10 ms. */
export const ENVELOPE_RATE = 100
const HOP = ALIGN_SAMPLE_RATE / ENVELOPE_RATE
const FRAME = 512
const BANDS = 12
const LOWEST_HZ = 60
const HIGHEST_HZ = 5_500

/** A window of the song, slid along the video. */
export const WINDOW_SECONDS = 12
/** How far apart the windows start. */
export const HOP_SECONDS = 5
/** The best places kept for each window. */
const PEAKS = 3
/** Two of a window's places closer than this are one place. */
const PEAK_SPACING_SECONDS = 1
/** A place scoring under this is no fit at all. */
const MIN_SCORE = 0.3
/** What a fit scores above this adds to the evidence for its offset. */
const FIT_BAR = 0.45
/** What changing offset costs: two or three windows' worth of good fits. */
const JUMP_COST = 0.9
/** What starting or stopping a stretch of fits costs. */
const GAP_COST = 0.1
/** Offsets this close are the same offset. */
export const SAME_OFFSET_SECONDS = 0.1
/** A segment's ends move out to the song's ends when they are this close. */
const EDGE_SECONDS = 20
/** The share of the song that must line up for the video to be used. */
export const MIN_COVERAGE = 0.5

/** The frequency each of `count + 1` band edges sits at, spaced evenly in pitch. */
const bandEdges = (count: number): Array<number> =>
  Array.from({ length: count + 1 }, (_, i) => LOWEST_HZ * (HIGHEST_HZ / LOWEST_HZ) ** (i / count))

/** What lining up compares: several channels of one length, `ENVELOPE_RATE` frames a second. */
export type Features = ReadonlyArray<Float32Array>

/** `values` without their slow swell (a moving average over `seconds`), floored at 0 when `floor`. */
const withoutSwell = (values: Float32Array, seconds: number, floor: boolean): Float32Array => {
  const frames = values.length
  const half = Math.max(1, Math.round((seconds * ENVELOPE_RATE) / 2))
  const sums = new Float64Array(frames + 1)
  for (let i = 0; i < frames; i++) sums[i + 1] = (sums[i] ?? 0) + (values[i] ?? 0)
  const out = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    const from = Math.max(0, i - half)
    const to = Math.min(frames, i + half + 1)
    const value = (values[i] ?? 0) - ((sums[to] ?? 0) - (sums[from] ?? 0)) / (to - from)
    out[i] = floor ? Math.max(0, value) : value
  }
  return out
}

/**
 * What lining up hears in `samples` (mono at `ALIGN_SAMPLE_RATE`), each
 * 10 ms: for each of a dozen bands, how much new sound starts in it (the
 * rise in its log energy) and how loud it is against the last few seconds.
 * The onsets fix the timing to a frame; the levels tell a chorus from the
 * same beat in a verse.
 */
export const alignFeatures = (samples: Float32Array): Features => {
  const frames = Math.max(0, Math.floor((samples.length - FRAME) / HOP) + 1)
  const levels = Array.from({ length: BANDS }, () => new Float32Array(frames))
  const rises = Array.from({ length: BANDS }, () => new Float32Array(frames))
  if (frames === 0) return [...rises, ...levels]
  const fft = makeFft(FRAME)
  const window = hannWindow(FRAME)
  const re = new Float64Array(FRAME)
  const im = new Float64Array(FRAME)
  const binHz = ALIGN_SAMPLE_RATE / FRAME
  const edges = bandEdges(BANDS).map((hz) => Math.max(1, Math.round(hz / binHz)))
  for (let f = 0; f < frames; f++) {
    const start = f * HOP
    for (let i = 0; i < FRAME; i++) {
      re[i] = (samples[start + i] ?? 0) * (window[i] ?? 0)
      im[i] = 0
    }
    fft(re, im, false)
    for (let b = 0; b < BANDS; b++) {
      const from = edges[b] ?? 1
      const to = Math.max(from + 1, edges[b + 1] ?? from + 1)
      let energy = 0
      for (let k = from; k < to && k < FRAME / 2; k++) energy += (re[k] ?? 0) ** 2 + (im[k] ?? 0) ** 2
      const level = Math.log1p((1000 * energy) / (to - from))
      const band = levels[b] as Float32Array
      band[f] = level
      if (f > 0) (rises[b] as Float32Array)[f] = Math.max(0, level - (band[f - 1] ?? 0))
    }
  }
  return [
    ...rises.map((rise) => withoutSwell(rise, 0.5, true)),
    ...levels.map((level) => withoutSwell(level, 4, false))
  ]
}

/** One place a window of the song fits the video. */
export interface Fit {
  /** Video seconds = song seconds + `offset`. */
  readonly offset: number
  /** Normalized correlation, up to 1. */
  readonly score: number
}

/** A window of the song, and the places it fits the video best (best first). */
export interface WindowFits {
  /** Song seconds where the window starts and ends. */
  readonly start: number
  readonly end: number
  readonly fits: ReadonlyArray<Fit>
}

const nextPowerOfTwo = (n: number): number => 2 ** Math.ceil(Math.log2(Math.max(2, n)))

/**
 * Each window of `song`, and the places it fits `video` best: the
 * normalized cross-correlation of all their channels together, each
 * channel's correlation worked out with one FFT.
 */
export const windowFits = (song: Features, video: Features): Array<WindowFits> => {
  const length = Math.round(WINDOW_SECONDS * ENVELOPE_RATE)
  const hop = Math.round(HOP_SECONDS * ENVELOPE_RATE)
  const results: Array<WindowFits> = []
  const songLength = song[0]?.length ?? 0
  const videoLength = video[0]?.length ?? 0
  const channels = Math.min(song.length, video.length)
  if (channels === 0 || songLength < length / 2 || videoLength < length / 2) return results
  const size = nextPowerOfTwo(videoLength + length)
  const fft = makeFft(size)
  // Each video channel's transform, once, and running sums of it and its
  // square, for each place's own level.
  const videoSpectra = Array.from({ length: channels }, (_, c) => {
    const re = new Float64Array(size)
    const im = new Float64Array(size)
    re.set(video[c] as Float32Array)
    fft(re, im, false)
    return { re, im }
  })
  const sums = Array.from({ length: channels }, (_, c) => {
    const channel = video[c] as Float32Array
    const sum = new Float64Array(videoLength + 1)
    const square = new Float64Array(videoLength + 1)
    for (let i = 0; i < videoLength; i++) {
      const v = channel[i] ?? 0
      sum[i + 1] = (sum[i] ?? 0) + v
      square[i + 1] = (square[i] ?? 0) + v * v
    }
    return { sum, square }
  })
  const re = new Float64Array(size)
  const im = new Float64Array(size)
  const spacing = Math.round(PEAK_SPACING_SECONDS * ENVELOPE_RATE)
  for (let start = 0; start < songLength; start += hop) {
    const n = Math.min(length, songLength - start)
    // Too little left for a window of its own: the last full one covered it.
    if (n < length / 2 || n > videoLength) break
    const lags = videoLength - n + 1
    const products = new Float64Array(lags)
    const videoPower = new Float64Array(lags)
    let windowPower = 0
    for (let c = 0; c < channels; c++) {
      const channel = song[c] as Float32Array
      let mean = 0
      for (let i = 0; i < n; i++) mean += channel[start + i] ?? 0
      mean /= n
      re.fill(0)
      im.fill(0)
      let power = 0
      for (let i = 0; i < n; i++) {
        const w = (channel[start + i] ?? 0) - mean
        re[i] = w
        power += w * w
      }
      if (power < 1e-9) continue
      const { sum, square } = sums[c] as { sum: Float64Array; square: Float64Array }
      for (let lag = 0; lag < lags; lag++) {
        const total = (sum[lag + n] ?? 0) - (sum[lag] ?? 0)
        const squares = (square[lag + n] ?? 0) - (square[lag] ?? 0)
        videoPower[lag] = (videoPower[lag] ?? 0) + Math.max(0, squares - (total * total) / n)
      }
      windowPower += power
      fft(re, im, false)
      // Correlation: the window's transform, conjugated, times the video's.
      const spectrum = videoSpectra[c] as { re: Float64Array; im: Float64Array }
      for (let k = 0; k < size; k++) {
        const ar = re[k] ?? 0
        const ai = -(im[k] ?? 0)
        const br = spectrum.re[k] ?? 0
        const bi = spectrum.im[k] ?? 0
        re[k] = ar * br - ai * bi
        im[k] = ar * bi + ai * br
      }
      fft(re, im, true)
      for (let lag = 0; lag < lags; lag++) products[lag] = (products[lag] ?? 0) + (re[lag] ?? 0) / size
    }
    const window = { start: start / ENVELOPE_RATE, end: (start + n) / ENVELOPE_RATE }
    if (windowPower < 1e-9) {
      results.push({ ...window, fits: [] })
    } else {
      const scores = new Float64Array(lags)
      const norm = Math.sqrt(windowPower)
      for (let lag = 0; lag < lags; lag++) {
        const power = videoPower[lag] ?? 0
        scores[lag] = power < 1e-9 ? 0 : (products[lag] ?? 0) / (norm * Math.sqrt(power))
      }
      results.push({ ...window, fits: bestPlaces(scores, spacing, start) })
    }
    if (start + n >= songLength) break
  }
  return results
}

/** The `PEAKS` best places in `scores`, at least `spacing` apart, each refined between frames. */
const bestPlaces = (scores: Float64Array, spacing: number, windowStart: number): Array<Fit> => {
  const fits: Array<Fit> = []
  const taken: Array<number> = []
  for (let p = 0; p < PEAKS; p++) {
    let best = -1
    let bestScore = MIN_SCORE
    for (let lag = 0; lag < scores.length; lag++) {
      const score = scores[lag] ?? 0
      if (score <= bestScore) continue
      if (taken.some((at) => Math.abs(at - lag) < spacing)) continue
      best = lag
      bestScore = score
    }
    if (best < 0) break
    taken.push(best)
    // A parabola through the peak and its neighbours finds it between frames.
    const left = scores[best - 1] ?? bestScore
    const right = scores[best + 1] ?? bestScore
    const curve = left - 2 * bestScore + right
    const shift = curve < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (left - right)) / curve)) : 0
    fits.push({ offset: (best + shift - windowStart) / ENVELOPE_RATE, score: Math.min(1, bestScore) })
  }
  return fits
}

/**
 * The fit chosen for each window (null where none is), across the song
 * together: the path through the windows' places that gathers the most
 * evidence, paying `JUMP_COST` to change offset and `GAP_COST` to start or
 * stop a stretch.
 */
export const chooseOffsets = (windows: ReadonlyArray<WindowFits>): Array<Fit | null> => {
  if (windows.length === 0) return []
  // State 0 is "no fit"; state i + 1 is the window's fit i.
  const totals: Array<Array<number>> = []
  const from: Array<Array<number>> = []
  const gain = (fit: Fit) => fit.score - FIT_BAR
  windows.forEach((window, w) => {
    const states = [null, ...window.fits]
    const previous = w === 0 ? null : windows[w - 1]
    const previousStates = previous === null || previous === undefined ? [] : [null, ...previous.fits]
    const row: Array<number> = []
    const back: Array<number> = []
    states.forEach((state) => {
      const own = state === null ? 0 : gain(state)
      if (w === 0) {
        row.push(own - (state === null ? 0 : GAP_COST))
        back.push(-1)
        return
      }
      let best = Number.NEGATIVE_INFINITY
      let bestFrom = 0
      previousStates.forEach((before, j) => {
        const total = totals[w - 1]?.[j] ?? Number.NEGATIVE_INFINITY
        const cost =
          state === null && before === null
            ? 0
            : state === null || before === null
              ? GAP_COST
              : Math.abs(state.offset - before.offset) <= SAME_OFFSET_SECONDS
                ? 0
                : JUMP_COST
        if (total - cost > best) {
          best = total - cost
          bestFrom = j
        }
      })
      row.push(best + own)
      back.push(bestFrom)
    })
    totals.push(row)
    from.push(back)
  })
  // Back from the best last state.
  const last = totals[totals.length - 1] ?? []
  let state = last.indexOf(Math.max(...last))
  const chosen: Array<Fit | null> = new Array(windows.length).fill(null)
  for (let w = windows.length - 1; w >= 0; w--) {
    chosen[w] = state <= 0 ? null : (windows[w]?.fits[state - 1] ?? null)
    state = from[w]?.[state] ?? 0
  }
  return chosen
}

/** A stretch of the song lined up with the video, and how well it fits. */
export interface Stretch extends VideoSegment {
  readonly score: number
}

/**
 * The windows' chosen fits as stretches of one offset each: neighbours
 * with the same offset joined, their offset the score-weighted mean, a
 * stretch of one middling window dropped, the ends moved out to the song's
 * when close, gaps between stretches split down the middle, and every
 * stretch kept within the video.
 */
export const stretchesOf = (
  windows: ReadonlyArray<WindowFits>,
  chosen: ReadonlyArray<Fit | null>,
  songSeconds: number,
  videoSeconds: number
): Array<Stretch> => {
  interface Run {
    start: number
    end: number
    weight: number
    weighted: number
    scores: Array<number>
  }
  const runs: Array<Run> = []
  windows.forEach((window, w) => {
    const fit = chosen[w] ?? null
    if (fit === null) return
    const run = runs.at(-1)
    const joined = w > 0 && chosen[w - 1] != null && run !== undefined
    if (joined && Math.abs(run.weighted / run.weight - fit.offset) <= SAME_OFFSET_SECONDS) {
      run.end = window.end
      run.weight += fit.score
      run.weighted += fit.score * fit.offset
      run.scores.push(fit.score)
    } else {
      runs.push({
        start: window.start,
        end: window.end,
        weight: fit.score,
        weighted: fit.score * fit.offset,
        scores: [fit.score]
      })
    }
  })
  const kept = runs.filter((run) => run.scores.length >= 2 || (run.scores[0] ?? 0) >= 0.7)
  // A video plays forward: a stretch that would send it back (a chorus
  // matched to an earlier one) loses to its neighbour, whichever has less
  // evidence going. A cut verse lowers the offset by no more than the song
  // left unmatched around it.
  const forward: Array<Run> = []
  for (const run of kept) {
    let next: Run | null = run
    while (next !== null && forward.length > 0) {
      const last = forward[forward.length - 1] as Run
      const gap = Math.max(0, next.start - last.end)
      if (next.weighted / next.weight >= last.weighted / last.weight - gap - WINDOW_SECONDS - 0.5) break
      if (last.weight >= next.weight) next = null
      else forward.pop()
    }
    if (next !== null) forward.push(next)
  }
  const stretches = forward.map((run) => ({
    start: run.start,
    end: run.end,
    offset: run.weighted / run.weight,
    score: run.scores.reduce((sum, s) => sum + s, 0) / run.scores.length
  }))
  // Neighbours overlap (windows overlap) or leave a gap: meet in the middle.
  for (let i = 1; i < stretches.length; i++) {
    const before = stretches[i - 1]
    const after = stretches[i]
    if (before === undefined || after === undefined) continue
    if (after.start < before.end || after.start - before.end <= WINDOW_SECONDS) {
      const middle = (before.end + after.start) / 2
      before.end = middle
      after.start = middle
    }
  }
  const first = stretches[0]
  if (first !== undefined && first.start <= EDGE_SECONDS) first.start = 0
  const last = stretches.at(-1)
  if (last !== undefined && songSeconds - last.end <= EDGE_SECONDS) last.end = songSeconds
  const round = (value: number) => Math.round(value * 1000) / 1000
  return stretches
    .map((stretch) => ({
      ...stretch,
      // Within the video: from its start to its end.
      start: round(Math.max(stretch.start, -stretch.offset, 0)),
      end: round(Math.min(stretch.end, videoSeconds - stretch.offset, songSeconds)),
      offset: round(stretch.offset),
      score: Math.round(stretch.score * 100) / 100
    }))
    .filter((stretch) => stretch.end - stretch.start >= 1)
}

/** How a video lines up with a song, or why it doesn't. */
export type Match =
  | {
      readonly _tag: "Lined"
      readonly segments: ReadonlyArray<VideoSegment>
      readonly confidence: number
      readonly coverage: number
    }
  | { readonly _tag: "Unlined"; readonly reason: string; readonly coverage: number }

/** Lines up a video's sound with a song's (both heard by `alignFeatures`). */
export const matchFeatures = (song: Features, video: Features): Match => {
  const songSeconds = (song[0]?.length ?? 0) / ENVELOPE_RATE
  const videoSeconds = (video[0]?.length ?? 0) / ENVELOPE_RATE
  const windows = windowFits(song, video)
  const stretches = stretchesOf(windows, chooseOffsets(windows), songSeconds, videoSeconds)
  const covered = stretches.reduce((sum, s) => sum + (s.end - s.start), 0)
  const coverage = songSeconds > 0 ? Math.min(1, covered / songSeconds) : 0
  if (coverage < MIN_COVERAGE) {
    return {
      _tag: "Unlined",
      reason: `Only ${Math.round(coverage * 100)}% of the song lines up with the video`,
      coverage: Math.round(coverage * 100) / 100
    }
  }
  const confidence = stretches.reduce((sum, s) => sum + (s.end - s.start) * s.score, 0) / songSeconds
  return {
    _tag: "Lined",
    segments: stretches.map(({ start, end, offset }) => ({ start, end, offset })),
    confidence: Math.round(Math.min(1, Math.max(0, confidence)) * 100) / 100,
    coverage: Math.round(coverage * 100) / 100
  }
}

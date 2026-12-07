/*
 * A song's shape for the TV's show: its bars, its sections (intro, verse,
 * build, chorus, bridge, break, outro) and its big moments (the drops into
 * a chorus, the last chorus, the stops where the band cuts out), worked out
 * from its beats, its stems' energy and its lyrics. Pure, so the guesses are
 * tested on made-up songs.
 *
 * - Bars run from downbeat to downbeat (every fourth beat without
 *   downbeats, every two seconds without beats), stretched to the song's
 *   ends at the usual bar length.
 * - Sections change where the bars' energy and singing change the most
 *   (two bars against the two before), preferring the phrase grid (every
 *   fourth bar) and keeping sections at least four bars long.
 * - A chorus is where the lyrics repeat (lines that come back, next to
 *   other lines that come back) and, of the blocks of lines that repeat,
 *   the loudest (a song may sing its verse twice too); without lyrics,
 *   where the song is at its loudest for a while. An unsung stretch in the
 *   middle with the band playing is an instrumental.
 */

export type SectionKind = "Intro" | "Verse" | "Build" | "Chorus" | "Bridge" | "Break" | "Instrumental" | "Outro"
export type MomentKind = "Drop" | "Stop" | "Finale"

export interface Section {
  readonly start: number
  readonly end: number
  readonly kind: SectionKind
  /** 0 to 1: how big this section is against the rest of the song. */
  readonly energy: number
}

export interface Moment {
  readonly at: number
  readonly kind: MomentKind
  /** 0 to 1. */
  readonly strength: number
}

export interface Span {
  readonly start: number
  readonly end: number
}

export interface SungLine extends Span {
  readonly text: string
}

/** The envelopes the shape is read from, `rate` frames a second, each 0 to 1. */
export interface ShapeEnvelopes {
  readonly rate: number
  readonly mix: ArrayLike<number>
  readonly drums: ArrayLike<number>
  readonly bass: ArrayLike<number>
  readonly vocals: ArrayLike<number>
}

export interface ShapeInput {
  readonly duration: number
  readonly beats: ReadonlyArray<number>
  readonly downbeats: ReadonlyArray<number>
  readonly envelopes: ShapeEnvelopes
  readonly lines: ReadonlyArray<SungLine>
  /** The song's title, which its chorus most often sings. */
  readonly title?: string | undefined
}

export interface Shape {
  /** Beats a minute, 0 when the song has no steady beat. */
  readonly tempo: number
  readonly bars: ReadonlyArray<Span>
  readonly sections: ReadonlyArray<Section>
  readonly moments: ReadonlyArray<Moment>
}

const median = (values: ReadonlyArray<number>): number => {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}

const mean = (values: ReadonlyArray<number>): number =>
  values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length

const clamp01 = (value: number) => Math.min(1, Math.max(0, value))

const gaps = (times: ReadonlyArray<number>): Array<number> => times.slice(1).map((time, i) => time - (times[i] ?? time))

/** Beats a minute: the median gap between beats. */
export const tempoOf = (beats: ReadonlyArray<number>): number => {
  const gap = median(gaps(beats))
  return beats.length >= 4 && gap > 0 ? 60 / gap : 0
}

/** The bars, end to end from 0 to `duration`. */
export const barsOf = (
  duration: number,
  beats: ReadonlyArray<number>,
  downbeats: ReadonlyArray<number>
): Array<Span> => {
  let points: Array<number>
  if (downbeats.length >= 4) points = [...downbeats]
  else if (beats.length >= 8) points = beats.filter((_, i) => i % 4 === 0)
  else points = []
  points = points.filter((time) => time >= 0 && time < duration)
  const length = median(gaps(points)) > 0.5 ? median(gaps(points)) : 2
  if (points.length === 0) points = [0]
  // Out to the ends at the usual length; a sliver at either end joins its neighbour.
  const first = points[0] ?? 0
  for (let time = first - length; time > length * 0.3; time -= length) points.unshift(time)
  if ((points[0] ?? 0) > 0) points.unshift(0)
  else points[0] = 0
  if ((points[1] ?? duration) < length * 0.3 && points.length > 2) points.splice(1, 1)
  const last = points.at(-1) ?? 0
  for (let time = last + length; time < duration - length * 0.3; time += length) points.push(time)
  const bars: Array<Span> = []
  for (let i = 0; i < points.length; i++) {
    const start = points[i] ?? 0
    const end = i + 1 < points.length ? (points[i + 1] ?? duration) : duration
    if (end > start) bars.push({ start, end })
  }
  return bars
}

const average = (values: ArrayLike<number>, rate: number, span: Span): number => {
  const from = Math.max(0, Math.floor(span.start * rate))
  const to = Math.min(values.length, Math.max(from + 1, Math.ceil(span.end * rate)))
  let sum = 0
  for (let i = from; i < to; i++) sum += values[i] ?? 0
  return to > from ? sum / (to - from) : 0
}

/** Sounds rather than words, which singers vary freely between choruses. */
const FILLERS = new Set([
  "oh",
  "ooh",
  "woah",
  "whoa",
  "wo",
  "ah",
  "aah",
  "yeah",
  "yeh",
  "hey",
  "mmm",
  "mm",
  "la",
  "na",
  "uh",
  "huh",
  "eh",
  "ha"
])

/** A line's words, lower case, without punctuation, asides in brackets or fillers. */
export const wordsOf = (text: string): Array<string> =>
  text
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/gu, " ")
    .replace(/[^\p{L}\p{N}\s']/gu, " ")
    .split(/\s+/u)
    .map((word) => word.replace(/^'+|'+$/gu, ""))
    .filter((word) => word !== "" && !FILLERS.has(word.replace(/-/gu, "")))

const similar = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean => {
  if (a.length === 0 || b.length === 0) return false
  const setA = new Set(a)
  const setB = new Set(b)
  let common = 0
  for (const word of setA) if (setB.has(word)) common++
  return common / (setA.size + setB.size - common) >= 0.6
}

/**
 * Which lines are the same line sung again, as a group number a line
 * (`-1` for a line sung once): the same words, give or take a few, once
 * fillers and asides are dropped.
 */
export const lineGroups = (lines: ReadonlyArray<SungLine>): Array<number> => {
  const words = lines.map((line) => wordsOf(line.text))
  const group = lines.map(() => -1)
  let next = 0
  for (let i = 0; i < lines.length; i++) {
    for (let j = 0; j < i; j++) {
      if (similar(words[i] ?? [], words[j] ?? [])) {
        if ((group[j] ?? -1) < 0) group[j] = next++
        group[i] = group[j] ?? -1
        break
      }
    }
  }
  return group
}

/**
 * Each line's chorus likeness: 1 for a line that comes back elsewhere in
 * the song with a neighbour that comes back too, else 0.
 */
export const repeatedLines = (lines: ReadonlyArray<SungLine>): Array<number> => {
  const groups = lineGroups(lines)
  const repeats = groups.map((group) => group >= 0)
  return repeats.map((isRepeat, i) => (isRepeat && (repeats[i - 1] === true || repeats[i + 1] === true) ? 1 : 0))
}

const overlap = (a: Span, b: Span) => Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start))

interface BarFeatures {
  readonly mix: number
  readonly drums: number
  readonly bass: number
  readonly vocals: number
  /** How much of the bar is sung (by the lyrics). */
  readonly sung: number
}

const barFeatures = (bars: ReadonlyArray<Span>, input: ShapeInput): Array<BarFeatures> => {
  const { envelopes, lines } = input
  return bars.map((bar) => {
    const length = bar.end - bar.start
    let sung = 0
    for (const line of lines) sung += overlap(bar, line)
    return {
      mix: average(envelopes.mix, envelopes.rate, bar),
      drums: average(envelopes.drums, envelopes.rate, bar),
      bass: average(envelopes.bass, envelopes.rate, bar),
      vocals: average(envelopes.vocals, envelopes.rate, bar),
      sung: clamp01(sung / length)
    }
  })
}

const vectorOf = (f: BarFeatures): Array<number> => [f.mix * 1.5, f.drums, f.bass, f.vocals, f.sung * 0.7]

/** How much the song changes at the start of each bar: the two bars after against the two before. */
export const noveltyOf = (features: ReadonlyArray<BarFeatures>): Array<number> =>
  features.map((_, i) => {
    if (i < 1 || i >= features.length) return 0
    const before = features.slice(Math.max(0, i - 2), i).map(vectorOf)
    const after = features.slice(i, i + 2).map(vectorOf)
    if (before.length === 0 || after.length === 0) return 0
    const dims = before[0]?.length ?? 0
    let distance = 0
    for (let d = 0; d < dims; d++) {
      distance += Math.abs(mean(after.map((v) => v[d] ?? 0)) - mean(before.map((v) => v[d] ?? 0)))
    }
    return distance
  })

/** The phrase grid's offset: the bar (of four) where changes land most. */
const phraseOffset = (novelty: ReadonlyArray<number>): number => {
  let best = 0
  let bestScore = -1
  for (let offset = 0; offset < 4; offset++) {
    const score = novelty.reduce((sum, value, i) => (i % 4 === offset ? sum + value : sum), 0)
    if (score > bestScore) {
      best = offset
      bestScore = score
    }
  }
  return best
}

const MIN_BARS = 4

/**
 * The bars where sections start: 0, every bar in `forced`, and the biggest
 * changes elsewhere, at least `MIN_BARS` from the others and never inside
 * a `locked` run.
 */
export const boundariesOf = (
  features: ReadonlyArray<BarFeatures>,
  forced: ReadonlyArray<number> = [],
  locked: ReadonlyArray<boolean> = []
): Array<number> => {
  const count = features.length
  const chosen: Array<number> = [...new Set([0, ...forced.filter((bar) => bar > 0 && bar < count)])]
  if (count <= MIN_BARS) return [0]
  const novelty = noveltyOf(features)
  const offset = phraseOffset(novelty)
  const scored = novelty.map((value, i) => ({ bar: i, score: value * (i % 4 === offset ? 1.5 : 1) }))
  const values = scored.slice(1).map((s) => s.score)
  const threshold = mean(values) + 0.35 * Math.sqrt(mean(values.map((v) => (v - mean(values)) ** 2)))
  const most = Math.ceil(count / 6) + 1 + chosen.length
  for (const { bar, score } of [...scored.slice(1)].sort((a, b) => b.score - a.score)) {
    if (chosen.length > most || score < threshold) break
    // Never inside a locked run (a chorus), whose own edges are forced.
    if (locked[bar] === true && locked[bar - 1] === true) continue
    // The first and last sections may be short (an intro, a tag); the rest are four bars or more.
    const tooClose = chosen.some((other) => Math.abs(other - bar) < MIN_BARS && other !== 0)
    const nearStart = bar < 2
    const nearEnd = count - bar < 2
    if (!tooClose && !nearStart && !nearEnd && !(bar < MIN_BARS && bar % 4 !== offset)) chosen.push(bar)
  }
  return chosen.sort((a, b) => a - b)
}

interface Segment {
  readonly first: number
  readonly last: number
  readonly mix: number
  readonly drums: number
  readonly sung: number
  /** Most of it is sung in chorus lines. */
  readonly chorus: boolean
}

const segmentsOf = (
  boundaries: ReadonlyArray<number>,
  features: ReadonlyArray<BarFeatures>,
  chorusBars: ReadonlyArray<boolean>
): Array<Segment> =>
  boundaries.map((first, i) => {
    const last = (boundaries[i + 1] ?? features.length) - 1
    const slice = features.slice(first, last + 1)
    const inChorus = chorusBars.slice(first, last + 1).filter(Boolean).length
    return {
      first,
      last,
      mix: mean(slice.map((f) => f.mix)),
      drums: mean(slice.map((f) => f.drums)),
      sung: mean(slice.map((f) => Math.max(f.sung, f.vocals > 0.25 ? 0.5 : 0))),
      chorus: inChorus * 2 > last - first + 1
    }
  })

/**
 * Runs of lines where each next one starts within `gap` seconds of the
 * last one's end (a line lasting `shortest` at least: a line's timing may
 * end at its last word's first syllable).
 */
const runsOf = (
  lines: ReadonlyArray<SungLine>,
  indices: ReadonlyArray<number>,
  gap: number,
  shortest: number
): Array<Array<number>> => {
  const runs: Array<Array<number>> = []
  for (const i of indices) {
    const run = runs.at(-1)
    const previous = run === undefined ? undefined : lines[run.at(-1) ?? -1]
    const line = lines[i]
    if (line === undefined) continue
    const end = previous === undefined ? 0 : Math.max(previous.end, previous.start + shortest)
    if (run !== undefined && previous !== undefined && line.start - end < gap) run.push(i)
    else runs.push([i])
  }
  return runs
}

/** Whether a line sings the title: most of the title's words. */
const singsTitle = (line: SungLine, title: ReadonlyArray<string>): boolean => {
  if (title.length === 0) return false
  const words = new Set(wordsOf(line.text))
  return title.filter((word) => words.has(word)).length >= Math.max(1, Math.ceil(title.length * 0.75))
}

/**
 * The line groups of the chorus. Most choruses sing the song's title: the
 * runs of repeated lines with a title line in them, less any lines at
 * either end sung less often than the chorus's own (a pre-chorus, a verse
 * straight after). Failing that,
 * the repeated lines the song is loudest under (a song may sing its verse
 * twice too), a little more for lines that come back most.
 */
const chorusGroupsOf = (
  lines: ReadonlyArray<SungLine>,
  groups: ReadonlyArray<number>,
  title: string | undefined,
  barLength: number,
  mix: ArrayLike<number>,
  rate: number
): Set<number> => {
  const counts = new Map<number, number>()
  for (const group of groups) if (group >= 0) counts.set(group, (counts.get(group) ?? 0) + 1)
  const countOf = (i: number) => counts.get(groups[i] ?? -1) ?? 0
  const titleWords = title === undefined ? [] : [...new Set(wordsOf(title))]
  const repeated = lines.flatMap((_, i) => ((groups[i] ?? -1) >= 0 ? [i] : []))
  const fromTitle = new Set<number>()
  for (const run of runsOf(lines, repeated, 2 * barLength, 1.5 * barLength)) {
    const titled = run.filter((i) => {
      const line = lines[i]
      return line !== undefined && singsTitle(line, titleWords)
    })
    if (titled.length === 0) continue
    const most = Math.max(...titled.map(countOf))
    const often = (i: number) => countOf(i) >= most / 2
    const from = run.findIndex(often)
    const to = run.findLastIndex(often)
    for (const i of run.slice(Math.max(0, from), to + 1)) fromTitle.add(groups[i] ?? -1)
  }
  if (fromTitle.size > 0) return fromTitle

  const energies = new Map<number, number>()
  repeated.forEach((i) => {
    const line = lines[i]
    const group = groups[i] ?? -1
    if (line !== undefined) energies.set(group, (energies.get(group) ?? 0) + average(mix, rate, line))
  })
  const scores = [...energies].map(([group, energy]) => {
    const count = counts.get(group) ?? 1
    return { group, score: energy / count + 0.04 * Math.min(count, 4) }
  })
  const best = Math.max(...scores.map((s) => s.score))
  return new Set(scores.filter((s) => s.score >= best - 0.08).map((s) => s.group))
}

/**
 * The bars of the chorus, from the lyrics (`chorusGroupsOf`): each run of
 * chorus lines, from the downbeat nearest its first word to the end of the
 * bar of its last. Gaps of two bars or so between them are chorus too.
 */
export const chorusBarsOf = (
  bars: ReadonlyArray<Span>,
  lines: ReadonlyArray<SungLine>,
  mix: ArrayLike<number>,
  rate: number,
  title?: string
): Array<boolean> => {
  const marks = bars.map(() => false)
  if (bars.length === 0) return marks
  const groups = lineGroups(lines)
  const barLength = median(bars.map((bar) => bar.end - bar.start))
  const chorus = chorusGroupsOf(lines, groups, title, barLength, mix, rate)
  const chorusLines = lines.flatMap((_, i) => (chorus.has(groups[i] ?? -1) ? [i] : []))
  for (const run of runsOf(lines, chorusLines, 3 * barLength, 1.5 * barLength)) {
    const start = lines[run[0] ?? -1]?.start ?? 0
    const end = lines[run.at(-1) ?? -1]?.end ?? 0
    // A run of one short line is a hook, not a chorus.
    if (end - start < 1.5 * barLength) continue
    let first = 0
    bars.forEach((bar, b) => {
      if (Math.abs(bar.start - start) < Math.abs((bars[first]?.start ?? 0) - start)) first = b
    })
    const lastBar = bars.findIndex((bar) => bar.start <= end - 0.1 && end - 0.1 < bar.end)
    for (let b = first; b <= (lastBar < 0 ? bars.length - 1 : lastBar); b++) marks[b] = true
  }
  // Join choruses a bar or two apart.
  for (let b = 1; b < marks.length; b++) {
    if (marks[b] || !marks[b - 1]) continue
    let next = b
    while (next < marks.length && !marks[next]) next++
    const gap = (bars[next]?.start ?? Number.POSITIVE_INFINITY) - (bars[b]?.start ?? 0)
    if (next < marks.length && gap <= 2.5 * barLength) for (let k = b; k < next; k++) marks[k] = true
  }
  return marks
}

/** Each segment's kind: chorus by its lyrics when they say, else by loudness. */
export const labelsOf = (segments: ReadonlyArray<Segment>, hasLyrics: boolean): Array<SectionKind> => {
  const energies = segments.map((s) => s.mix)
  const loud = [...energies].sort((a, b) => a - b)[Math.floor(energies.length * 0.65)] ?? 1
  const songMix = mean(energies)
  const drumsTypical = median(segments.map((s) => s.drums))
  const anyLyricChorus = segments.some((s) => s.chorus)
  const kinds: Array<SectionKind> = segments.map((s, i) => {
    const bars = s.last - s.first + 1
    if (anyLyricChorus ? s.chorus : s.mix >= loud && s.mix >= songMix * 1.08 && bars >= MIN_BARS) {
      return "Chorus"
    }
    if (drumsTypical > 0.15 && s.drums < 0.35 * drumsTypical) return "Break"
    // The band playing with nobody singing, between sung parts.
    if (hasLyrics && s.sung < 0.15 && i > 0 && i < segments.length - 1) return "Instrumental"
    return "Verse"
  })
  // Unsung ends are the intro and outro.
  if (kinds.length > 1 && kinds[0] !== "Chorus" && (segments[0]?.sung ?? 1) < 0.2) kinds[0] = "Intro"
  const lastIndex = kinds.length - 1
  if (lastIndex > 0 && kinds[lastIndex] !== "Chorus" && (segments[lastIndex]?.sung ?? 1) < 0.2) {
    kinds[lastIndex] = "Outro"
  }
  // Sung after the last chorus as hard as the choruses: a closing refrain.
  const chorusMix = mean(segments.filter((_, i) => kinds[i] === "Chorus").map((s) => s.mix))
  const lastChorusAt = kinds.lastIndexOf("Chorus")
  if (lastChorusAt >= 0) {
    for (let i = lastChorusAt + 1; i < kinds.length; i++) {
      const segment = segments[i]
      if (kinds[i] === "Verse" && segment !== undefined && segment.mix >= chorusMix && segment.sung >= 0.3) {
        kinds[i] = "Chorus"
      }
    }
  }
  // A short stretch from a verse into a chorus is its build.
  for (let i = 1; i < kinds.length - 1; i++) {
    const segment = segments[i]
    if (segment === undefined) continue
    const bars = segment.last - segment.first + 1
    if (kinds[i] === "Verse" && kinds[i + 1] === "Chorus" && kinds[i - 1] !== "Chorus" && bars <= 8) {
      kinds[i] = "Build"
    }
  }
  // After two choruses, what comes between them and the last is the bridge.
  // Each chorus's first segment: a chorus may span several.
  const choruses = kinds.flatMap((kind, i) => (kind === "Chorus" && kinds[i - 1] !== "Chorus" ? [i] : []))
  if (choruses.length >= 3) {
    const second = choruses[1] ?? 0
    const lastChorus = choruses.at(-1) ?? 0
    for (let i = second + 1; i < lastChorus; i++) {
      if (kinds[i] === "Verse") kinds[i] = "Bridge"
    }
  }
  return kinds
}

/** A stretch where the band cuts out after playing hard: the breath before a drop. */
export const stopsOf = (mix: ArrayLike<number>, rate: number): Array<Moment> => {
  const stops: Array<Moment> = []
  const before = Math.round(rate)
  const after = Math.round(rate * 0.25)
  let lastAt = Number.NEGATIVE_INFINITY
  for (let i = before; i + after < mix.length; i++) {
    // Only where it falls: the frame before is still loud.
    if ((mix[i - 1] ?? 0) < 0.3) continue
    let loud = 0
    for (let k = i - before; k < i; k++) loud += mix[k] ?? 0
    loud /= before
    let quiet = 0
    for (let k = i; k < i + after; k++) quiet += mix[k] ?? 0
    quiet /= after
    const at = i / rate
    if (loud >= 0.4 && quiet < 0.1 && at - lastAt > 2) {
      stops.push({ at, kind: "Stop", strength: clamp01(loud) })
      lastAt = at
    }
  }
  return stops
}

/** Joins neighbouring sections of the same kind (a chorus sung twice is one long chorus). */
const merged = (sections: ReadonlyArray<Section>): Array<Section> => {
  const out: Array<Section> = []
  for (const section of sections) {
    const last = out.at(-1)
    if (last !== undefined && last.kind === section.kind) {
      const lastLength = last.end - last.start
      const length = section.end - section.start
      out[out.length - 1] = {
        start: last.start,
        end: section.end,
        kind: last.kind,
        energy: (last.energy * lastLength + section.energy * length) / (lastLength + length)
      }
    } else out.push(section)
  }
  return out
}

/** The song's tempo, bars, sections and big moments. */
export const shapeOf = (input: ShapeInput): Shape => {
  const bars = barsOf(input.duration, input.beats, input.downbeats)
  const features = barFeatures(bars, input)
  const chorusBars = chorusBarsOf(bars, input.lines, input.envelopes.mix, input.envelopes.rate, input.title)
  const edges = chorusBars.flatMap((isChorus, b) => (b > 0 && isChorus !== chorusBars[b - 1] ? [b] : []))
  const segments = segmentsOf(boundariesOf(features, edges, chorusBars), features, chorusBars)
  const kinds = labelsOf(segments, input.lines.length > 0)
  const top = Math.max(1e-6, ...segments.map((s) => s.mix))
  const ranks = segments.map((s) => segments.filter((other) => other.mix < s.mix).length)
  const sections = merged(
    segments.map((segment, i) => ({
      start: bars[segment.first]?.start ?? 0,
      end: bars[segment.last]?.end ?? input.duration,
      kind: kinds[i] ?? "Verse",
      energy: clamp01(
        0.5 * (segment.mix / top) + 0.5 * (segments.length > 1 ? (ranks[i] ?? 0) / (segments.length - 1) : 1)
      )
    }))
  )

  const moments: Array<Moment> = []
  const { mix, rate } = input.envelopes
  const choruses = sections.filter((section) => section.kind === "Chorus")
  sections.forEach((section, i) => {
    if (i === 0) return
    const leadIn = average(mix, rate, { start: Math.max(0, section.start - 3), end: section.start })
    const landing = average(mix, rate, { start: section.start, end: Math.min(section.end, section.start + 3) })
    const jump = landing - leadIn
    if (section.kind === "Chorus" || jump > 0.18) {
      moments.push({ at: section.start, kind: "Drop", strength: clamp01(0.45 + jump * 1.5 + section.energy * 0.3) })
    }
  })
  const lastChorus = choruses.at(-1)
  if (choruses.length >= 2 && lastChorus !== undefined) {
    moments.push({ at: lastChorus.start, kind: "Finale", strength: 1 })
  }
  moments.push(...stopsOf(mix, rate))
  moments.sort((a, b) => a.at - b.at)

  return { tempo: tempoOf(input.beats), bars, sections, moments }
}

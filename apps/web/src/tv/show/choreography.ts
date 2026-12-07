import type { ShowSectionKind } from "@karaoke/api"
import type { SceneName } from "../visuals/scenes.ts"
import { seedValue } from "../visuals/scenes.ts"
import { type Cues, envelopeAt, keyAt, lastAtOrBefore, phaseAt, pulseAt, sectionIndexAt } from "./cues.ts"

/*
 * What the picture does at each moment of a song, worked out from its cues
 * (`cues.ts`) alone, so any frame can be drawn from any time: seeking,
 * pausing and restarting all just work.
 *
 * The song's sections pick the scenes (`planOf`): something calm for the
 * intro and verses, a run of stars rushing in through each build, a hero
 * scene for the choruses (another, bigger, for the last), the cover turned
 * kaleidoscope while the band plays alone. A chorus that lands on a drop
 * cuts in on its downbeat with a flash, a shockwave and a burst of sparks;
 * other changes fade over a bar.
 *
 * Between those, `frameAt` reads the moment: how hard the song is going
 * (`intensity`), the climb into a drop (`tension`) and the blow-out after
 * it (`impact`), the drums' hits as pulses, the stems' energy, the beat and
 * the bar, and the harmony's color. Flashes are worked out ahead, never
 * more than three a second (WCAG 2.3.1), and never full white.
 */

/** The scenes for quiet parts, and for the songs without a show. */
export const CALM_SCENES: ReadonlyArray<SceneName> = ["silk", "aurora", "liquid"]
/** The scenes for choruses: the song at full tilt. */
export const HERO_SCENES: ReadonlyArray<SceneName> = ["tunnel", "lasers", "grid"]

/** How a section comes in: cut on its downbeat (a drop), or a fade over a bar. */
export type Entrance = "Cut" | "Fade"

export interface PlannedSection {
  readonly start: number
  readonly end: number
  readonly kind: ShowSectionKind
  /** How big the section is against the rest of the song, 0 to 1. */
  readonly energy: number
  readonly scene: SceneName
  readonly entrance: Entrance
  /** The last chorus: everything at its most. */
  readonly finale: boolean
}

const pick = <A>(options: ReadonlyArray<A>, seed: string, salt: string): A => {
  const i = Math.floor(seedValue(`${salt}:${seed}`) * options.length) % options.length
  // Options are never empty here.
  return options[i] as A
}

/** Seconds a moment may be off a section's start and still be its entrance. */
const ON_THE_DOWNBEAT = 0.35

/** The song's scenes, a section at a time; the same every time for one `seed`. */
export const planOf = (cues: Cues, seed: string): Array<PlannedSection> => {
  const calm = pick(CALM_SCENES, seed, "calm")
  const quiet = pick(
    CALM_SCENES.filter((scene) => scene !== calm),
    seed,
    "quiet"
  )
  const hero = pick(HERO_SCENES, seed, "hero")
  const finaleHero = pick(
    HERO_SCENES.filter((scene) => scene !== hero),
    seed,
    "finale"
  )
  const finaleAt = cues.moments.find((moment) => moment.kind === "Finale")?.at
  const sceneOf = (kind: ShowSectionKind, finale: boolean): SceneName => {
    switch (kind) {
      case "Chorus":
        return finale ? finaleHero : hero
      case "Build":
        return "warp"
      case "Instrumental":
        return "kaleido"
      case "Bridge":
      case "Break":
        return quiet
      case "Intro":
      case "Verse":
      case "Outro":
        return calm
    }
  }
  return cues.sections.map((section) => {
    const finale = finaleAt !== undefined && section.kind === "Chorus" && section.start >= finaleAt - ON_THE_DOWNBEAT
    const dropped = cues.moments.some(
      (moment) =>
        (moment.kind === "Drop" || moment.kind === "Finale") && Math.abs(moment.at - section.start) < ON_THE_DOWNBEAT
    )
    return {
      start: section.start,
      end: section.end,
      kind: section.kind,
      energy: section.energy,
      scene: sceneOf(section.kind, finale),
      entrance: dropped ? "Cut" : "Fade",
      finale
    }
  })
}

export interface Flash {
  readonly at: number
  readonly strength: number
}

/** Flashes may come at most this often: three a second. */
export const MIN_FLASH_GAP = 1 / 3 + 0.01
/** The brightest a flash adds, against the picture's own 0 to 1. */
export const MAX_FLASH = 0.7

/**
 * When the picture flashes: every drop, and the snare's hardest hits in the
 * loud sections. A drop always flashes, and takes out any snare flash
 * crowding it; after that, the earlier of two too close wins.
 */
export const flashesOf = (cues: Cues, plan: ReadonlyArray<PlannedSection>): Array<Flash> => {
  const drops: Array<Flash> = cues.moments
    .filter((moment) => moment.kind === "Drop" || moment.kind === "Finale")
    .map((moment) => ({ at: moment.at, strength: moment.kind === "Finale" ? 1 : 0.6 + 0.4 * moment.strength }))
  const loud = (t: number) => {
    const section = plan.find((s) => s.start <= t && t < s.end)
    return section !== undefined && (section.kind === "Chorus" || section.kind === "Instrumental")
  }
  const snares: Array<Flash> = []
  const { times, strengths } = cues.hits.Snare
  for (let i = 0; i < times.length; i++) {
    const at = times[i] ?? 0
    const strength = strengths[i] ?? 0
    if (strength >= 0.6 && loud(at)) snares.push({ at, strength: 0.35 * strength })
  }
  const kept: Array<Flash> = []
  const all = [
    ...drops.map((flash) => ({ ...flash, drop: true })),
    ...snares.map((flash) => ({ ...flash, drop: false }))
  ]
  // Drops first, so snares fit round them.
  for (const flash of all) {
    if (kept.some((other) => Math.abs(other.at - flash.at) < MIN_FLASH_GAP)) continue
    kept.push({ at: flash.at, strength: Math.min(1, flash.strength) })
  }
  return kept.sort((a, b) => a.at - b.at)
}

/** Everything about a song worked out once, before its first frame. */
export interface Choreography {
  readonly cues: Cues
  readonly plan: ReadonlyArray<PlannedSection>
  readonly flashes: ReadonlyArray<Flash>
  readonly flashTimes: Float64Array
  /** When drops land, and how hard. */
  readonly drops: ReadonlyArray<Flash>
  readonly dropTimes: Float64Array
  readonly stops: Float64Array
}

export const choreographyOf = (cues: Cues, seed: string): Choreography => {
  const plan = planOf(cues, seed)
  const flashes = flashesOf(cues, plan)
  // A drop and the finale on one downbeat land once, as hard as the harder.
  const drops: Array<Flash> = []
  for (const moment of cues.moments) {
    if (moment.kind !== "Drop" && moment.kind !== "Finale") continue
    const strength = moment.kind === "Finale" ? 1 : moment.strength
    const last = drops.at(-1)
    if (last !== undefined && moment.at - last.at < 0.05)
      drops[drops.length - 1] = { at: last.at, strength: Math.max(last.strength, strength) }
    else drops.push({ at: moment.at, strength })
  }
  return {
    cues,
    plan,
    flashes,
    flashTimes: Float64Array.from(flashes, (flash) => flash.at),
    drops,
    dropTimes: Float64Array.from(drops, (drop) => drop.at),
    stops: Float64Array.from(
      cues.moments.filter((moment) => moment.kind === "Stop"),
      (moment) => moment.at
    )
  }
}

/** A burst of sparks: how long ago it went off, how big, and its own seed. */
export interface Burst {
  readonly age: number
  readonly strength: number
  readonly seed: number
}

export interface Frame {
  readonly scene: SceneName
  /** The scene fading out under it, while `fade` runs 0 to 1; null when there is none. */
  readonly previous: SceneName | null
  readonly fade: number
  readonly kind: ShowSectionKind | null
  /** How hard the picture goes, 0 (barely moving) to 1 (everything). */
  readonly intensity: number
  /** The climb into a drop: 0, rising to 1 on its downbeat. */
  readonly tension: number
  /** The blow-out after a drop: 1 on its downbeat, dying away. */
  readonly impact: number
  /** How dark the picture goes while the band stops, 0 to 1. */
  readonly blackout: number
  readonly kick: number
  readonly snare: number
  readonly hat: number
  readonly mix: number
  readonly drums: number
  readonly bass: number
  readonly other: number
  readonly vocals: number
  readonly brightness: number
  /** How far into the beat and the bar, each 0 to 1, and the beat's count from the start. */
  readonly beat: number
  readonly bar: number
  readonly beatIndex: number
  /** What a flash adds to the picture now, 0 to `MAX_FLASH`. */
  readonly flash: number
  /** The last drop's shockwave: seconds since, and how hard (0 once it has gone). */
  readonly shockAge: number
  readonly shock: number
  readonly bursts: ReadonlyArray<Burst>
  /** The harmony's hue (0 to 1, round the circle of fifths) and how sure it is. */
  readonly keyHue: number
  readonly keyStrength: number
  /** How fast the scenes' own clocks run, about 0.3 (still) to 3 (racing). */
  readonly speed: number
}

/** A frame of nothing in particular, for a song without a show or no song at all. */
export const quietFrame = (scene: SceneName): Frame => ({
  scene,
  previous: null,
  fade: 1,
  kind: null,
  intensity: 0.3,
  tension: 0,
  impact: 0,
  blackout: 0,
  kick: 0,
  snare: 0,
  hat: 0,
  mix: 0.3,
  drums: 0,
  bass: 0.3,
  other: 0.3,
  vocals: 0,
  brightness: 0.5,
  beat: 0,
  bar: 0,
  beatIndex: 0,
  flash: 0,
  shockAge: 10,
  shock: 0,
  bursts: [],
  keyHue: 0,
  keyStrength: 0,
  speed: 0.6
})

/** How hard each kind of section goes, before its own energy. */
const BASE_INTENSITY: Readonly<Record<ShowSectionKind, number>> = {
  Intro: 0.22,
  Verse: 0.42,
  Build: 0.55,
  Chorus: 0.88,
  Bridge: 0.45,
  Break: 0.25,
  Instrumental: 0.65,
  Outro: 0.3
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value))
const smoothstep = (from: number, to: number, x: number) => {
  const k = clamp01((x - from) / (to - from))
  return k * k * (3 - 2 * k)
}

/** Seconds the impact of a drop takes to fall to a third. */
const IMPACT_SECONDS = 1.8
/** Seconds a flash takes to fall to a third. */
const FLASH_SECONDS = 0.09
/** The longest a scene fades in over, whatever the tempo. */
const MAX_FADE_SECONDS = 2.5
/** Bursts older than this have burned out. */
export const BURST_SECONDS = 2.6
export const MAX_BURSTS = 4

/** The frame at `t` seconds into the song. */
export const frameAt = (choreography: Choreography, t: number): Frame => {
  const { cues, plan } = choreography
  const index = sectionIndexAt(cues, t)
  const section = plan[index]
  if (section === undefined) return quietFrame("silk")
  const next = plan[index + 1]
  const barSeconds = cues.beatSeconds * 4

  // The scene, and the one before it while this one fades in.
  const fadeSeconds = Math.min(MAX_FADE_SECONDS, barSeconds)
  const previousSection = plan[index - 1]
  const sinceStart = t - section.start
  const fading =
    section.entrance === "Fade" &&
    previousSection !== undefined &&
    previousSection.scene !== section.scene &&
    sinceStart < fadeSeconds
  const fade = fading ? smoothstep(0, fadeSeconds, sinceStart) : 1

  // The climb into a drop: the last four bars before it, steepest at the end.
  const dropIndex = lastAtOrBefore(choreography.dropTimes, t)
  const upcoming = choreography.drops[dropIndex + 1]
  const climb = Math.max(barSeconds * 4, 4)
  const tension = upcoming === undefined ? 0 : clamp01(1 - (upcoming.at - t) / climb) ** 2.2 * upcoming.strength
  const landed = choreography.drops[dropIndex]
  const sinceDrop = landed === undefined ? Number.POSITIVE_INFINITY : t - landed.at
  const impact = landed === undefined ? 0 : landed.strength * Math.exp(-sinceDrop / IMPACT_SECONDS)

  const mix = envelopeAt(cues, "mix", t)
  // The section's own size, nudged by how loud it is right now.
  const progress = clamp01(sinceStart / Math.max(1, section.end - section.start))
  let base = BASE_INTENSITY[section.kind] * (0.6 + 0.4 * section.energy)
  if (section.kind === "Build") base += 0.3 * progress
  if (section.finale) base += 0.12
  // Into a chorus that isn't a drop, the build is the section before.
  if (next !== undefined && next.kind === "Chorus" && section.kind !== "Build")
    base += 0.15 * smoothstep(0.7, 1, progress)
  const intensity = clamp01(base + 0.3 * (mix - 0.5) + 0.25 * tension + 0.3 * impact)

  // The band stopping: dark until it comes back.
  const stopIndex = lastAtOrBefore(choreography.stops, t)
  const sinceStop = stopIndex < 0 ? Number.POSITIVE_INFINITY : t - (choreography.stops[stopIndex] ?? 0)
  const blackout = sinceStop < 4 ? 0.85 * smoothstep(0, 0.08, sinceStop) * (1 - smoothstep(0.08, 0.3, mix)) : 0

  const flashIndex = lastAtOrBefore(choreography.flashTimes, t)
  const lastFlash = choreography.flashes[flashIndex]
  const flash =
    lastFlash === undefined ? 0 : MAX_FLASH * lastFlash.strength * Math.exp(-(t - lastFlash.at) / FLASH_SECONDS)

  // Sparks: each drop, and each bar of the last chorus.
  const bursts: Array<Burst> = []
  for (let i = dropIndex; i >= 0 && bursts.length < MAX_BURSTS; i--) {
    const drop = choreography.drops[i]
    if (drop === undefined || t - drop.at > BURST_SECONDS) break
    bursts.push({ age: t - drop.at, strength: drop.strength, seed: (i * 0.618034) % 1 })
  }
  const beat = phaseAt(cues.beats, t, cues.beatSeconds)
  const bar = phaseAt(cues.downbeats, t, barSeconds)
  if (section.finale && bursts.length < MAX_BURSTS && bar.phase * barSeconds < BURST_SECONDS) {
    bursts.push({ age: bar.phase * barSeconds, strength: 0.45, seed: ((bar.index + 7) * 0.381966) % 1 })
  }

  const key = keyAt(cues, t)
  const kick = pulseAt(cues.hits.Kick, t, 0.12)
  return {
    scene: section.scene,
    previous: fading ? (previousSection?.scene ?? null) : null,
    fade,
    kind: section.kind,
    intensity,
    tension,
    impact,
    blackout,
    kick,
    snare: pulseAt(cues.hits.Snare, t, 0.14),
    hat: pulseAt(cues.hits.Hat, t, 0.06),
    mix,
    drums: envelopeAt(cues, "drums", t),
    bass: envelopeAt(cues, "bass", t),
    other: envelopeAt(cues, "other", t),
    vocals: envelopeAt(cues, "vocals", t),
    brightness: envelopeAt(cues, "brightness", t),
    beat: beat.phase,
    bar: bar.phase,
    beatIndex: beat.index,
    flash,
    shockAge: sinceDrop,
    shock: landed === undefined || sinceDrop > 2 ? 0 : landed.strength,
    bursts,
    keyHue: key.hue,
    keyStrength: key.strength,
    speed: 0.3 + 1.6 * intensity + 1.2 * tension + 0.8 * impact
  }
}

import type { SceneName } from "../visuals/scenes.ts"
import { type Frame, quietFrame } from "./choreography.ts"

/*
 * The picture for a song whose show isn't worked out yet (or never will
 * be): read live off the backing track's spectrum (an `AnalyserNode`), a
 * frame at a time. No sections, no drops: a scene for the song, as busy as
 * the music is loud, the kick and snare heard as jumps in their bands.
 */

/** The mean of the analyser's bins from `lowHz` to `highHz`, 0 to 1. */
export const bandLevel = (bins: Uint8Array, sampleRate: number, lowHz: number, highHz: number): number => {
  const binHz = sampleRate / 2 / bins.length
  const from = Math.max(0, Math.floor(lowHz / binHz))
  const to = Math.min(bins.length - 1, Math.ceil(highHz / binHz))
  if (to < from) return 0
  let sum = 0
  for (let i = from; i <= to; i++) sum += bins[i] ?? 0
  return sum / (to - from + 1) / 255
}

/** How far over its average a band must jump to count as a hit: about 3 dB. */
const HIT = 0.04

interface Band {
  /** The band's level, slowly followed. */
  average: number
  /** The last hit's pulse, 0 to 1. */
  pulse: number
}

/** Follows a spectrum frame by frame; `next` says what the picture does now. */
export const makeLiveCues = (scene: SceneName) => {
  const kick: Band = { average: 0, pulse: 0 }
  const snare: Band = { average: 0, pulse: 0 }
  let loudness = 0
  let loudest = 0.2
  let beat = 0
  let lastSeconds: number | undefined

  /**
   * A jump well over the band's own average is a hit; the pulse falls away
   * by `decay` seconds. The analyser's bins are decibels (70 dB across 0 to
   * 1), so a jump is a difference, not a ratio: a kick lifts its band by
   * 5 to 10 dB, 0.07 to 0.15.
   */
  const follow = (band: Band, level: number, dt: number, decay: number) => {
    const jump = level - band.average - HIT
    band.pulse = Math.max(band.pulse * Math.exp(-dt / decay), jump > 0 ? Math.min(1, jump * 10) : 0)
    band.average += (level - band.average) * Math.min(1, dt * 4)
  }

  return {
    next: (bins: Uint8Array, sampleRate: number, seconds: number): Frame => {
      const dt = lastSeconds === undefined ? 0 : Math.min(0.1, Math.max(0, seconds - lastSeconds))
      lastSeconds = seconds
      const bass = bandLevel(bins, sampleRate, 30, 150)
      const middle = bandLevel(bins, sampleRate, 300, 2000)
      const high = bandLevel(bins, sampleRate, 6000, 14000)
      const kicked = kick.pulse
      follow(kick, bass, dt, 0.12)
      follow(snare, bandLevel(bins, sampleRate, 1500, 5000), dt, 0.14)
      if (kick.pulse > kicked + 0.3) beat = 0
      beat = Math.min(1, beat + dt * 2)
      const level = (bass + middle + high) / 3
      loudness += (level - loudness) * Math.min(1, dt * 1.5)
      // Against the loudest the song has been, which slowly forgets.
      loudest = Math.max(loudness, loudest - dt * 0.002)
      const intensity = Math.min(1, 0.15 + 0.8 * (loudness / loudest) ** 1.5)
      return {
        ...quietFrame(scene),
        intensity,
        kick: kick.pulse,
        snare: snare.pulse,
        hat: Math.min(1, high * 1.5),
        mix: level,
        drums: Math.max(kick.pulse, snare.pulse),
        bass,
        other: middle,
        brightness: Math.min(1, high * 2),
        beat,
        speed: 0.3 + 1.5 * intensity
      }
    }
  }
}

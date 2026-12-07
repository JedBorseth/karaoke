import type { Frame, PlannedSection } from "./choreography.ts"

/*
 * The picture under the light show: the song's cover, or its music video,
 * and how much of the show's light is laid over it. Worked out from the
 * frame (`choreography.ts`) and the moment alone, like the rest of the
 * show, so seeking and pausing just work.
 *
 * With only the cover: it opens the song as a sharp card in the middle,
 * pulsing with the kick, then melts into a blurred, slowly drifting
 * backdrop the scenes glow over. The build darkens it and pulls it into
 * the cover's colors; each drop of a chorus flashes the card back in; it
 * closes the song as it opened.
 *
 * With the music video: the video plays through, with the scenes' light
 * over it, faint in the verses and stronger into and through the
 * choruses. A build pushes in on it and recolors it in the cover's
 * colors; the drop blows it out into the light show for a moment before
 * it comes back; the kick punches it in. The instrumental
 * folds the video into the kaleidoscope. Wherever the video doesn't line
 * up with the song, the cover takes over.
 */

export interface Picture {
  /** The cover, blurred and drifting, filling the screen behind the light: 0 (none) to 1. */
  readonly backdrop: number
  /** How soft the backdrop is, 0 (sharp) to 1 (a wash of color). */
  readonly blur: number
  /** The cover as a sharp card in the middle: 0 (gone) to 1. */
  readonly card: number
  /** The music video: 0 (none) to 1 (all of it). */
  readonly video: number
  /** The scene folds the video (the kaleidoscope), not the cover. */
  readonly foldVideo: boolean
  /** 0 the picture's own colors, 1 recolored in the cover's (a duotone). */
  readonly grade: number
  /** How much of the scene's light is laid over the picture, 0 to 1. */
  readonly lights: number
  /** How far in the picture is pushed (1 fills the screen) and where it has drifted, in screen heights. */
  readonly zoom: number
  readonly panX: number
  readonly panY: number
}

/** The scenes alone, as before there was a picture. */
export const SCENE_ONLY: Picture = {
  backdrop: 0,
  blur: 0,
  card: 0,
  video: 0,
  foldVideo: false,
  grade: 0,
  lights: 1,
  zoom: 1,
  panX: 0,
  panY: 0
}

export interface PictureMoment {
  /** Seconds into the song. */
  readonly t: number
  /** 0 to 1, the same every time for one performance: where the backdrop drifts. */
  readonly seed: number
  /** The song's sections, once its show is known. */
  readonly plan: ReadonlyArray<PlannedSection> | null
  /** The song's length in seconds; 0 when unknown. */
  readonly duration: number
  readonly hasCover: boolean
  /** How much of the video can show now: 0 (none lined up) to 1 (`videoSync.ts`). */
  readonly video: number
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value))
const smoothstep = (from: number, to: number, x: number) => {
  const k = clamp01((x - from) / (to - from))
  return k * k * (3 - 2 * k)
}
const mix = (a: number, b: number, k: number) => a + (b - a) * k

/** The card shows at least this long at the start, and at most this long. */
const MIN_CARD_SECONDS = 4
const MAX_CARD_SECONDS = 16
/** How long the card takes to melt into the backdrop. */
const CARD_MELT_SECONDS = 2
/** The card comes back over the song's last seconds. */
const CLOSING_CARD_SECONDS = 8

/** When the opening card has melted away: the end of the intro, within bounds. */
export const openingCardEnd = (plan: ReadonlyArray<PlannedSection> | null): number => {
  const firstAfterIntro = plan?.find((section) => section.kind !== "Intro")
  const end = firstAfterIntro === undefined ? 8 : firstAfterIntro.start
  return Math.min(MAX_CARD_SECONDS, Math.max(MIN_CARD_SECONDS, end))
}

const coverPicture = (frame: Frame, at: PictureMoment): Picture => {
  if (!at.hasCover) return SCENE_ONLY
  const { t, seed } = at
  const cardEnd = openingCardEnd(at.plan)
  const opening = 1 - smoothstep(cardEnd - CARD_MELT_SECONDS, cardEnd, t)
  const closing =
    at.duration > CLOSING_CARD_SECONDS * 2 ? smoothstep(at.duration - CLOSING_CARD_SECONDS, at.duration - 3, t) : 0
  const dropped = frame.kind === "Chorus" ? frame.impact ** 4 * 0.9 : 0
  const card = Math.max(opening, closing, dropped)

  let backdrop: number
  let grade: number
  switch (frame.kind) {
    case "Build":
      backdrop = 0.36 * (1 - 0.8 * frame.tension)
      grade = 0.45 + 0.55 * frame.tension
      break
    case "Chorus":
      backdrop = 0.2 + 0.12 * frame.kick * frame.intensity
      grade = 0.35
      break
    case "Instrumental":
      // The kaleidoscope is the cover already.
      backdrop = 0
      grade = 0
      break
    default:
      backdrop = 0.46 - 0.14 * frame.intensity
      grade = 0.25
  }
  // Behind the card, the backdrop is brighter: the card sits in its own light.
  backdrop = Math.max(backdrop, 0.5 * card)
  return {
    backdrop,
    blur: 0.65,
    card,
    video: 0,
    foldVideo: false,
    grade,
    lights: 1,
    zoom: 1.16 + 0.06 * Math.sin(t * 0.045 + seed * 6.28) + 0.035 * frame.kick * frame.intensity,
    panX: 0.06 * Math.sin(t * 0.031 + seed * 10),
    panY: 0.045 * Math.cos(t * 0.023 + seed * 4)
  }
}

const videoPicture = (frame: Frame): Picture => {
  const punch = 0.028 * frame.kick * frame.intensity
  switch (frame.kind) {
    case "Build":
      return {
        ...SCENE_ONLY,
        video: 1,
        grade: 0.15 + 0.7 * frame.tension,
        lights: 0.45 + 0.45 * frame.tension,
        zoom: 1 + 0.1 * frame.tension + punch
      }
    case "Chorus": {
      // A drop blows the video out into the light show for a moment.
      const blast = frame.impact ** 2
      return {
        ...SCENE_ONLY,
        video: 1 - 0.8 * blast,
        grade: 0.1 * (1 - frame.impact),
        lights: Math.max(0.45 + 0.25 * frame.intensity, blast),
        zoom: 1 + 0.04 * frame.impact + punch,
        // A drop shakes the picture for a moment.
        panX: 0.008 * frame.impact * Math.sin(frame.shockAge * 70),
        panY: 0.006 * frame.impact * Math.cos(frame.shockAge * 53)
      }
    }
    case "Instrumental":
      // The band alone: the video turned kaleidoscope.
      return { ...SCENE_ONLY, video: 0.15, foldVideo: true, lights: 1, grade: 0 }
    default:
      return { ...SCENE_ONLY, video: 1, grade: 0.1, lights: 0.3 + 0.25 * frame.intensity, zoom: 1 + punch }
  }
}

/** The picture for a frame at a moment of the song. */
export const pictureAt = (frame: Frame, at: PictureMoment): Picture => {
  const cover = coverPicture(frame, at)
  const v = clamp01(at.video)
  if (v === 0) return cover
  const video = videoPicture(frame)
  return {
    backdrop: cover.backdrop * (1 - v),
    blur: cover.blur,
    card: cover.card * (1 - v),
    video: video.video * v,
    foldVideo: video.foldVideo && v > 0.5,
    grade: mix(cover.grade, video.grade, v),
    lights: mix(cover.lights, video.lights, v),
    zoom: mix(cover.zoom, video.zoom, v),
    panX: mix(cover.panX, video.panX, v),
    panY: mix(cover.panY, video.panY, v)
  }
}

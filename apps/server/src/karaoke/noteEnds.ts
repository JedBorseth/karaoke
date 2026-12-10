import type { ChartNote } from "@karaoke/api"
import type { PitchTrack } from "./track.ts"

/*
 * Where each note ends. A note found from the pitch track runs as long as
 * the tracker hears a pitch, which goes on through the fading end of a
 * vowel, a voiced consonant after it and the breath before the next
 * phrase. A person charting the song ends the note earlier, where the
 * sound falls away: the voice in our tracks goes on up to 156 ms past the
 * end of a hand-made chart's note. So a note ends where the vocals' level
 * last stands at `FADE_SHARE` of its loudest.
 *
 * The singer is scored on whether they sing three quarters of a note
 * (`@karaoke/dsp`'s `Scorer`), so the time cut off a note's tail was time
 * the singer could be asked to fill with a breath. Against hand-made charts
 * (eight songs) this cuts the time we chart where they have no note by two
 * points and raises the score a perfect singer of their chart gets on ours;
 * it moves no note's start.
 */

/** A note ends where the vocals' level last stands at this share of its loudest. */
const FADE_SHARE = 0.3
/** No note is cut shorter than this. */
const MIN_NOTE_SECONDS = 0.08

/** The notes, each ending where its sound fades (above). */
export const endWhereFading = (notes: ReadonlyArray<ChartNote>, track: PitchTrack): Array<ChartNote> =>
  notes.map((note) => {
    const rate = track.frameRate
    const from = Math.max(0, Math.round(note.startSeconds * rate))
    const to = Math.min(track.rms.length, Math.round(note.endSeconds * rate))
    let peak = 0
    for (let t = from; t < to; t++) peak = Math.max(peak, track.rms[t] ?? 0)
    let last = to - 1
    while (last > from && (track.rms[last] ?? 0) < FADE_SHARE * peak) last--
    const end = Math.max(
      (last + 1) / rate,
      note.startSeconds + Math.min(MIN_NOTE_SECONDS, note.endSeconds - note.startSeconds)
    )
    return end >= note.endSeconds ? note : { ...note, endSeconds: end }
  })

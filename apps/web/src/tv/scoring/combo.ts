import type { Chart } from "@karaoke/dsp"

/** How much of a note must be hit for it to keep a combo going. */
export const COMBO_HIT = 0.5
/** A note is judged this long after it ends, once its last readings are in (they arrive a mic round trip late). */
export const JUDGE_AFTER_SECONDS = 0.3

/** How a note went, once judged: hit (well enough) or missed. */
export type Judgement = "Hit" | "Missed"

/**
 * One mic's run of notes hit in a row. Each note is judged once it is over
 * (`JUDGE_AFTER_SECONDS` after its end): hit at least `COMBO_HIT`, the
 * combo grows; less, it breaks. `judge` answers the notes judged this time.
 */
export class Combo {
  private next = 0
  current = 0
  best = 0

  judge(
    chart: Chart,
    now: number,
    hitOf: (index: number) => number
  ): ReadonlyArray<{ readonly index: number; readonly judgement: Judgement }> {
    const judged: Array<{ index: number; judgement: Judgement }> = []
    while (this.next < chart.notes.length) {
      const note = chart.notes[this.next]
      if (note === undefined || note.endSeconds + JUDGE_AFTER_SECONDS > now) break
      const hit = hitOf(this.next) >= COMBO_HIT
      this.current = hit ? this.current + 1 : 0
      this.best = Math.max(this.best, this.current)
      judged.push({ index: this.next, judgement: hit ? "Hit" : "Missed" })
      this.next++
    }
    return judged
  }

  /** Starts judging from `now` on, after a seek: notes already over are skipped, not missed. */
  skipTo(chart: Chart, now: number): void {
    this.next = 0
    while (this.next < chart.notes.length) {
      const note = chart.notes[this.next]
      if (note === undefined || note.endSeconds + JUDGE_AFTER_SECONDS > now) break
      this.next++
    }
  }
}

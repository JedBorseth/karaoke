import type { ChartNote } from "@karaoke/api"
import { X } from "./experiment.ts"
import type { SungSyllable } from "./syllableNotes.ts"
import type { PitchTrack } from "./track.ts"

/*
 * Experiment: the segmentation's notes (`segment.ts`), fitted to the sung
 * syllables (`syllableNotes.ts`).
 */

const MIN_SECONDS = 0.06

export const fitNotesToSyllables = (
  track: PitchTrack,
  heard: ReadonlyArray<ChartNote>,
  syllables: ReadonlyArray<SungSyllable>,
  own: ReadonlyArray<ChartNote>,
  claimed: ReadonlyArray<readonly [number, number]> = []
): Array<ChartNote> => {
  const notes = heard.map((note) => ({ ...note }))
  const lead = syllables.filter((syllable) => !syllable.backing)
  const snap = X.snapSeconds ?? 0.1
  const added: Array<ChartNote> = []
  for (const syllable of lead) {
    const t = syllable.startSeconds
    let nearest = -1
    for (let j = 0; j < notes.length; j++) {
      const note = notes[j]
      if (note === undefined) continue
      const off = Math.abs(note.startSeconds - t)
      if (off <= snap && (nearest === -1 || off < Math.abs((notes[nearest]?.startSeconds ?? 0) - t))) nearest = j
    }
    const onsetNear = (() => {
      if (track.onset === undefined) return 1
      const rate = track.frameRate
      let most = 0
      const reach = Math.round((X.onsetReach ?? 0.05) * rate)
      const at = Math.round(t * rate)
      for (let f = at - reach; f <= at + reach; f++) most = Math.max(most, track.onset[f] ?? 0)
      return most
    })()
    if (nearest !== -1) {
      const note = notes[nearest]
      if (note === undefined || X.move === false) continue
      if (X.moveNeedsOnset !== undefined && onsetNear < X.moveNeedsOnset) continue
      if (X.moveLegatoOnly === true && !(notes[nearest - 1] !== undefined && (notes[nearest - 1]?.endSeconds ?? 0) >= note.startSeconds - 0.02)) continue
      if (t > note.endSeconds - MIN_SECONDS) continue
      const before = notes[nearest - 1]
      if (before !== undefined && before.endSeconds > t) {
        if (t - before.startSeconds < MIN_SECONDS) continue
        before.endSeconds = t
      }
      note.startSeconds = t
      continue
    }
    const inside = notes.findIndex(
      (note) => note.startSeconds + MIN_SECONDS <= t && t <= note.endSeconds - MIN_SECONDS
    )
    const note = notes[inside]
    if (note !== undefined) {
      if (X.cut === false) continue
      if (X.cutNeedsOnset !== undefined && onsetNear < X.cutNeedsOnset) continue
      notes.splice(inside, 1, { ...note, endSeconds: t }, { ...note, startSeconds: t })
      continue
    }
    if (X.add === false) continue
    // No note near: the syllable's own note, where nothing else is sung.
    const mine = own.find((other) => Math.abs(other.startSeconds - t) < 1e-6)
    if (mine === undefined) continue
    if (X.addPitchedOnly === true && (mine as { unpitched?: boolean }).unpitched === true) continue
    if (X.addMin !== undefined && mine.endSeconds - mine.startSeconds < X.addMin) continue
    const next = notes.find((other) => other.startSeconds > t)
    const end = Math.min(mine.endSeconds, next?.startSeconds ?? Number.POSITIVE_INFINITY)
    if (end - t >= MIN_SECONDS) added.push({ ...mine, endSeconds: end })
  }
  let fitted = [...notes, ...added].sort((a, b) => a.startSeconds - b.startSeconds)
  if (X.mergeShort !== undefined) {
    // Inside a syllable, a note shorter than `mergeShort` that follows straight on from another joins the longer of its neighbours in it.
    const starts = lead.map((syllable) => syllable.startSeconds)
    const syllableOf = (seconds: number) => {
      let k = -1
      for (let i = 0; i < starts.length && (starts[i] ?? 0) <= seconds + 1e-6; i++) k = i
      return k
    }
    let changed = true
    while (changed) {
      changed = false
      for (let i = 0; i < fitted.length; i++) {
        const note = fitted[i]
        if (note === undefined || note.endSeconds - note.startSeconds >= X.mergeShort) continue
        const k = syllableOf(note.startSeconds)
        if (k === -1) continue
        const before = fitted[i - 1]
        const after = fitted[i + 1]
        const joinBefore =
          before !== undefined && Math.abs(before.endSeconds - note.startSeconds) < 0.02 && syllableOf(before.startSeconds) === k && Math.abs(starts[k]! - note.startSeconds) > 1e-6
        const joinAfter =
          after !== undefined && Math.abs(note.endSeconds - after.startSeconds) < 0.02 && syllableOf(after.startSeconds) === k && Math.abs(starts[k]! - after.startSeconds) > 1e-6
        if (joinBefore && (!joinAfter || (before?.endSeconds ?? 0) - (before?.startSeconds ?? 0) >= (after?.endSeconds ?? 0) - (after?.startSeconds ?? 0))) {
          fitted[i - 1] = { ...before!, endSeconds: note.endSeconds }
          fitted.splice(i, 1)
          changed = true
          break
        }
        if (joinAfter) {
          fitted[i + 1] = { ...after!, startSeconds: note.startSeconds }
          fitted.splice(i, 1)
          changed = true
          break
        }
      }
    }
  }
  if (X.sameMerge !== undefined) {
    // Inside a syllable, a note on the pitch of the note it follows straight on from is the same note: the onset cut it wrongly.
    const starts = lead.map((syllable) => syllable.startSeconds)
    const syllableOf = (seconds: number) => {
      let k = -1
      for (let i = 0; i < starts.length && (starts[i] ?? 0) <= seconds + 1e-6; i++) k = i
      return k
    }
    const isStart = new Set(starts)
    const merged: Array<ChartNote> = []
    for (const note of fitted) {
      const before = merged.at(-1)
      const k = syllableOf(note.startSeconds)
      if (
        before !== undefined &&
        k !== -1 &&
        !isStart.has(note.startSeconds) &&
        syllableOf(before.startSeconds) === k &&
        note.startSeconds - before.endSeconds < (X.sameGap ?? 0.02) &&
        Math.abs(note.midi - before.midi) < X.sameMerge
      ) {
        const a = before.endSeconds - before.startSeconds
        const b = note.endSeconds - note.startSeconds
        merged[merged.length - 1] = { ...before, endSeconds: note.endSeconds, midi: (a * before.midi + b * note.midi) / (a + b) }
      } else merged.push(note)
    }
    fitted = merged
  }
  if (X.scoop !== undefined) {
    // A syllable's first note, short and a little below the longer one it leads straight into, is the scoop into that one.
    const isStart = new Set(lead.map((syllable) => syllable.startSeconds))
    const out: Array<ChartNote> = []
    for (let i = 0; i < fitted.length; i++) {
      const note = fitted[i]
      const after = fitted[i + 1]
      if (note === undefined) continue
      if (
        after !== undefined &&
        (X.scoopAny === true || isStart.has(note.startSeconds)) &&
        !isStart.has(after.startSeconds) &&
        after.startSeconds - note.endSeconds < 0.02 &&
        note.endSeconds - note.startSeconds < X.scoop &&
        after.endSeconds - after.startSeconds > note.endSeconds - note.startSeconds &&
        after.midi > note.midi &&
        after.midi - note.midi <= (X.scoopSemis ?? 3.5)
      ) {
        out.push({ ...after, startSeconds: note.startSeconds })
        i++
      } else out.push(note)
    }
    fitted = out
  }
  if (X.leap !== undefined) {
    // Inside a syllable, a leap no voice makes within one is the tracker's: the shorter side joins the longer.
    const starts = lead.map((syllable) => syllable.startSeconds)
    const syllableOf = (seconds: number) => {
      let k = -1
      for (let i = 0; i < starts.length && (starts[i] ?? 0) <= seconds + 1e-6; i++) k = i
      return k
    }
    const isStart = new Set(starts)
    const out: Array<ChartNote> = []
    for (const note of fitted) {
      const before = out.at(-1)
      if (
        before !== undefined &&
        !isStart.has(note.startSeconds) &&
        syllableOf(note.startSeconds) !== -1 &&
        syllableOf(before.startSeconds) === syllableOf(note.startSeconds) &&
        note.startSeconds - before.endSeconds < (X.leapGap ?? 0.02) &&
        Math.abs(note.midi - before.midi) > X.leap
      ) {
        const longer = note.endSeconds - note.startSeconds > before.endSeconds - before.startSeconds ? note : before
        out[out.length - 1] = { ...before, endSeconds: note.endSeconds, midi: longer.midi }
      } else out.push(note)
    }
    fitted = out
  }
  if (X.dropOutFound === true || X.dropBetween === true) {
    const isStart = new Set(lead.map((syllable) => syllable.startSeconds))
    const pad = X.linePad ?? 0.1
    fitted = fitted.filter((note) => {
      if (isStart.has(note.startSeconds)) return true
      if (claimed.some(([a, b]) => note.startSeconds >= a - 1e-6 && note.startSeconds < b)) return true
      const line = (X.lineSpans ?? []).find(
        ([a, b]: [number, number, boolean]) => note.startSeconds >= a - pad && note.startSeconds < b + pad
      )
      if (line === undefined) return X.dropBetween !== true
      return !(line[2] === true && X.dropOutFound === true)
    })
  }
  if (X.tag === true) {
    const isStart = new Set(lead.map((syllable) => syllable.startSeconds))
    for (const note of fitted) {
      const inClaim = claimed.some(([a, b]) => note.startSeconds >= a - 1e-6 && note.startSeconds < b)
      const line = (X.lineSpans ?? []).find(
        ([a, b]: [number, number, boolean]) => note.startSeconds >= a - 0.1 && note.startSeconds < b
      )
      ;(note as { src?: string }).src = isStart.has(note.startSeconds)
        ? "atSyl"
        : inClaim
          ? "inClaim"
          : line === undefined
            ? "between"
            : line[2]
              ? "outFound"
              : "outUnfound"
    }
  }
  if (X.dropFloating === true) {
    // Inside the syllables' time, a note that starts no syllable and doesn't carry one on is someone else's.
    const starts = new Set(lead.map((syllable) => syllable.startSeconds))
    const gap = X.floatGap ?? 0.05
    fitted = fitted.filter((note, i) => {
      const inClaim = claimed.some(([a, b]) => note.startSeconds >= a - 1e-6 && note.endSeconds <= b + (X.claimSlack ?? 0.05))
      if (!inClaim || starts.has(note.startSeconds)) return true
      const before = fitted[i - 1]
      return before !== undefined && note.startSeconds - before.endSeconds < gap
    })
  }
  return fitted
}

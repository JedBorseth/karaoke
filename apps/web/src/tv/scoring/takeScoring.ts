import type { MicSlot, PartScore } from "@karaoke/api"
import { type Chart, Lanes, type LineRating, Scorer } from "@karaoke/dsp"
import type { MicId } from "../../audio/MicSettings.ts"

/*
 * Scoring one take: each mic that sings is scored against the song's melody
 * chart by its own `@karaoke/dsp` `Scorer` (octave-agnostic, full credit
 * within a few dozen cents and none a semitone off, lag fitted as it goes). Pure, so it's tested without a browser;
 * `LiveScoring` feeds it the pitch worklets' frames and the stage draws it.
 *
 * Every frame is placed on the song's timeline by the AudioContext clock: the
 * song second the singer was hearing when they sang it, which is the second
 * being rendered a mic round trip earlier (`micDelaySeconds`). That leaves the
 * scorer little lag to find, so its readings are handed over a little late on
 * purpose (`SCORER_HEADROOM_SECONDS`): the lag it fits then stays positive,
 * as it must, even when the round trip was overestimated.
 */

/** Seconds added to each reading's song time before the scorer gets it. */
export const SCORER_HEADROOM_SECONDS = 0.1

/** Readings kept per mic for its pitch trace: about twenty seconds' worth. */
const TRACE_LENGTH = 640

/**
 * Pitched readings a mic needs before its part counts: about three seconds
 * of singing. A mic nobody picked up hears the odd pitched sound from the
 * room, which mustn't show up as a score.
 */
export const SANG_READINGS = 90

export const micSlot = (mic: MicId): MicSlot => (mic === "mic1" ? 1 : 2)

export interface MicDelayInputs {
  /** The loopback test's measured round trip on this TV, if it was run. */
  readonly measuredRoundTripMs: number | null
  /** `AudioContext.outputLatency` and `baseLatency`, in seconds. */
  readonly outputLatency: number
  readonly baseLatency: number
  /** The TV's A/V offset calibration: how much later the speakers are than reported. */
  readonly avOffsetMs: number
}

const nonNegative = (value: number): number => (Number.isFinite(value) ? Math.max(0, value) : 0)

/**
 * How long before a mic frame's AudioContext time the song was rendered that
 * the singer was hearing as they sang it: the sound's way out to the
 * speakers and the voice's way back in. The loopback test measures exactly
 * that when it was run; otherwise the output's reported latency and the A/V
 * offset stand in, which misses the input's own latency, and the scorer's
 * lag fitting takes up the rest.
 */
export const micDelaySeconds = (inputs: MicDelayInputs): number =>
  inputs.measuredRoundTripMs !== null && Number.isFinite(inputs.measuredRoundTripMs)
    ? nonNegative(inputs.measuredRoundTripMs) / 1000
    : nonNegative(inputs.outputLatency) + nonNegative(inputs.baseLatency) + nonNegative(inputs.avOffsetMs) / 1000

/** A mic's recent readings, oldest overwritten first, for drawing its trace. */
export class PitchTrace {
  private readonly seconds = new Float64Array(TRACE_LENGTH)
  private readonly midis = new Float64Array(TRACE_LENGTH)
  private next = 0
  private count = 0

  add(songSeconds: number, midi: number): void {
    this.seconds[this.next] = songSeconds
    this.midis[this.next] = midi
    this.next = (this.next + 1) % TRACE_LENGTH
    if (this.count < TRACE_LENGTH) this.count++
  }

  get length(): number {
    return this.count
  }

  /** The `i`th reading kept, oldest first: its song second and pitch (NaN where unvoiced). */
  secondsAt(i: number): number {
    return this.seconds[(this.next - this.count + i + TRACE_LENGTH) % TRACE_LENGTH] ?? Number.NaN
  }

  midiAt(i: number): number {
    return this.midis[(this.next - this.count + i + TRACE_LENGTH) % TRACE_LENGTH] ?? Number.NaN
  }
}

/** One mic's scoring in a take. */
export interface MicPart {
  readonly mic: MicId
  readonly scorer: Scorer
  readonly trace: PitchTrace
  /** The rating of the line just sung, while it shows. */
  rating: LineRating | undefined
  /** The latest song second heard, for ratings. */
  latest: number
  /** Readings with a pitch. */
  voiced: number
}

/** The scoring of one take on each listening mic, against one chart. */
export class TakeScoring {
  /** The take's track id, as the audio engine plays it (`StagePlayback`'s `trackIdOf`). */
  readonly key: string
  readonly chart: Chart
  readonly lanes: Lanes
  private readonly listening: Array<MicPart> = []

  constructor(key: string, chart: Chart, mics: ReadonlyArray<MicId>) {
    this.key = key
    this.chart = chart
    this.lanes = Lanes.of(chart)
    this.listenTo(mics)
  }

  /** Each mic's part, in the order the mics started listening. */
  get parts(): ReadonlyArray<MicPart> {
    return this.listening
  }

  /** Scores `mics` from now on too (a mic plugged in after the take started). */
  listenTo(mics: ReadonlyArray<MicId>): void {
    for (const mic of mics) {
      if (this.part(mic) !== undefined) continue
      this.listening.push({
        mic,
        scorer: new Scorer(this.chart),
        trace: new PitchTrace(),
        rating: undefined,
        latest: Number.NEGATIVE_INFINITY,
        voiced: 0
      })
    }
    this.listening.sort((a, b) => micSlot(a.mic) - micSlot(b.mic))
  }

  part(mic: MicId): MicPart | undefined {
    return this.listening.find((part) => part.mic === mic)
  }

  /** A reading from `mic`: the singer's pitch (NaN when they aren't singing) at `songSeconds`. */
  hear(mic: MicId, songSeconds: number, midi: number): void {
    const part = this.part(mic)
    if (part === undefined || !Number.isFinite(songSeconds)) return
    const at = songSeconds + SCORER_HEADROOM_SECONDS
    const voiced = Number.isFinite(midi)
    if (voiced) part.voiced++
    part.scorer.hear(at, [[0, voiced ? midi : null]])
    part.trace.add(songSeconds, midi)
    part.latest = Math.max(part.latest, at)
    // Lines are rated as their singing comes in, so the last ones count too.
    part.rating = part.scorer.rating(part.latest)
  }

  /**
   * Where on the song's timeline the scorer now places a reading heard at
   * `songSeconds`, after the lag it fitted.
   */
  placedAt(part: MicPart, songSeconds: number): number {
    return songSeconds + SCORER_HEADROOM_SECONDS - part.scorer.lagSeconds
  }

  /** How much of note `index` was hit, by whichever mic hit it most: 0 to 1. */
  noteHit(index: number): number {
    let best = 0
    for (const part of this.parts) best = Math.max(best, part.scorer.noteHit(index))
    return best
  }

  /** The parts of the take that sang enough to be scored, as the score book takes them. */
  summary(): ReadonlyArray<PartScore> {
    return this.parts
      .filter((part) => part.voiced >= SANG_READINGS && part.scorer.sang())
      .map((part) => {
        const { score, perfectLines, lines } = part.scorer.summary()
        return { mic: micSlot(part.mic), score, perfectLines, lines }
      })
  }
}

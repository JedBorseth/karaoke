import { assert, describe, it } from "@effect/vitest"
import { hzToMidi } from "@karaoke/dsp"
import {
  FRAME_LENGTH,
  FRAME_LEVEL,
  FRAME_MIDI,
  FRAME_TIME,
  makePitchFollower,
  makePitchSmoothing,
  READINGS_PER_SECOND,
  smoothPitch
} from "./pitchFollower.ts"

const sampleRate = 48_000
const block = 128

/** Feeds `signal` through a follower block by block, as the worklet does, and collects its frames. */
const follow = (signal: Float32Array) => {
  const follower = makePitchFollower(sampleRate)
  const frame = new Float64Array(FRAME_LENGTH)
  const frames: Array<{ time: number; midi: number; level: number }> = []
  for (let start = 0; start + block <= signal.length; start += block) {
    const end = (start + block) / sampleRate
    if (follower.push(signal.subarray(start, start + block), end, frame)) {
      frames.push({ time: frame[FRAME_TIME] ?? 0, midi: frame[FRAME_MIDI] ?? 0, level: frame[FRAME_LEVEL] ?? 0 })
    }
  }
  return { follower, frames }
}

/**
 * A quiet room for `REST` seconds, then each note in turn for a second. The
 * listener judges singing against the room's level, so the room comes first.
 */
const REST = 3
const sing = (...notes: ReadonlyArray<number>) => {
  const samples = new Float32Array((REST + notes.length) * sampleRate)
  notes.forEach((hz, n) => {
    const from = (REST + n) * sampleRate
    for (let i = 0; i < sampleRate; i++) samples[from + i] = 0.3 * Math.sin((2 * Math.PI * hz * i) / sampleRate)
  })
  return samples
}

describe("smoothPitch", () => {
  it("takes the median of the last three voiced readings", () => {
    const state = makePitchSmoothing()
    assert.strictEqual(smoothPitch(state, 60), 60)
    assert.strictEqual(smoothPitch(state, 60.2), 60.2)
    // An octave slip between steady readings is dropped.
    assert.strictEqual(smoothPitch(state, 72.1), 60.2)
    assert.strictEqual(smoothPitch(state, 60.1), 60.2)
    assert.strictEqual(smoothPitch(state, 60.1), 60.1)
  })

  it("passes a reading straight through around silence, which stays silent", () => {
    const state = makePitchSmoothing()
    smoothPitch(state, 60)
    assert.isNaN(smoothPitch(state, null))
    assert.strictEqual(smoothPitch(state, 64), 64)
    assert.strictEqual(smoothPitch(state, 64.1), 64.1)
  })
})

describe("makePitchFollower", () => {
  it("reads a sung note about thirty times a second, stamped at the middle of its window", () => {
    const { follower, frames } = follow(sing(220, 220))
    assert.closeTo(frames.length, (REST + 2) * READINGS_PER_SECOND, 2)
    const [first, second, third] = frames
    assert.isDefined(first)
    assert.isDefined(second)
    assert.isDefined(third)
    // A hop apart, in whole blocks.
    assert.closeTo(third.time - second.time, follower.hopSamples / sampleRate, block / sampleRate)
    // The first reading waits for a full window.
    const firstEnd = Math.ceil(follower.windowSamples / block) * block
    assert.isAtLeast(first.time, (firstEnd - follower.windowSamples / 2) / sampleRate - 1e-9)

    const singing = frames.filter((frame) => frame.time > REST + 0.05)
    assert.isAbove(singing.length, 60)
    for (const frame of singing) {
      assert.closeTo(frame.midi, hzToMidi(220), 0.1)
      assert.isAbove(frame.level, 0.5)
    }
    assert.isTrue(frames.filter((frame) => frame.time < REST).every((frame) => Number.isNaN(frame.midi)))
  })

  it("hears no pitch in silence or in noise", () => {
    assert.isTrue(follow(new Float32Array(sampleRate)).frames.every((frame) => Number.isNaN(frame.midi)))
    let seed = 7
    const noise = new Float32Array(sampleRate)
    for (let i = 0; i < noise.length; i++) {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31
      noise[i] = (seed / 2 ** 31 - 0.5) * 0.4
    }
    const voiced = follow(noise).frames.filter((frame) => !Number.isNaN(frame.midi))
    assert.isBelow(voiced.length, 3)
  })

  it("follows a change of note within a couple of readings", () => {
    const { frames } = follow(sing(220, 330))
    const after = frames.filter((frame) => frame.time > REST + 1.1)
    assert.isAbove(after.length, 20)
    for (const frame of after) assert.closeTo(frame.midi, hzToMidi(330), 0.1)
  })
})

import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Option } from "effect"
import { ensurePitchModel, PITCH_MODEL } from "../src/karaoke/model.ts"
import { type RunSwiftF0, SWIFT_F0_HOP, SWIFT_F0_SAMPLE_RATE, swiftF0Track } from "../src/karaoke/swiftF0.ts"
import { isCurrentTracker, PITCH_TRACKER, pitchTrackOf, pitchTrackText } from "../src/karaoke/track.ts"

describe("SwiftF0's pitch track", () => {
  /**
   * Audio whose every hop starts with a marker of its frame number, and a
   * model that answers each frame of a window the pitch its marker names
   * (frame 100 + n Hz), voiced unless the frame is odd past 3000: so the
   * track shows whether each window's frames landed where they belong.
   */
  const frames = 4000
  const audio = new Float32Array(frames * SWIFT_F0_HOP + 100)
  for (let t = 0; t < frames; t++) audio[t * SWIFT_F0_HOP] = 0.01 + t * 1e-5
  const windows: Array<number> = []
  const run: RunSwiftF0 = async (window) => {
    windows.push(window.length)
    const count = Math.floor(window.length / SWIFT_F0_HOP)
    const pitch = new Float64Array(count)
    const confidence = new Float32Array(count)
    for (let k = 0; k < count; k++) {
      const frame = Math.round(((window[k * SWIFT_F0_HOP] ?? 0) - 0.01) / 1e-5)
      pitch[k] = 100 + frame
      confidence[k] = frame > 3000 && frame % 2 === 1 ? 0.2 : 0.9
    }
    return { pitch, confidence }
  }

  it("runs a long song in windows with context, each frame from its own place", async () => {
    const track = await swiftF0Track(audio, run)
    assert.strictEqual(track.frameRate, SWIFT_F0_SAMPLE_RATE / SWIFT_F0_HOP)
    assert.strictEqual(track.tracker, PITCH_TRACKER)
    assert.strictEqual(track.midi.length, frames)
    // Windows of 1875 frames, each with 11 frames before it and 10 after; the last to the end.
    assert.deepStrictEqual(windows, [
      (1875 + 10) * SWIFT_F0_HOP,
      (11 + 1875 + 10) * SWIFT_F0_HOP,
      audio.length - (2 * 1875 - 11) * SWIFT_F0_HOP
    ])
    for (const t of [0, 1874, 1875, 2500, 3000, 3998]) {
      assert.closeTo(track.midi[t] ?? Number.NaN, 69 + 12 * Math.log2((100 + t) / 440), 1e-4)
    }
    // Unsure frames are unvoiced: their pitch is kept apart, with how sure the tracker was of every frame.
    assert.isTrue(Number.isNaN(track.midi[3001] ?? 0))
    assert.closeTo(track.faint?.[3001] ?? Number.NaN, 69 + 12 * Math.log2(3101 / 440), 1e-4)
    assert.isTrue(Number.isNaN(track.faint?.[3000] ?? 0))
    assert.closeTo(track.confidence?.[3001] ?? 0, 0.2, 1e-6)
    assert.closeTo(track.confidence?.[3000] ?? 0, 0.9, 1e-6)
    assert.strictEqual(track.onset?.length, frames)
  })

  it("keeps silence unvoiced whatever the model says, and says what heard it in pitch.json", async () => {
    const quiet = new Float32Array(10 * SWIFT_F0_HOP)
    const loud: RunSwiftF0 = async (window) => {
      const count = Math.floor(window.length / SWIFT_F0_HOP)
      return { pitch: new Float64Array(count).fill(220), confidence: new Float32Array(count).fill(1) }
    }
    quiet.fill(0.2, 5 * SWIFT_F0_HOP)
    const track = await swiftF0Track(quiet, loud)
    assert.isTrue(Number.isNaN(track.midi[2] ?? 0))
    assert.closeTo(track.midi[7] ?? 0, 57, 1e-4)
    assert.closeTo(track.rms[7] ?? 0, 0.2, 1e-6)
    assert.strictEqual(track.confidence?.[2], 0)
    // The voice starting at frame 5 is the one onset.
    const onset = Array.from(track.onset ?? [])
    assert.isTrue(Math.max(...onset.slice(4, 8)) > 1 && Math.max(...onset.slice(0, 3)) === 0, `onsets ${onset}`)
    const back = pitchTrackOf(pitchTrackText(track))
    assert.isTrue(Option.isSome(back) && isCurrentTracker(back.value))
    const kept = Option.getOrThrow(back)
    assert.closeTo(kept.confidence?.[7] ?? 0, 1, 1e-6)
    assert.isTrue(Number.isNaN(kept.faint?.[7] ?? 0))
    assert.closeTo(kept.onset?.[5] ?? 0, track.onset?.[5] ?? 0, 0.005)
    // A SwiftF0 track from before it kept its confidence and onsets still loads, to be heard again.
    const { confidence: _, faint: __, onset: ___, ...older } = track
    const old = pitchTrackOf(pitchTrackText(older))
    assert.isTrue(Option.isSome(old) && !isCurrentTracker(old.value) && old.value.tracker === PITCH_TRACKER)
    // Tracks from before SwiftF0 say nothing of their tracker: YIN.
    const yin = pitchTrackOf(pitchTrackText({ frameRate: 100, midi: Float32Array.of(60), rms: Float32Array.of(0.1) }))
    assert.isTrue(Option.isSome(yin) && !isCurrentTracker(yin.value))
  })
})

describe("the pitch model", () => {
  const withDir = <A, E, R>(use: (dir: string) => Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "karaoke-pitch-model-"))),
      use,
      (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true }))
    )

  it.effect("is downloaded once, kept only when its hash is right", () =>
    withDir((dir) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const target = join(dir, "models", PITCH_MODEL.fileName)
        // Bytes of the right length but the wrong hash: refused, nothing kept.
        const wrong = new Uint8Array(PITCH_MODEL.bytes)
        const refused = yield* Effect.flip(ensurePitchModel(fs, target, async () => wrong))
        assert.include(refused.message, "not the one tested")
        assert.isFalse(yield* fs.exists(target))

        // The right bytes: kept where it was asked for, and used from there without downloading again.
        const right = new Uint8Array(PITCH_MODEL.bytes).fill(7)
        const hash = createHash("sha256").update(right).digest("hex")
        let downloads = 0
        const download = async () => {
          downloads++
          return right
        }
        assert.strictEqual(yield* ensurePitchModel(fs, target, download, hash), target)
        assert.deepStrictEqual(new Uint8Array(readFileSync(target)), right)
        assert.strictEqual(yield* ensurePitchModel(fs, target, download, hash), target)
        assert.strictEqual(downloads, 1)
        assert.deepStrictEqual(
          (yield* fs.readDirectory(join(dir, "models"))).filter((name) => name !== PITCH_MODEL.fileName),
          []
        )

        // A download that fails is a missing model.
        const failed = yield* Effect.flip(
          ensurePitchModel(fs, join(dir, "other.onnx"), async () => {
            throw new Error("offline")
          })
        )
        assert.include(failed.message, "offline")
      })
    ).pipe(Effect.provide(NodeServices.layer))
  )
})

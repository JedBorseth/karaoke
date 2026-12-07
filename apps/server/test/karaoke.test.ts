// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { mkdirSync, mkdtempSync, readdirSync, rmSync, truncateSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { type PrepStatus, QueueEntry, QueueEntryId, Song, SongId } from "@karaoke/api"
import { DateTime, Effect, FileSystem, Option, Path } from "effect"
import { isCurrentTrack, KARAOKE_VERSION, makeKaraokeCache, tracksToEvict, trackText } from "../src/karaoke/cache.ts"
import { parseDeviceSetting, parseGpus, pickDevice } from "../src/karaoke/device.ts"
import {
  ALIGN_MODEL,
  BASE_ALIGN_MODEL,
  checkAlignModel,
  checkModel,
  findAlignModel,
  KARAOKE_MODEL
} from "../src/karaoke/model.ts"
import { CHUNK, chunkStarts, STRIDE, separateVocals, weightAt } from "../src/karaoke/separate.ts"
import {
  FAILURE_RETRY_MS,
  initialState,
  nextSong,
  type PrepState,
  progressOf,
  readyToSing,
  samePreps,
  sameStatuses,
  spareBytes,
  statusesFor,
  statusesOf,
  statusOf,
  withPrep
} from "../src/karaoke/status.ts"
import { BINS, framesOf, makeStft, N_FFT, reflectPad } from "../src/karaoke/stft.ts"
import { pitchTrack, pitchTrackOf, pitchTrackText } from "../src/karaoke/track.ts"

/** A test signal: a few tones and some noise, deterministic. */
const signal = (length: number, seed: number): Float32Array => {
  const out = new Float32Array(length)
  let state = seed
  for (let i = 0; i < length; i++) {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    out[i] = 0.3 * Math.sin(i * 0.01 * seed) + 0.2 * Math.sin(i * 0.173) + 0.05 * (state / 2_147_483_648 - 0.5)
  }
  return out
}

/**
 * The largest difference between `a` and `b`, leaving out `edge` samples at
 * each end: Demucs's STFT drops the frames that reach past a chunk's ends,
 * so its first and last 1536 samples never come back whole (in Demucs too;
 * a song's chunks overlap, and their edges weigh almost nothing).
 */
const maxDifference = (a: Float32Array, b: Float32Array, edge = 0): number => {
  let most = 0
  for (let i = edge; i < a.length - edge; i++) {
    most = Math.max(most, Math.abs((a[i] ?? 0) - (b[i] ?? 0)))
  }
  return most
}

describe("stft", () => {
  it("reflectPad mirrors without repeating the edge sample", () => {
    const padded = reflectPad(Float32Array.from([1, 2, 3, 4]), 2, 3)
    assert.deepStrictEqual([...padded], [3, 2, 1, 2, 3, 4, 3, 2, 1])
  })

  it("has one frame per hop, rounded up", () => {
    assert.strictEqual(framesOf(CHUNK), 336)
    assert.strictEqual(framesOf(1024), 1)
    assert.strictEqual(framesOf(1025), 2)
  })

  it("gives back the audio the forward read (round trip)", () => {
    const stft = makeStft()
    const length = 20_000
    const left = signal(length, 3)
    const right = signal(length, 7)
    const spectrogram = stft.forward([left, right])
    assert.strictEqual(spectrogram.length, 4 * BINS * framesOf(length))
    const [backLeft, backRight] = stft.inverse(spectrogram, 2, length)
    assert.isDefined(backLeft)
    assert.isDefined(backRight)
    // Inside, only the dropped Nyquist bin is lost, which these barely use.
    assert.isBelow(maxDifference(left, backLeft, 1536), 1e-3)
    assert.isBelow(maxDifference(right, backRight, 1536), 1e-3)
  })

  it("puts a tone in its own bin, scaled as torch.stft normalizes", () => {
    const stft = makeStft()
    const bin = 64
    const length = N_FFT * 4
    const tone = new Float32Array(length)
    for (let i = 0; i < length; i++) tone[i] = Math.cos((2 * Math.PI * bin * i) / N_FFT)
    const spectrogram = stft.forward([tone])
    const frames = framesOf(length)
    const middle = Math.floor(frames / 2)
    const real = spectrogram[bin * frames + middle] ?? 0
    const imag = spectrogram[BINS * frames + bin * frames + middle] ?? 0
    // Σ w[n]·cos² = N/4 under a Hann window, over √N.
    assert.closeTo(Math.hypot(real, imag), N_FFT / 4 / Math.sqrt(N_FFT), 0.01)
  })
})

describe("separateVocals (chunk blending)", () => {
  it("overlaps chunks by a quarter and covers the whole song", () => {
    assert.deepStrictEqual(chunkStarts(1), [0])
    assert.deepStrictEqual(chunkStarts(CHUNK + 1), [0, STRIDE])
    const starts = chunkStarts(10 * CHUNK)
    assert.isAtLeast((starts.at(-1) ?? 0) + CHUNK, 10 * CHUNK)
  })

  it("weighs each chunk as a triangle, heaviest in the middle", () => {
    const half = Math.floor(CHUNK / 2)
    assert.closeTo(weightAt(0), 1 / half, 1e-12)
    assert.strictEqual(weightAt(half - 1), 1)
    assert.closeTo(weightAt(CHUNK - 1), 1 / half, 1e-12)
    assert.isBelow(weightAt(half + 1000), weightAt(half))
  })

  it("gives back the song from a model that answers the whole mix as vocals", async () => {
    const length = CHUNK + STRIDE + 12_345
    const song = { left: signal(length, 5), right: signal(length, 11) }
    const progress: Array<[number, number]> = []
    // Its spectral branch is the input spectrogram, its time branch silent.
    const vocals = await separateVocals(
      song,
      makeStft(),
      async (wave, spectrogram) => {
        assert.strictEqual(wave.length, 2 * CHUNK)
        return { spectrogram, wave: new Float32Array(wave.length) }
      },
      (done, total) => progress.push([done, total])
    )
    // Where chunks overlap, a chunk's lost edge weighs under 1%.
    assert.isBelow(maxDifference(vocals.left, song.left, 1536), 1e-2)
    assert.isBelow(maxDifference(vocals.right, song.right, 1536), 1e-2)
    assert.deepStrictEqual(progress, [
      [1, 3],
      [2, 3],
      [3, 3]
    ])
  })

  it("blends overlapping chunks back to the same level", async () => {
    const length = 3 * CHUNK
    const song = { left: new Float32Array(length), right: new Float32Array(length) }
    // Every chunk answers a constant: the weighted blend must keep it constant.
    const vocals = await separateVocals(song, makeStft(), async (wave) => ({
      spectrogram: new Float32Array(4 * BINS * framesOf(CHUNK)),
      wave: new Float32Array(wave.length).fill(0.25)
    }))
    assert.isBelow(maxDifference(vocals.left, new Float32Array(length).fill(0.25)), 1e-6)
    assert.isBelow(maxDifference(vocals.right, new Float32Array(length).fill(0.25)), 1e-6)
  })

  it("adds the time branch in, and pads a chunk past the end with silence", async () => {
    const length = 5000
    const song = { left: signal(length, 2), right: signal(length, 9) }
    const vocals = await separateVocals(song, makeStft(), async (wave) => ({
      spectrogram: new Float32Array(4 * BINS * framesOf(CHUNK)),
      wave: wave.map((sample) => sample * 0.5)
    }))
    for (let i = 0; i < length; i += 499) {
      assert.closeTo(vocals.left[i] ?? 0, (song.left[i] ?? 0) * 0.5, 1e-5)
      assert.closeTo(vocals.right[i] ?? 0, (song.right[i] ?? 0) * 0.5, 1e-5)
    }
  })
})

describe("pitch track", () => {
  it("finds a sung A3 and round-trips through pitch.json", () => {
    const rate = 44_100
    const length = rate * 2
    const tone = new Float32Array(length)
    for (let i = 0; i < length; i++) tone[i] = 0.5 * Math.sin((2 * Math.PI * 220 * i) / rate)
    const track = pitchTrack(tone, tone, rate)
    assert.closeTo(track.frameRate, 100.2, 0.1)
    const middle = track.midi[Math.floor(track.midi.length / 2)] ?? Number.NaN
    assert.closeTo(middle, 57, 0.1)
    const back = pitchTrackOf(pitchTrackText(track))
    assert.isTrue(Option.isSome(back))
    if (Option.isSome(back)) {
      assert.strictEqual(back.value.midi.length, track.midi.length)
      assert.closeTo(back.value.midi[Math.floor(track.midi.length / 2)] ?? Number.NaN, 57, 0.01)
    }
    assert.isTrue(Option.isNone(pitchTrackOf("not json")))
  })
})

describe("device", () => {
  const smi = "0, NVIDIA GeForce GTX 1060 3GB, 3072\n1, NVIDIA P104-100, 8192\n"

  it("reads nvidia-smi's GPU list", () => {
    assert.deepStrictEqual(parseGpus(smi), [
      { index: 0, name: "NVIDIA GeForce GTX 1060 3GB", memoryMiB: 3072 },
      { index: 1, name: "NVIDIA P104-100", memoryMiB: 8192 }
    ])
    assert.deepStrictEqual(parseGpus(""), [])
    assert.deepStrictEqual(parseGpus("No devices were found"), [])
  })

  it("reads KARAOKE_DEVICE", () => {
    assert.deepStrictEqual(parseDeviceSetting("auto"), Option.some("auto"))
    assert.deepStrictEqual(parseDeviceSetting(" CPU "), Option.some("cpu"))
    assert.deepStrictEqual(parseDeviceSetting("cuda:1"), Option.some({ _tag: "Cuda", deviceId: 1 }))
    assert.deepStrictEqual(parseDeviceSetting("gpu"), Option.none())
  })

  it("picks the biggest GPU with enough memory, else the CPU", () => {
    const gpus = parseGpus(smi)
    assert.deepStrictEqual(pickDevice("auto", gpus), { _tag: "Cuda", deviceId: 1 })
    assert.deepStrictEqual(pickDevice("auto", []), { _tag: "Cpu" })
    assert.deepStrictEqual(pickDevice("auto", gpus.slice(0, 1)), { _tag: "Cpu" })
    // Asked for by name, a small GPU is still tried (the runner falls back).
    assert.deepStrictEqual(pickDevice("cuda", gpus.slice(0, 1)), { _tag: "Cuda", deviceId: 0 })
    assert.deepStrictEqual(pickDevice({ _tag: "Cuda", deviceId: 0 }, gpus), { _tag: "Cuda", deviceId: 0 })
    assert.deepStrictEqual(pickDevice("cpu", gpus), { _tag: "Cpu" })
  })
})

describe("prep status", () => {
  const A = "aaaaaaaaaaa"
  const B = "bbbbbbbbbbb"
  const C = "ccccccccccc"
  const NOW = 1_000_000_000
  const state = (overrides: Partial<PrepState>): PrepState => ({
    ...initialState,
    queue: [A, B, C],
    model: { _tag: "Ready", path: "/models/m.onnx" },
    ...overrides
  })
  const entry = (id: string, videoId: string, prep?: PrepStatus) =>
    new QueueEntry({
      id: QueueEntryId.make(id),
      singer: "s",
      song: new Song({ videoId: SongId.make(videoId), title: "t", artists: [] }),
      queuedAt: DateTime.makeUnsafe("2026-12-06T20:00:00Z"),
      ...(prep !== undefined ? { prep } : {})
    })

  it("follows a song from download to ready", () => {
    assert.deepStrictEqual(statusOf(state({}), A, NOW), { _tag: "Downloading" })
    assert.deepStrictEqual(statusOf(state({ stored: new Set([A]) }), A, NOW), { _tag: "Queued" })
    assert.deepStrictEqual(
      statusOf(state({ stored: new Set([A]), working: Option.some({ videoId: A, progress: 0.4 }) }), A, NOW),
      { _tag: "Separating", progress: 0.4 }
    )
    assert.deepStrictEqual(statusOf(state({ stored: new Set([A]), ready: new Set([A]) }), A, NOW), { _tag: "Ready" })
  })

  it("shows a failure until it is old, and Unavailable without a model", () => {
    const failed = state({
      stored: new Set([A]),
      failures: new Map([[A, { kind: "Separation", message: "out of memory", at: NOW - 1000 }]])
    })
    assert.deepStrictEqual(statusOf(failed, A, NOW), { _tag: "Failed", message: "out of memory" })
    assert.deepStrictEqual(statusOf(failed, A, NOW + FAILURE_RETRY_MS), { _tag: "Queued" })
    const noModel = state({ ready: new Set([B]), model: { _tag: "Missing", message: "No model" } })
    assert.deepStrictEqual(statusOf(noModel, A, NOW), { _tag: "Unavailable", message: "No model" })
    // A track made before stays ready.
    assert.deepStrictEqual(statusOf(noModel, B, NOW), { _tag: "Ready" })
  })

  it("separates the queue's downloaded songs front first, one at a time", () => {
    const s = state({ stored: new Set([B, C]) })
    assert.deepStrictEqual(nextSong(s, NOW), Option.some(B))
    assert.deepStrictEqual(nextSong({ ...s, ready: new Set([B]) }, NOW), Option.some(C))
    assert.deepStrictEqual(nextSong({ ...s, working: Option.some({ videoId: B, progress: 0 }) }, NOW), Option.none())
    assert.deepStrictEqual(
      nextSong({ ...s, failures: new Map([[B, { kind: "Separation", message: "x", at: NOW }]]) }, NOW),
      Option.some(C)
    )
    assert.deepStrictEqual(nextSong({ ...s, model: { _tag: "Missing", message: "x" } }, NOW), Option.none())
    assert.deepStrictEqual(nextSong({ ...s, model: { _tag: "Unchecked" } }, NOW), Option.none())
  })

  it("gives each queue entry its song's status, and spots real changes", () => {
    const statuses = statusesOf(
      state({ stored: new Set([A]), working: Option.some({ videoId: A, progress: 0.5 }) }),
      NOW
    )
    const entries = withPrep([entry("1", A), entry("2", B), entry("3", "ddddddddddd")], statuses)
    assert.deepStrictEqual(
      entries.map((e) => e.prep),
      [{ _tag: "Separating", progress: 0.5 }, { _tag: "Downloading" }, undefined]
    )
    assert.strictEqual(entries[0]?.singer, "s")

    const same = new Map<string, PrepStatus>([[A, { _tag: "Separating", progress: 0.5 }]])
    assert.isTrue(sameStatuses(same, new Map([[A, { _tag: "Separating", progress: 0.5 }]])))
    assert.isFalse(sameStatuses(same, new Map([[A, { _tag: "Separating", progress: 0.6 }]])))
    assert.isFalse(sameStatuses(same, new Map([[A, { _tag: "Ready" }]])))
    assert.isFalse(sameStatuses(same, new Map()))
  })

  it("knows a song the worker hasn't seen queued yet as not downloaded", () => {
    assert.deepStrictEqual(
      [...statusesFor(state({ ready: new Set([A]) }), [A, B], NOW)],
      [
        [A, { _tag: "Ready" }],
        [B, { _tag: "Downloading" }]
      ]
    )
  })

  it("lets a song be sung once its track is ready, or never will be", () => {
    const sung = (prep?: PrepStatus) => readyToSing(entry("1", A, prep))
    assert.isTrue(sung())
    assert.isTrue(sung({ _tag: "Ready" }))
    assert.isTrue(sung({ _tag: "Failed", message: "boom" }))
    assert.isTrue(sung({ _tag: "Unavailable", message: "no model" }))
    assert.isFalse(sung({ _tag: "Downloading" }))
    assert.isFalse(sung({ _tag: "Queued" }))
    assert.isFalse(sung({ _tag: "Separating", progress: 0.9 }))
    // Its turn waits for its key change too, unless that failed (it plays in the original key).
    assert.isFalse(sung({ _tag: "ChangingKey", progress: 0.5 }))
    assert.isTrue(sung({ _tag: "KeyFailed", message: "no rubberband" }))
  })

  it("compares the prep statuses of two lists of entries", () => {
    const first = [entry("1", A, { _tag: "Separating", progress: 0.5 }), entry("2", B)]
    assert.isTrue(samePreps(first, [entry("1", A, { _tag: "Separating", progress: 0.5 }), entry("2", B)]))
    assert.isFalse(samePreps(first, [entry("1", A, { _tag: "Separating", progress: 0.6 }), entry("2", B)]))
    assert.isFalse(
      samePreps(first, [entry("1", A, { _tag: "Separating", progress: 0.5 }), entry("2", B, { _tag: "Queued" })])
    )
    assert.isFalse(samePreps(first, [entry("2", B), entry("1", A, { _tag: "Separating", progress: 0.5 })]))
    assert.isFalse(samePreps(first, first.slice(0, 1)))
    const changing = (progress: number) => [entry("1", A, { _tag: "ChangingKey", progress })]
    assert.isTrue(samePreps(changing(0.2), changing(0.2)))
    assert.isFalse(samePreps(changing(0.2), changing(0.3)))
    assert.isFalse(
      samePreps(
        [entry("1", A, { _tag: "KeyFailed", message: "a" })],
        [entry("1", A, { _tag: "KeyFailed", message: "b" })]
      )
    )
  })

  it("reads the runner's progress lines", () => {
    assert.deepStrictEqual(progressOf("progress 3 12"), Option.some(0.25))
    assert.deepStrictEqual(progressOf("progress 0 0"), Option.none())
    assert.deepStrictEqual(progressOf("some warning"), Option.none())
  })

  it("counts available memory and half the free swap", () => {
    const meminfo = ["MemTotal:       16000000 kB", "MemAvailable:    2000000 kB", "SwapFree:        4000000 kB"].join(
      "\n"
    )
    assert.deepStrictEqual(spareBytes(meminfo), Option.some(4_000_000 * 1024))
    assert.deepStrictEqual(spareBytes("nothing here"), Option.none())
  })
})

describe("track cache", () => {
  it("counts only a track of this version", () => {
    assert.isTrue(isCurrentTrack(trackText("abcdefghijk", 1, "cuda:0")))
    assert.isFalse(
      isCurrentTrack(JSON.stringify({ version: KARAOKE_VERSION + 1, videoId: "x", madeAt: 1, device: "cpu" }))
    )
    assert.isFalse(isCurrentTrack("not json"))
  })

  it("evicts the least recently used until under 90% of the cap, never a protected one", () => {
    const tracks = [
      { videoId: "a", size: 40, usedAt: 3 },
      { videoId: "b", size: 40, usedAt: 1 },
      { videoId: "c", size: 40, usedAt: 2 }
    ]
    const none = new Set<string>()
    assert.deepStrictEqual(tracksToEvict(tracks, 200, none), [])
    assert.deepStrictEqual(
      tracksToEvict(tracks, 100, none).map((t) => t.videoId),
      ["b"]
    )
    assert.deepStrictEqual(
      tracksToEvict(tracks, 80, none).map((t) => t.videoId),
      ["b", "c"]
    )
    assert.deepStrictEqual(
      tracksToEvict(tracks, 80, new Set(["b"])).map((t) => t.videoId),
      ["c", "a"]
    )
    // Everything protected: over the cap, but nothing goes.
    assert.deepStrictEqual(tracksToEvict(tracks, 10, new Set(["a", "b", "c"])), [])
  })

  it.effect("keeps a made track, serves its files, evicts the oldest unqueued one, and clears leftovers", () =>
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "karaoke-cache-"))),
        (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true }))
      )
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      // Three tracks of about 230 bytes (with track.json) under a 600-byte cap.
      const cache = makeKaraokeCache(fs, path, directory, 600)
      const songs = [
        ["inqueueoldx", 1000],
        ["unqueuedxxx", 2000],
        ["newnewnewne", 3000]
      ] as const
      for (const [videoId, usedAt] of songs) {
        mkdirSync(cache.partFolder(videoId))
        writeFileSync(join(cache.partFolder(videoId), "instrumental.m4a"), new Uint8Array(100))
        writeFileSync(join(cache.partFolder(videoId), "vocals.m4a"), new Uint8Array(50))
        assert.isFalse(yield* cache.isReady(videoId))
        assert.isTrue(Option.isNone(yield* cache.file(videoId, "vocals")))
        yield* cache.keep(videoId, usedAt, "cpu")
        assert.isTrue(yield* cache.isReady(videoId))
        utimesSync(join(directory, videoId, "track.json"), usedAt / 1000, usedAt / 1000)
      }
      const vocals = yield* cache.file("newnewnewne", "vocals")
      assert.deepStrictEqual(
        Option.map(vocals, (file) => file.size),
        Option.some(50)
      )

      mkdirSync(cache.partFolder("strayxxxxxx"))
      yield* cache.dropStrays
      // The oldest is still queued; serving `newnewnewne` above marked it used now.
      const evicted = yield* cache.evict(new Set(["inqueueoldx"]))
      assert.deepStrictEqual(evicted, ["unqueuedxxx"])
      assert.deepStrictEqual(readdirSync(directory).sort(), ["inqueueoldx", "newnewnewne"])
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("keeps every made track for good without a cap", () =>
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "karaoke-cache-"))),
        (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true }))
      )
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const cache = makeKaraokeCache(fs, path, directory, Number.POSITIVE_INFINITY)
      for (const videoId of ["oldoldoldol", "newnewnewne"]) {
        mkdirSync(cache.partFolder(videoId))
        writeFileSync(join(cache.partFolder(videoId), "instrumental.m4a"), new Uint8Array(100))
        yield* cache.keep(videoId, 1000, "cpu")
      }
      assert.deepStrictEqual(yield* cache.evict(new Set()), [])
      assert.deepStrictEqual(readdirSync(directory).sort(), ["newnewnewne", "oldoldoldol"])
    }).pipe(Effect.provide(NodeServices.layer))
  )
})

describe("model", () => {
  it.effect("finds the model only when it is there and the right size", () =>
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "karaoke-model-"))),
        (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true }))
      )
      const fs = yield* FileSystem.FileSystem
      const model = join(directory, KARAOKE_MODEL.fileName)
      const missing = yield* Effect.flip(checkModel(fs, model))
      assert.include(missing.message, "export-karaoke-model.sh")
      writeFileSync(model, "not a model")
      const wrongSize = yield* Effect.flip(checkModel(fs, model))
      assert.include(wrongSize.message, "11 bytes")

      const alignModel = join(directory, ALIGN_MODEL.fileName)
      const noAlign = yield* Effect.flip(checkAlignModel(fs, alignModel))
      assert.include(noAlign.message, "export-align-model.sh")
      writeFileSync(alignModel, "not a model either")
      assert.include((yield* Effect.flip(checkAlignModel(fs, alignModel))).message, "18 bytes")
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect('aligns with "large" when it is exported, else with "base"', () =>
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "karaoke-model-"))),
        (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true }))
      )
      const fs = yield* FileSystem.FileSystem
      // Sparse files of the models' sizes.
      const exported = (spec: { readonly fileName: string; readonly bytes: number }) => {
        const file = join(directory, spec.fileName)
        writeFileSync(file, "")
        truncateSync(file, spec.bytes)
        return file
      }
      assert.include((yield* Effect.flip(findAlignModel(fs, directory))).message, ALIGN_MODEL.fileName)
      const base = exported(BASE_ALIGN_MODEL)
      assert.deepStrictEqual(yield* findAlignModel(fs, directory), { path: base, name: BASE_ALIGN_MODEL.name })
      const large = exported(ALIGN_MODEL)
      assert.deepStrictEqual(yield* findAlignModel(fs, directory), { path: large, name: ALIGN_MODEL.name })
      // A path asked for is either model, by its size.
      assert.deepStrictEqual(yield* checkAlignModel(fs, base), { path: base, name: BASE_ALIGN_MODEL.name })
    }).pipe(Effect.provide(NodeServices.layer))
  )
})

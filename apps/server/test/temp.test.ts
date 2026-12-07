import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Option, Path } from "effect"
import { makeKaraokeCache } from "../src/karaoke/cache.ts"
import {
  dropStrayTemps,
  isProcessAlive,
  isStrayTemp,
  isTemp,
  TEMP_MAX_AGE_MS,
  tempPath,
  tempPid,
  thisProcess
} from "../src/karaoke/temp.ts"

/** Past Linux's largest pid, so never a running process. */
const GONE_PID = 2 ** 23
const LIVE_PID = process.ppid

const tempDirectory = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "karaoke-temp-"))),
  (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true }))
)

describe("temps", () => {
  it("names a temp after the process that writes it", () => {
    const name = tempPath("/data/keys/abc/2.original.m4a", { pid: 4321, token: "beef01" })
    assert.strictEqual(name, "/data/keys/abc/2.original.m4a.4321-beef01.part")
    assert.isTrue(isTemp(name))
    assert.deepStrictEqual(tempPid(name), Option.some(4321))
    // An older server's plain `.part` names no writer.
    assert.isTrue(isTemp("2.original.m4a.part"))
    assert.isTrue(Option.isNone(tempPid("2.original.m4a.part")))
    assert.isFalse(isTemp("2.original.m4a"))
    // Two servers (or two runs of one in a container, both pid 1) never share a temp.
    assert.notStrictEqual(tempPath("a", { pid: 1, token: "aa" }), tempPath("a", { pid: 1, token: "bb" }))
  })

  it("is a leftover when its writer is gone, is this process from an earlier run, or it is too old", () => {
    const isAlive = (pid: number) => pid === 200
    const stray = (name: string, ageMs = 0) => isStrayTemp({ name, ageMs, self: 100, isAlive })
    // Another server that is still stopping keeps writing its own.
    assert.isFalse(stray("x.m4a.200-ab.part"))
    assert.isTrue(stray("x.m4a.300-ab.part"))
    // Same pid as this process, which hasn't started anything yet: an earlier run (a container's pid 1).
    assert.isTrue(stray("x.m4a.100-ab.part"))
    assert.isTrue(stray("x.m4a.200-ab.part", TEMP_MAX_AGE_MS + 1))
    assert.isTrue(stray("x.m4a.part"))
    assert.isFalse(stray("x.m4a"))
  })

  it("tells a running process from one that is gone", () => {
    assert.isTrue(isProcessAlive(process.pid))
    assert.isTrue(isProcessAlive(LIVE_PID))
    assert.isFalse(isProcessAlive(GONE_PID))
  })

  it.effect("sweeps up only what a process that is gone left behind", () =>
    Effect.gen(function* () {
      const directory = yield* tempDirectory
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const ours = tempPath(join(directory, "1.original.m4a"), thisProcess)
      const gone = tempPath(join(directory, "2.original.m4a"), { pid: GONE_PID, token: "aa" })
      const stopping = tempPath(join(directory, "3.original.m4a"), { pid: LIVE_PID, token: "bb" })
      const stale = tempPath(join(directory, "4.original.m4a"), { pid: LIVE_PID, token: "cc" })
      for (const file of [ours, gone, stopping, stale]) writeFileSync(file, "half")
      const old = (Date.now() - TEMP_MAX_AGE_MS - 60_000) / 1000
      utimesSync(stale, old, old)
      writeFileSync(join(directory, "5.original.m4a"), "done")
      mkdirSync(tempPath(join(directory, "songfolder"), { pid: GONE_PID, token: "dd" }))

      yield* dropStrayTemps(fs, path, directory)
      assert.deepStrictEqual(readdirSync(directory).sort(), [path.basename(stopping), "5.original.m4a"].sort())
    }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("keeps each server's track being made in a folder of its own", () =>
    Effect.gen(function* () {
      const directory = yield* tempDirectory
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const stopping = makeKaraokeCache(fs, path, directory, 1000, { pid: LIVE_PID, token: "aa" })
      const restarted = makeKaraokeCache(fs, path, directory, 1000)
      assert.notStrictEqual(stopping.partFolder("songsongson"), restarted.partFolder("songsongson"))

      mkdirSync(stopping.partFolder("songsongson"))
      writeFileSync(join(stopping.partFolder("songsongson"), "instrumental.m4a"), "old")
      mkdirSync(restarted.partFolder("songsongson"))
      writeFileSync(join(restarted.partFolder("songsongson"), "instrumental.m4a"), "new")
      yield* restarted.keep("songsongson", 1000, "cpu")
      assert.isTrue(yield* restarted.isReady("songsongson"))
      // The stopping server's folder is its own to finish with or drop.
      yield* restarted.dropStrays
      assert.deepStrictEqual(
        readdirSync(directory).sort(),
        [path.basename(stopping.partFolder("songsongson")), "songsongson"].sort()
      )
    }).pipe(Effect.provide(NodeServices.layer))
  )
})

import { randomBytes } from "node:crypto"
import { Array as Arr, Effect, type FileSystem, Option, type Path } from "effect"

/*
 * Files and folders being written (a key render, a song's separated track)
 * go aside under a name of their own, then are renamed into place whole.
 * The name says which server process writes it: `<target>.<pid>-<token>.part`.
 * A restarted server may come up while the old one is still stopping, so
 * the two never write to the same path, and the new one only sweeps up what
 * a process that is gone left behind.
 */

const TEMP_SUFFIX = ".part"
/** No job writes for longer than this (separation gives up at 40 minutes): older temps are leftovers. */
export const TEMP_MAX_AGE_MS = 60 * 60 * 1000

/** Who writes a temp: a process and a token of its own (a container's server is often pid 1 each run). */
export interface TempOwner {
  readonly pid: number
  readonly token: string
}

/** This process, as the owner of the temps it writes. */
export const thisProcess: TempOwner = { pid: process.pid, token: randomBytes(4).toString("hex") }

/** Where `target` is written by `owner` before it is renamed into place. */
export const tempPath = (target: string, owner: TempOwner): string =>
  `${target}.${owner.pid}-${owner.token}${TEMP_SUFFIX}`

/** Whether a file or folder name is a temp, of this version or an older one (plain `<target>.part`). */
export const isTemp = (name: string): boolean => name.endsWith(TEMP_SUFFIX)

/** The process that writes a temp, from its name; none for an older plain `.part`. */
export const tempPid = (name: string): Option.Option<number> => {
  const match = /\.(\d+)-[0-9a-f]+\.part$/.exec(name)
  return match === null ? Option.none() : Option.some(Number(match[1]))
}

/**
 * Whether a temp found at startup is a leftover: its writer is gone, it
 * shares this process's pid (so it is from an earlier run), it is older
 * than any job runs, or it has no writer in its name. A temp another live
 * process is still writing (a server that is stopping) is left to it.
 */
export const isStrayTemp = (temp: {
  readonly name: string
  readonly ageMs: number
  readonly self: number
  readonly isAlive: (pid: number) => boolean
}): boolean =>
  isTemp(temp.name) &&
  (temp.ageMs > TEMP_MAX_AGE_MS ||
    Option.match(tempPid(temp.name), {
      onNone: () => true,
      onSome: (pid) => pid === temp.self || !temp.isAlive(pid)
    }))

/** Whether a process is running (one that isn't ours to signal still is). */
export const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM"
  }
}

/** Removes the leftover temps (`isStrayTemp`) directly in `directory`. */
export const dropStrayTemps = (fs: FileSystem.FileSystem, path: Path.Path, directory: string): Effect.Effect<void> =>
  Effect.gen(function* () {
    const now = Date.now()
    const names = Arr.filter(yield* fs.readDirectory(directory), isTemp)
    yield* Effect.forEach(
      names,
      (name) =>
        Effect.gen(function* () {
          const full = path.join(directory, name)
          const modified = yield* fs.stat(full).pipe(
            Effect.map((info) =>
              Option.getOrElse(
                Option.map(info.mtime, (date) => date.getTime()),
                () => now
              )
            ),
            Effect.orElseSucceed(() => now)
          )
          if (isStrayTemp({ name, ageMs: now - modified, self: thisProcess.pid, isAlive: isProcessAlive })) {
            yield* Effect.ignore(fs.remove(full, { recursive: true, force: true }))
          }
        }),
      { discard: true }
    )
  }).pipe(Effect.ignore)

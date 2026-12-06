import { describe, expect, it } from "@effect/vitest"
import { type PrepStatus, QueueEntry, QueueEntryId, Song, SongId } from "@karaoke/api"
import { DateTime, Option, Schema } from "effect"
import {
  durationOf,
  hasRubberband,
  initialKeyState,
  KEY_FAILURE_RETRY_MS,
  type KeyState,
  keyStatusOf,
  nextRender,
  parseRenderFile,
  pitchRatio,
  progressFraction,
  progressSecondsOf,
  renderArgs,
  renderFile,
  renderId,
  rendersToEvict,
  rubberbandFilter,
  sourceOf,
  wantedRenders,
  withKeys
} from "../src/karaoke/keys.ts"

const A = SongId.make("aaaaaaaaaaa")
const B = SongId.make("bbbbbbbbbbb")
const NOW = 10_000_000

const entry = (id: string, videoId: SongId, keyShift: number, prep?: PrepStatus) =>
  new QueueEntry({
    id: QueueEntryId.make(id),
    singer: id,
    song: new Song({ videoId, title: videoId, artists: [] }),
    queuedAt: DateTime.makeUnsafe(0),
    keyShift,
    ...(prep === undefined ? {} : { prep })
  })

const ready: PrepStatus = { _tag: "Ready" }
const state = (overrides: Partial<KeyState> = {}): KeyState => ({
  ...initialKeyState,
  rubberband: { _tag: "Ready" },
  ...overrides
})

describe("key change: files and ffmpeg", () => {
  it("names each render by song, key and source, under the song's folder", () => {
    const render = { videoId: A, keyShift: -3, source: "instrumental" } as const
    expect(renderId(render)).toBe(`${A}/-3.instrumental`)
    expect(renderFile(render)).toEqual([A, "-3.instrumental.m4a"])
    expect(renderFile({ videoId: A, keyShift: 2, source: "original" })).toEqual([A, "2.original.m4a"])
  })

  it("reads render files back, and nothing else", () => {
    expect(parseRenderFile(A, "-3.instrumental.m4a")).toEqual(
      Option.some({ videoId: A, keyShift: -3, source: "instrumental" })
    )
    expect(parseRenderFile(A, "6.original.m4a")).toEqual(Option.some({ videoId: A, keyShift: 6, source: "original" }))
    expect(parseRenderFile(A, "2.instrumental.m4a.part")).toEqual(Option.none())
    expect(parseRenderFile(A, "0.instrumental.m4a")).toEqual(Option.none())
    expect(parseRenderFile(A, "2.vocals.m4a")).toEqual(Option.none())
  })

  it("moves pitch by equal-tempered semitones", () => {
    expect(pitchRatio(0)).toBe(1)
    expect(pitchRatio(12)).toBe(2)
    expect(pitchRatio(-12)).toBe(0.5)
    expect(pitchRatio(2)).toBeCloseTo(1.122462, 6)
  })

  it("builds the rubberband filter, keeping formants for vocals", () => {
    expect(rubberbandFilter(2, { formant: false })).toBe("rubberband=pitch=1.122462048:transients=crisp")
    expect(rubberbandFilter(-3, { formant: true })).toBe(
      "rubberband=pitch=0.840896415:transients=crisp:formant=preserved"
    )
  })

  it("renders to AAC in MP4 with progress on stdout", () => {
    const args = renderArgs({ input: "in.m4a", output: "out.m4a.part", semitones: 2, formant: false })
    expect(args).toContain("in.m4a")
    expect(args.at(-1)).toBe("out.m4a.part")
    expect(args.slice(args.indexOf("-af"), args.indexOf("-af") + 2)).toEqual([
      "-af",
      "rubberband=pitch=1.122462048:transients=crisp"
    ])
    expect(args.slice(args.indexOf("-f"), args.indexOf("-f") + 2)).toEqual(["-f", "mp4"])
    expect(args.slice(args.indexOf("-progress"), args.indexOf("-progress") + 2)).toEqual(["-progress", "pipe:1"])
  })

  it("finds rubberband in ffmpeg's filter list", () => {
    const filters = [
      "Filters:",
      " ... aresample          A->A       Resample audio data.",
      " ..C rubberband        A->A       Apply time-stretching and pitch-shifting."
    ].join("\n")
    expect(hasRubberband(filters)).toBe(true)
    expect(hasRubberband(filters.replace(/rubberband/g, "atempo"))).toBe(false)
  })

  it("reads the input's duration and the output's progress from ffmpeg", () => {
    expect(durationOf("  Duration: 00:04:10.94, start: 0.000000, bitrate: 130 kb/s")).toEqual(Option.some(250.94))
    expect(durationOf("Duration: 01:00:00.00, start")).toEqual(Option.some(3600))
    expect(durationOf("Stream #0:0: Audio: aac")).toEqual(Option.none())
    expect(progressSecondsOf("out_time_us=125469025")).toEqual(Option.some(125.469025))
    expect(progressSecondsOf("out_time=00:02:05.469025")).toEqual(Option.none())
    expect(progressFraction(125.469, 250.94)).toBe(0.49)
    expect(progressFraction(300, 250)).toBe(1)
    expect(progressFraction(10, 0)).toBe(0)
  })
})

describe("key change: LRU cache", () => {
  const render = (id: string, size: number, usedAt: number) => ({ id, size, usedAt })

  it("keeps everything under the cap", () => {
    expect(rendersToEvict([render("a", 40, 1), render("b", 50, 2)], 100, new Set())).toEqual([])
  })

  it("drops the least recently used until 90% of the cap, never a protected one", () => {
    const cached = [render("old", 40, 1), render("queued", 40, 0), render("mid", 40, 2), render("new", 40, 3)]
    expect(rendersToEvict(cached, 100, new Set(["queued"])).map((r) => r.id)).toEqual(["old", "mid"])
    expect(rendersToEvict(cached, 150, new Set()).map((r) => r.id)).toEqual(["queued"])
  })
})

describe("key change: validation", () => {
  // As JSON, the way clients send and receive it.
  const decodeEntry = Schema.decodeUnknownOption(Schema.toCodecJson(QueueEntry))
  const encoded = (keyShift?: unknown) => ({
    id: "e1",
    singer: "Ana",
    song: { videoId: A, title: "A", artists: [] },
    queuedAt: "1970-01-01T00:00:00.000Z",
    ...(keyShift === undefined ? {} : { keyShift })
  })

  it("takes whole semitones from -6 to +6, and 0 when an older payload leaves it out", () => {
    expect(Option.map(decodeEntry(encoded(-6)), (e) => e.keyShift)).toEqual(Option.some(-6))
    expect(Option.map(decodeEntry(encoded(6)), (e) => e.keyShift)).toEqual(Option.some(6))
    expect(Option.map(decodeEntry(encoded()), (e) => e.keyShift)).toEqual(Option.some(0))
    expect(decodeEntry(encoded(7))).toEqual(Option.none())
    expect(decodeEntry(encoded(-7))).toEqual(Option.none())
    expect(decodeEntry(encoded(1.5))).toEqual(Option.none())
  })

  it("always sends the key", () => {
    const sent = Schema.encodeSync(Schema.toCodecJson(QueueEntry))(entry("e1", A, 0))
    expect(sent).toMatchObject({ keyShift: 0 })
  })
})

describe("key change: prep status", () => {
  it("moves the instrumental once separated, and the original when there won't be one", () => {
    expect(sourceOf(ready)).toEqual(Option.some("instrumental"))
    expect(sourceOf({ _tag: "Unavailable", message: "no model" })).toEqual(Option.some("original"))
    expect(sourceOf({ _tag: "Failed", message: "boom" })).toEqual(Option.some("original"))
    expect(sourceOf(undefined)).toEqual(Option.some("original"))
    expect(sourceOf({ _tag: "Separating", progress: 0.5 })).toEqual(Option.none())
    expect(sourceOf({ _tag: "Downloading" })).toEqual(Option.none())
  })

  it("wants one render per song, key and source, in queue order, once separation settles", () => {
    const entries = [
      entry("1", A, 2, ready),
      entry("2", B, 0, ready),
      entry("3", B, -3, { _tag: "Queued" }),
      entry("4", A, 2, ready),
      entry("5", B, -3, { _tag: "Unavailable", message: "no model" })
    ]
    expect(wantedRenders(entries).map(renderId)).toEqual([`${A}/2.instrumental`, `${B}/-3.original`])
  })

  it("folds the render into the entry's prep status", () => {
    const shifted = entry("1", A, 2, ready)
    const id = `${A}/2.instrumental`
    expect(keyStatusOf(state(), entry("0", A, 0, ready), NOW)).toEqual(ready)
    expect(keyStatusOf(state(), entry("1", A, 2, { _tag: "Separating", progress: 0.3 }), NOW)).toEqual({
      _tag: "Separating",
      progress: 0.3
    })
    expect(keyStatusOf(state(), shifted, NOW)).toEqual({ _tag: "ChangingKey", progress: 0 })
    expect(keyStatusOf(state({ working: Option.some({ id, progress: 0.4 }) }), shifted, NOW)).toEqual({
      _tag: "ChangingKey",
      progress: 0.4
    })
    expect(keyStatusOf(state({ rendered: new Set([id]) }), shifted, NOW)).toEqual(ready)
    expect(
      keyStatusOf(state({ failures: new Map([[id, { message: "ffmpeg broke", at: NOW - 1000 }]]) }), shifted, NOW)
    ).toEqual({ _tag: "KeyFailed", message: "ffmpeg broke" })
    expect(
      keyStatusOf(
        state({ failures: new Map([[id, { message: "ffmpeg broke", at: NOW - KEY_FAILURE_RETRY_MS }]]) }),
        shifted,
        NOW
      )
    ).toEqual({ _tag: "ChangingKey", progress: 0 })
    expect(keyStatusOf(state({ rubberband: { _tag: "Missing", message: "no rubberband" } }), shifted, NOW)).toEqual({
      _tag: "KeyFailed",
      message: "no rubberband"
    })
  })

  it("leaves entries without a key change as they are", () => {
    const entries = [entry("0", A, 0, ready), entry("1", A, 2, ready)]
    const folded = withKeys(entries, state(), NOW)
    expect(folded[0]).toBe(entries[0])
    expect(folded[1]?.prep).toEqual({ _tag: "ChangingKey", progress: 0 })
    expect(folded[1]?.keyShift).toBe(2)
  })

  it("renders the queue's keys front first, one at a time, skipping recent failures", () => {
    const wanted = wantedRenders([entry("1", A, 2, ready), entry("2", B, -1, ready)])
    const first = renderId({ videoId: A, keyShift: 2, source: "instrumental" })
    expect(Option.map(nextRender(state({ wanted }), NOW), renderId)).toEqual(Option.some(first))
    expect(
      Option.map(nextRender(state({ wanted, rendered: new Set([first]) }), NOW), renderId),
      "the next one once the first is on disk"
    ).toEqual(Option.some(`${B}/-1.instrumental`))
    expect(
      Option.map(nextRender(state({ wanted, failures: new Map([[first, { message: "x", at: NOW }]]) }), NOW), renderId)
    ).toEqual(Option.some(`${B}/-1.instrumental`))
    expect(nextRender(state({ wanted, working: Option.some({ id: first, progress: 0 }) }), NOW)).toEqual(Option.none())
    expect(nextRender(state({ wanted, rubberband: { _tag: "Missing", message: "no" } }), NOW)).toEqual(Option.none())
  })
})

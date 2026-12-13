import { Component } from "@effect/ui"
import { HtmlLocator, HtmlPlay, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story, TestHost } from "@effect/ui/testing"
import { assert, describe, it } from "@effect/vitest"
import type { Chart, Lyrics } from "@karaoke/api"
import { Effect, Exit, Layer, Option, Scope, Stream } from "effect"
import { KeyValueStore } from "effect/persistence"
import { MicInput } from "../audio/MicInput.ts"
import { defaultMicSettings } from "../audio/MicSettings.ts"
import { chartLines, timedLines } from "../domain/LyricTiming.ts"
import type { EngineStatus, PlaybackState } from "../domain/Playback.ts"
import { LiveQueue } from "../queries/LiveQueue.ts"
import { PartyInfo } from "../queries/PartyInfo.ts"
import { SongChart } from "../queries/SongChart.ts"
import { SongLyrics } from "../queries/SongLyrics.ts"
import { africa, believin, countingIn, entry, prayer, queueState, singing } from "../testing/fixtures.ts"
import { AudioEngine, MicInputFromEngine } from "./audio/AudioEngine.ts"
import {
  AdjustAvOffset,
  PausePlayback,
  PlaybackStatus,
  PlayTrack,
  ResumePlayback,
  SeekPlayback,
  StopPlayback,
  UnlockAudio
} from "./audio/Playback.ts"
import { FollowSongClock } from "./FollowSongClock.ts"
import { qrPath } from "./QrCode.ts"
import { StageDirector } from "./StagePlayback.ts"
import { LiveScoring } from "./scoring/LiveScoring.ts"
import { OpenScoringMics, RecordTakeScores } from "./scoring/TvScoring.ts"
import { SongShows } from "./show/SongShows.ts"
import {
  countdownSeconds,
  idleLyric,
  SendPlayerReport,
  scoringKeyShift,
  TvShellMessage,
  TvShellNoDeps,
  WaitBeforeHidingOffset
} from "./TvShell.ts"

const joinUrl = "http://192.168.1.20:3000/"
const nowSinging = HtmlLocator.role("region", { name: "Now singing" })
const upNext = HtmlLocator.role("region", { name: "Up next" })
const lyricsPanel = HtmlLocator.role("region", { name: "Lyrics" })

const status = (playback: PlaybackState, overrides: Partial<EngineStatus> = {}): EngineStatus => ({
  playback,
  suspended: false,
  avOffsetMs: 0,
  ...overrides
})
const idle = status({ _tag: "Idle" })
const playing = (trackId: string, videoId = africa.videoId): EngineStatus =>
  status({ _tag: "Playing", trackId, videoId, source: "original", keyShift: 0, durationSeconds: 240 })

const africaLyrics: Lyrics = {
  text: "I hear the drums echoing tonight\nBut she hears only whispers",
  source: "LRCLIB",
  lines: [
    { startSeconds: 12, text: "I hear the drums echoing tonight", words: [] },
    { startSeconds: 16, text: "But she hears only whispers", words: [] }
  ]
}

/** Africa's chart: its first line timed word by word against the vocals. */
const africaChart: Chart = {
  videoId: africa.videoId,
  keyShift: 0,
  tuning: 0,
  low: 57,
  high: 64,
  notes: [
    { startSeconds: 11.8, endSeconds: 12.4, midi: 57 },
    { startSeconds: 12.5, endSeconds: 13.6, midi: 64 }
  ],
  lines: [
    {
      startSeconds: 11.8,
      endSeconds: 13.6,
      words: [
        { startSeconds: 11.8, endSeconds: 12.1, text: "I" },
        { startSeconds: 12.1, endSeconds: 12.5, text: "hear" },
        { startSeconds: 12.5, endSeconds: 12.8, text: "the" },
        { startSeconds: 12.8, endSeconds: 13.1, text: "drums" },
        { startSeconds: 13.1, endSeconds: 13.6, text: "echoing" }
      ],
      firstNote: 0,
      noteCount: 2
    }
  ]
}

/** The panel's mount with nobody singing. */
const idleMount = FollowSongClock({ videoId: null, lines: [] })

describe("TvShell", () => {
  it.effect("shows who's singing and who's next", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvShellNoDeps, { joinUrl })
      s.expectMount(idleMount)
        .loaded("playback", idle)
        .loaded(
          "queue",
          singing([entry("e1", "Jed", africa), entry("e2", "Josh", believin), entry("e3", "Ana", prayer)])
        )
        .expectMount(FollowSongClock({ videoId: africa.videoId, lines: [] }))
        .loadFailed("lyrics", "NotFound")
        .loadFailed("chart", "NotReady")
        .expect(Locator.inside(nowSinging, HtmlLocator.role("heading", { name: "Jed" })))
        .toExist()
        .expect(Locator.inside(nowSinging, Locator.text("Africa")))
        .toExist()
        .expect(Locator.inside(nowSinging, Locator.text("Toto")))
        .toExist()
        .expect(Locator.inside(upNext, Locator.tag("li")))
        .toHaveCount(2)
        .expect(Locator.inside(upNext, Locator.text("Josh")))
        .toExist()
        // How to join is its own panel (TvJoin.test.ts).
        .expect(HtmlLocator.role("alert"))
        .toBeAbsent()
    })
  )

  it.effect("shows the lyrics of the song on stage, wiped in time", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvShellNoDeps, { joinUrl })
      s.expectMount(idleMount)
        .loaded("playback", idle)
        .loaded("queue", singing([entry("e1", "Jed", africa)]))
        .expectMount(FollowSongClock({ videoId: africa.videoId, lines: [] }))
        .expect(Locator.inside(lyricsPanel, Locator.text("Finding the lyrics…")))
        .toExist()
        .loaded("lyrics", africaLyrics)
        .loadFailed("chart", "NotReady")
        .expectMount(FollowSongClock({ videoId: africa.videoId, lines: timedLines(africaLyrics.lines, 240) }))
        .expect(Locator.inside(lyricsPanel, Locator.tag("li")))
        .toHaveCount(2)
        .expect(Locator.inside(lyricsPanel, Locator.text("drums")))
        .toHaveAttributes({ "data-word": "" })
        .loaded("playback", status({ _tag: "Loading", trackId: "e1", videoId: africa.videoId }))
        .expect(HtmlLocator.role("status"))
        .toHaveText("Getting the song ready…")
        .loaded("playback", playing("e1"))
        .expect(HtmlLocator.role("status"))
        .toBeAbsent()
        .expect(HtmlLocator.role("progressbar", { name: "Song progress" }))
        .toExist()
    })
  )

  it.effect("wipes the words as the song's chart times them, once it has one", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvShellNoDeps, { joinUrl })
      s.expectMount(idleMount)
        .loaded("playback", idle)
        .loaded("queue", singing([entry("e1", "Jed", africa)]))
        .expectMount(FollowSongClock({ videoId: africa.videoId, lines: [] }))
        .loaded("lyrics", africaLyrics)
        .expectMount(FollowSongClock({ videoId: africa.videoId, lines: timedLines(africaLyrics.lines, 240) }))
        .loaded("chart", africaChart)
        .expectMount(FollowSongClock({ videoId: africa.videoId, lines: chartLines(africaChart) }))
        .expect(Locator.inside(lyricsPanel, Locator.tag("li")))
        .toHaveCount(1)
        .expect(Locator.inside(lyricsPanel, Locator.text("echoing")))
        .toHaveAttributes({ "data-word": "" })
    })
  )

  it.effect("credits the person who charted the song by hand", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvShellNoDeps, { joinUrl })
      s.expectMount(idleMount)
        .loaded("playback", idle)
        .loaded("queue", singing([entry("e1", "Jed", africa)]))
        .expectMount(FollowSongClock({ videoId: africa.videoId, lines: [] }))
        .loaded("lyrics", africaLyrics)
        .expectMount(FollowSongClock({ videoId: africa.videoId, lines: timedLines(africaLyrics.lines, 240) }))
        .expect(Locator.inside(lyricsPanel, Locator.text("Chart by", { exact: false })))
        .toHaveCount(0)
        .loaded("chart", { ...africaChart, madeBy: "TeLiXj" })
        .expectMount(FollowSongClock({ videoId: africa.videoId, lines: chartLines(africaChart) }))
        .expect(Locator.inside(lyricsPanel, Locator.text("Chart by TeLiXj")))
        .toExist()
    })
  )

  it.effect("counts the singer in, then shows them singing, paused and finished", () =>
    Effect.gen(function* () {
      const jed = entry("e1", "Jed", africa)
      const josh = entry("e2", "Josh", believin)
      const s = yield* HtmlScene.make(TvShellNoDeps, { joinUrl })
      s.expectMount(idleMount)
        .loaded("playback", idle)
        .loaded("queue", countingIn([jed, josh], 8_000))
        .expectMount(FollowSongClock({ videoId: africa.videoId, lines: [] }))
        .loadFailed("lyrics", "NotFound")
        .loadFailed("chart", "NotReady")
        .expect(Locator.inside(nowSinging, Locator.text("Get ready")))
        .toExist()
        .subscription("countIn:8000", TvShellMessage.Ticked({ now: 2_500 }))
        .expect(HtmlLocator.role("timer", { name: "Count-in" }))
        .toHaveText("6")
        .loaded("queue", singing([jed, josh]))
        .expect(HtmlLocator.role("timer"))
        .toBeAbsent()
        .expect(Locator.inside(nowSinging, Locator.text("Now singing")))
        .toExist()
        .loaded("queue", singing([jed, josh], 30, true))
        .expect(Locator.inside(nowSinging, Locator.text("Paused")))
        .toExist()
        .loaded("queue", queueState([jed, josh], { _tag: "Results", entry: jed, take: 1, until: 90_000 }))
        // The song is over: its lines don't start over behind the results.
        .expectMount(idleMount)
        .expect(Locator.text("Nice one, Jed!"))
        .toExist()
        .expect(Locator.inside(lyricsPanel, Locator.text(idleLyric)))
        .toExist()
        // Jed is still on stage, so only Josh is waiting.
        .expect(Locator.inside(upNext, Locator.tag("li")))
        .toHaveCount(1)
        // The next singer is called; the lyrics follow them.
        .loaded("queue", countingIn([josh]))
        .expectMount(FollowSongClock({ videoId: believin.videoId, lines: [] }))
        .loadFailed("lyrics", "Unavailable")
        .loadFailed("chart", "NotReady")
        .expect(Locator.inside(nowSinging, HtmlLocator.role("heading", { name: "Josh" })))
        .toExist()
        .expect(Locator.inside(upNext, Locator.text("Nobody yet")))
        .toExist()
        .loaded("queue", queueState([]))
        .expectMount(idleMount)
        .expect(Locator.text("The stage is open"))
        .toExist()
        .expect(Locator.inside(lyricsPanel, Locator.text(idleLyric)))
        .toExist()
    })
  )

  it.effect("says when the next song isn't ready yet", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvShellNoDeps, { joinUrl })
      s.expectMount(idleMount)
        .loaded("playback", idle)
        .loaded("queue", queueState([entry("e1", "Jed", africa)]))
        .expect(Locator.text("Getting the next song ready…"))
        .toExist()
        // How far its backing track is, and the songs' after it.
        .loaded(
          "queue",
          queueState([
            entry("e1", "Jed", africa, { _tag: "Separating", progress: 0.4 }),
            entry("e2", "Josh", believin, { _tag: "Queued" }),
            entry("e3", "Ana", prayer, { _tag: "Ready" })
          ])
        )
        .expect(Locator.inside(nowSinging, Locator.text("Preparing… 40%")))
        .toExist()
        .expect(Locator.inside(upNext, Locator.text("Preparing…")))
        .toExist()
        .expect(Locator.inside(upNext, Locator.text("Ready")))
        .toExist()
    })
  )

  it.effect("plays the stage and sends the player's reports to the server", () =>
    Effect.gen(function* () {
      const jed = entry("e1", "Jed", africa)
      const report = { _tag: "Started", entryId: jed.id, take: 1, seconds: 0 } as const
      const s = yield* Story.make(TvShellNoDeps, { joinUrl })
      s.loaded("playback", idle)
        .loaded("queue", countingIn([jed]))
        .loadFailed("lyrics", "NotFound")
        .loadFailed("chart", "NotReady")
      assert.deepStrictEqual(s.subscriptions.slice(1), [
        `playback:${JSON.stringify([jed.id, 1, africa.videoId, 0, 0, 8_000, false, true]).slice(1, -1)}`,
        "playerReports",
        "countIn:8000"
      ])
      s.send(TvShellMessage.ReportedPlayback({ report })).expectExact(SendPlayerReport)
      assert.deepStrictEqual(s.pending[0]?.command.args, { report })
      s.resolve(SendPlayerReport, Component.noop)
    })
  )

  it("counts down in whole seconds", () => {
    assert.strictEqual(countdownSeconds(8_000, 0), 8)
    assert.strictEqual(countdownSeconds(8_000, 7_001), 1)
    assert.strictEqual(countdownSeconds(8_000, 8_000), 0)
    assert.strictEqual(countdownSeconds(8_000, 9_000), 0)
  })

  it.effect("shows each singer's key, and says when the song plays in its own key after all", () =>
    Effect.gen(function* () {
      const jed = entry("e1", "Jed", africa, { _tag: "Ready" }, 2)
      const ana = entry("e2", "Ana", prayer, { _tag: "ChangingKey", progress: 0.6 }, -3)
      const s = yield* HtmlScene.make(TvShellNoDeps, { joinUrl })
      s.expectMount(idleMount)
        .loaded("playback", idle)
        .loaded("queue", singing([jed, ana]))
        .expectMount(FollowSongClock({ videoId: africa.videoId, lines: [] }))
        .loadFailed("lyrics", "NotFound")
        .loadFailed("chart", "NotReady")
        .expect(Locator.inside(nowSinging, Locator.text("Key +2")))
        .toExist()
        .expect(Locator.inside(upNext, Locator.text("Key −3")))
        .toExist()
        .expect(Locator.inside(upNext, Locator.text("Changing key… 60%")))
        .toExist()
        .expect(HtmlLocator.role("status"))
        .toBeAbsent()
        // The TV couldn't fetch the song in that key, so it plays the original key.
        .loaded(
          "playback",
          status({
            _tag: "Playing",
            trackId: "e1/1",
            videoId: africa.videoId,
            source: "instrumental",
            keyShift: 0,
            durationSeconds: 240
          })
        )
        .expect(HtmlLocator.role("status"))
        .toHaveText("Playing in the original key")
        .loaded(
          "playback",
          status({
            _tag: "Playing",
            trackId: "e1/1",
            videoId: africa.videoId,
            source: "instrumental",
            keyShift: 2,
            durationSeconds: 240
          })
        )
        .expect(HtmlLocator.role("status"))
        .toBeAbsent()
    })
  )

  it.effect("says why a song couldn't play", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvShellNoDeps, { joinUrl })
      s.expectMount(idleMount)
        .loaded("playback", status({ _tag: "Failed", trackId: "e1", videoId: africa.videoId, reason: "no audio" }))
        .loaded("queue", singing([entry("e1", "Jed", africa)]))
        .expectMount(FollowSongClock({ videoId: africa.videoId, lines: [] }))
        .loadFailed("lyrics", "NotFound")
        .loadFailed("chart", "NotReady")
        .expect(HtmlLocator.role("status"))
        .toHaveText("Couldn't play this song: no audio")
    })
  )

  it.effect("asks for a key press when the browser holds the sound back, and lets it go", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvShellNoDeps, { joinUrl })
      s.expectMount(idleMount)
        .loaded("playback", status(playing("e1").playback, { suspended: true }))
        .loaded("queue", singing([entry("e1", "Jed", africa)]))
        .expectMount(FollowSongClock({ videoId: africa.videoId, lines: [] }))
        .loadFailed("lyrics", "NotFound")
        .loadFailed("chart", "NotReady")
        .expect(HtmlLocator.role("status"))
        .toHaveText("Press any key or click to turn the sound on")
        .fireDocument("keydown", { key: "Enter" })
        .expectExact(UnlockAudio)
        .resolve(UnlockAudio, Component.noop)
        .fireDocument("pointerup")
        .expectExact(UnlockAudio)
        .resolve(UnlockAudio, Component.noop)
    })
  )

  it.effect("nudges the A/V offset from the keyboard and shows it for a moment", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvShellNoDeps, { joinUrl })
      s.expectMount(idleMount)
        .loaded("playback", idle)
        .loaded("queue", queueState([]))
        .fireDocument("keydown", { key: "]" })
      assert.deepStrictEqual(s.pending[0]?.command.args, { deltaMs: 10 })
      s.resolve(AdjustAvOffset, Component.noop)
        .loaded("playback", status({ _tag: "Idle" }, { avOffsetMs: 40 }))
        .expect(HtmlLocator.role("status"))
        .toHaveText("Lyrics offset +40 ms")
        .resolve(WaitBeforeHidingOffset, TvShellMessage.CompletedWaitBeforeHidingOffset())
        .expect(HtmlLocator.role("status"))
        .toBeAbsent()
    })
  )

  it.effect("caps the up-next list in the side column, singing or not", () =>
    Effect.gen(function* () {
      const singers = ["A", "B", "C", "D", "E", "F", "G", "H"]
      const queued = singers.map((singer) => entry(singer, singer, africa))
      const s = yield* HtmlScene.make(TvShellNoDeps, { joinUrl })
      s.expectMount(idleMount)
        .loaded("playback", idle)
        .loaded("queue", queueState(queued))
        // Nobody on stage: A to C are shown; D to H are summarized.
        .expect(Locator.inside(upNext, Locator.tag("li")))
        .toHaveCount(4)
        .expect(Locator.inside(upNext, Locator.text("+5 more")))
        .toExist()
        .loaded("playback", playing("A"))
        .loaded("queue", singing(queued))
        .expectMount(FollowSongClock({ videoId: africa.videoId, lines: [] }))
        .loadFailed("lyrics", "NotFound")
        .loadFailed("chart", "NotReady")
        // A sings: the list sits beside the lyrics, not above them, so B to D still show.
        .expect(Locator.inside(upNext, Locator.tag("li")))
        .toHaveCount(4)
        .expect(Locator.inside(upNext, Locator.text("+4 more")))
        .toExist()
    })
  )
})

describe("scoringKeyShift", () => {
  const jed = entry("e1", "Jed", africa, undefined, -2)
  const onStage = singing([jed]).session.stage
  const playing = (trackId: string, keyShift: number) =>
    status({
      _tag: "Playing",
      trackId,
      videoId: africa.videoId,
      source: "instrumental",
      keyShift,
      durationSeconds: 240
    })

  it("scores in the key the engine really plays the take in", () => {
    assert.strictEqual(scoringKeyShift(playing("e1/1", -2), onStage), -2)
    // The asked-for key wasn't there: the song plays, and is scored, in its own.
    assert.strictEqual(scoringKeyShift(playing("e1/1", 0), onStage), 0)
  })

  it("otherwise takes the key the singer asked for", () => {
    assert.strictEqual(scoringKeyShift(undefined, onStage), -2)
    assert.strictEqual(
      scoringKeyShift(status({ _tag: "Loading", trackId: "e1/1", videoId: africa.videoId }), onStage),
      -2
    )
    // The last song, still playing out.
    assert.strictEqual(scoringKeyShift(playing("e0/1", 3), onStage), -2)
    assert.strictEqual(scoringKeyShift(playing("e0/1", 3), { _tag: "Idle" }), 0)
  })
})

describe("qrPath", () => {
  it("draws a square code with a quiet zone", () => {
    const { d, size } = qrPath("http://192.168.1.20:3000/")
    // Version 2 is 25 modules, plus 4 on each side.
    assert.strictEqual(size, 33)
    assert.match(d, /^M4 4h1v1h-1z/)
    assert.deepStrictEqual(qrPath("http://192.168.1.20:3000/"), { d, size })
  })
})

interface FakeNode {
  readonly kind: string
  readonly connections: Array<FakeNode>
  disconnected: boolean
  readonly connect: (dest: FakeNode) => FakeNode
  readonly disconnect: () => void
  readonly gain?: {
    value: number
    cancelScheduledValues: () => void
    setTargetAtTime: (value: number) => void
  }
  type?: string
  readonly frequency?: { value: number }
  readonly Q?: { value: number }
  buffer?: unknown
  curve?: unknown
  oversample?: string
  fftSize?: number
  smoothingTimeConstant?: number
  readonly getFloatTimeDomainData?: (buf: Float32Array) => void
}

const makeFakeAudioGraph = () => {
  const createdNodes: Array<FakeNode> = []
  const incoming = new Map<FakeNode, Array<FakeNode>>()

  const makeParam = (initial: number) => {
    const param = {
      value: initial,
      cancelScheduledValues: () => undefined,
      setTargetAtTime: (next: number) => {
        param.value = next
      }
    }
    return param
  }

  const makeNode = (kind: string, extra: Partial<FakeNode> = {}): FakeNode => {
    const node: FakeNode = {
      kind,
      connections: [],
      disconnected: false,
      connect: (dest: FakeNode) => {
        node.connections.push(dest)
        const list = incoming.get(dest) ?? []
        list.push(node)
        incoming.set(dest, list)
        return dest
      },
      disconnect: () => {
        node.disconnected = true
      },
      ...extra
    }
    createdNodes.push(node)
    return node
  }

  let closed = false
  const context = {
    sampleRate: 48_000,
    state: "running",
    currentTime: 0,
    baseLatency: 0.00267,
    outputLatency: 0.01067,
    audioWorklet: undefined,
    resume: () => Promise.resolve(),
    close: () => {
      closed = true
      return Promise.resolve()
    },
    createGain: () => makeNode("gain", { gain: makeParam(1) }),
    createBiquadFilter: () => makeNode("biquad", { type: "lowpass", frequency: { value: 350 }, Q: { value: 1 } }),
    createConvolver: () => makeNode("convolver"),
    createBuffer: () => ({ copyToChannel: () => undefined }),
    createWaveShaper: () => makeNode("waveshaper"),
    createAnalyser: () =>
      makeNode("analyser", {
        fftSize: 512,
        smoothingTimeConstant: 0,
        getFloatTimeDomainData: (buf: Float32Array) => buf.fill(0)
      }),
    createMediaStreamSource: () => makeNode("mediaStreamSource"),
    createChannelSplitter: () => makeNode("splitter")
  }

  const master = makeNode("master", { gain: makeParam(1) })
  const music = makeNode("music", { gain: makeParam(1) })

  return {
    context: context as unknown as AudioContext,
    master: master as unknown as GainNode,
    music: music as unknown as GainNode,
    masterNode: master,
    musicNode: music,
    incoming,
    createdNodes,
    isClosed: () => closed
  }
}

const withFakeMediaDevices = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    let getUserMediaCalls = 0
    let stoppedTracks = 0
    const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, "mediaDevices")

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        Object.defineProperty(globalThis.navigator, "mediaDevices", {
          configurable: true,
          value: {
            getUserMedia: async () => {
              getUserMediaCalls += 1
              return {
                getTracks: () => [
                  {
                    stop: () => {
                      stoppedTracks += 1
                    }
                  }
                ]
              }
            },
            enumerateDevices: async () => []
          }
        })
      }),
      () =>
        Effect.sync(() => {
          if (prevDescriptor !== undefined) {
            Object.defineProperty(globalThis.navigator, "mediaDevices", prevDescriptor)
          } else {
            Reflect.deleteProperty(globalThis.navigator, "mediaDevices")
          }
        })
    )

    const result = yield* effect
    return { result, getUserMediaCalls, stoppedTracks }
  })

const makeFakeAudioEngineLayer = (fake: ReturnType<typeof makeFakeAudioGraph>) =>
  Layer.succeed(
    AudioEngine,
    AudioEngine.of({
      status: Effect.succeed(idle),
      changes: Stream.make(idle),
      play: () => Effect.void,
      pause: Effect.void,
      resume: Effect.void,
      seek: () => Effect.void,
      stop: Effect.void,
      unlock: Effect.void,
      setAvOffset: () => Effect.void,
      positionAt: () => undefined,
      renderedAt: () => undefined,
      graph: Option.some({ context: fake.context, master: fake.master, music: fake.music })
    })
  )

describe("TvShell MicInput wiring from AudioEngine", () => {
  it.effect(
    "routes MicInput into the engine's master bus (not music), exposes pitch taps, and tears down cleanly",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fake = makeFakeAudioGraph()
          const engineLayer = makeFakeAudioEngineLayer(fake)

          const { stoppedTracks, getUserMediaCalls } = yield* withFakeMediaDevices(
            Effect.gen(function* () {
              const scope = yield* Scope.make()
              const services = yield* Layer.buildWithScope(MicInputFromEngine.pipe(Layer.provide(engineLayer)), scope)
              const micInput = services.mapUnsafe.get(MicInput.key) as typeof MicInput.Service

              // Output connects directly to the engine's master bus, bypassing the music bus's loudness gain.
              const intoMaster = fake.incoming.get(fake.masterNode) ?? []
              const intoMusic = fake.incoming.get(fake.musicNode) ?? []
              assert.isAbove(intoMaster.length, 0)
              assert.strictEqual(intoMaster[0]?.kind, "waveshaper")
              assert.strictEqual(intoMusic.length, 0)
              assert.strictEqual(micInput.getAudioInfo().sampleRate, 48_000)

              yield* micInput.applySettings(defaultMicSettings, true)

              // Post-HPF, pre-reverb pitch tap nodes are exposed for pitch detection (#10).
              const tap1 = micInput.getPitchTap("mic1") as unknown as FakeNode | null
              const tap2 = micInput.getPitchTap("mic2") as unknown as FakeNode | null
              assert.isNotNull(tap1)
              assert.isNotNull(tap2)
              if (tap1 !== null) assert.strictEqual(fake.incoming.get(tap1)?.[0]?.kind, "biquad")
              if (tap2 !== null) assert.strictEqual(fake.incoming.get(tap2)?.[0]?.kind, "biquad")

              // Closing the scope stops mic tracks and disconnects mic nodes without closing AudioEngine's context.
              yield* Scope.close(scope, Exit.void)
              assert.isTrue(intoMaster[0]?.disconnected)
              assert.isFalse(fake.isClosed())
            })
          )

          assert.strictEqual(getUserMediaCalls, 1)
          assert.strictEqual(stoppedTracks, 1)
        })
      )
  )

  it.effect("TvShell provides engine-backed MicInput to its compact mic panel", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fake = makeFakeAudioGraph()
        const engineLayer = makeFakeAudioEngineLayer(fake)
        const tvLayer = Layer.mergeAll(
          PlaybackStatus.layer,
          PlayTrack.layer,
          PausePlayback.layer,
          ResumePlayback.layer,
          SeekPlayback.layer,
          StopPlayback.layer,
          UnlockAudio.layer,
          AdjustAvOffset.layer,
          StageDirector.layerAudioEngine,
          MicInputFromEngine
        ).pipe(
          Layer.provideMerge(engineLayer),
          (audio) => LiveScoring.layer.pipe(Layer.provideMerge(audio)),
          Layer.merge(OpenScoringMics.toLayer(() => Effect.never)),
          Layer.merge(RecordTakeScores.toLayer(() => Effect.never)),
          Layer.merge(LiveQueue.toLayer(() => Stream.make(queueState([])))),
          Layer.merge(PartyInfo.toLayer(() => Effect.fail("offline"))),
          Layer.merge(SongLyrics.toLayer(() => Effect.fail("NotFound" as const))),
          Layer.merge(SongChart.toLayer(() => Effect.fail("NotReady" as const))),
          Layer.merge(SendPlayerReport.toLayer(() => Effect.void)),
          Layer.merge(SongShows.layerNone),
          Layer.provideMerge(KeyValueStore.layerMemory),
          Layer.provideMerge(TestHost.layer())
        )

        const { getUserMediaCalls, stoppedTracks } = yield* withFakeMediaDevices(
          Effect.scoped(
            Effect.gen(function* () {
              const play = yield* HtmlPlay.make(TvShellNoDeps.pipe(Component.provide(tvLayer)), { joinUrl })
              yield* play.click(HtmlLocator.role("button", { name: "Mics (M)" }))
              yield* play.click(HtmlLocator.role("switch", { name: "Live monitoring" }))
              yield* play
                .expect(HtmlLocator.role("switch", { name: "Live monitoring" }))
                .toHaveAttribute("aria-checked", "true")

              // MicInput routed through the fake engine's master bus, not the music bus.
              assert.isAbove((fake.incoming.get(fake.masterNode) ?? []).length, 0)
              assert.strictEqual((fake.incoming.get(fake.musicNode) ?? []).length, 0)
            }).pipe(Effect.provide(tvLayer))
          )
        )

        assert.strictEqual(getUserMediaCalls, 1)
        assert.strictEqual(stoppedTracks, 1)
      })
    )
  )
})

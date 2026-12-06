import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { assert, describe, it } from "@effect/vitest"
import type { Chart, Lyrics } from "@karaoke/api"
import { Effect } from "effect"
import { chartLines, timedLines } from "../domain/LyricTiming.ts"
import type { EngineStatus, PlaybackState } from "../domain/Playback.ts"
import { africa, believin, countingIn, entry, prayer, queueState, singing } from "../testing/fixtures.ts"
import { AdjustAvOffset, UnlockAudio } from "./audio/Playback.ts"
import { FollowSongClock } from "./FollowSongClock.ts"
import { qrPath } from "./QrCode.ts"
import {
  countdownSeconds,
  idleLyric,
  SendPlayerReport,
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
  status({ _tag: "Playing", trackId, videoId, source: "original", durationSeconds: 240 })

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
  it.effect("shows who's singing, who's next, and how to join", () =>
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
        .expect(HtmlLocator.role("img", { name: `Join at ${joinUrl}` }))
        .toExist()
        .expect(Locator.text("192.168.1.20:3000/"))
        .toExist()
        // A LAN address works for phones, so there's no warning.
        .expect(HtmlLocator.role("alert"))
        .toBeAbsent()
        .expect(HtmlLocator.role("link", { name: "Mic settings" }))
        .toHaveAttribute("href", "/tv/mics")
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
        .expect(Locator.text("Nice one, Jed!"))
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
        `playback:${JSON.stringify([jed.id, 1, africa.videoId, 0, 8_000, false, true]).slice(1, -1)}`,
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

  it.effect("caps the up-next list", () =>
    Effect.gen(function* () {
      const singers = ["A", "B", "C", "D", "E", "F", "G", "H"]
      const s = yield* HtmlScene.make(TvShellNoDeps, { joinUrl })
      s.expectMount(idleMount)
        .loaded("playback", playing("A"))
        .loaded("queue", singing(singers.map((singer) => entry(singer, singer, africa))))
        .expectMount(FollowSongClock({ videoId: africa.videoId, lines: [] }))
        .loadFailed("lyrics", "NotFound")
        .loadFailed("chart", "NotReady")
        // A sings; B to F are shown; G and H are summarized.
        .expect(Locator.inside(upNext, Locator.text("+2 more")))
        .toExist()
    })
  )

  it.effect("warns when phones can't reach the join URL", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvShellNoDeps, { joinUrl: "http://localhost:5173/" })
      s.expectMount(idleMount)
        .loaded("playback", idle)
        .loaded("queue", queueState([]))
        .expect(HtmlLocator.role("alert"))
        .toExist()
    })
  )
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

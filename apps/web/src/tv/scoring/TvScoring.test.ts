import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { assert, describe, it } from "@effect/vitest"
import { type Chart, type PartScore, RecordedTake, type Stage } from "@karaoke/api"
import { Effect } from "effect"
import { africa, entry, prayer, takeScore } from "../../testing/fixtures.ts"
import { DrawScoring } from "./DrawScoring.ts"
import { OpenScoringMics, RecordTakeScores, TvScoring, TvScoringMessage } from "./TvScoring.ts"

const jed = entry("e1", "Jed", africa)
const countIn: Stage = { _tag: "CountIn", entry: jed, take: 1, startsAt: 8_000 }
const singing: Stage = { _tag: "Singing", entry: jed, take: 1, position: { seconds: 0, at: 0, paused: false } }
const results: Stage = { _tag: "Results", entry: jed, take: 1, until: 20_000 }

const chartFor = (videoId: Chart["videoId"], keyShift = 0): Chart => ({
  videoId,
  keyShift,
  tuning: 0,
  low: 60,
  high: 64,
  notes: [
    { startSeconds: 1, endSeconds: 2, midi: 60 + keyShift },
    { startSeconds: 2, endSeconds: 3, midi: 64 + keyShift }
  ],
  lines: [
    {
      startSeconds: 1,
      endSeconds: 3,
      words: [
        { startSeconds: 1, endSeconds: 2, text: "It's" },
        { startSeconds: 2, endSeconds: 3, text: "waiting" }
      ],
      firstNote: 0,
      noteCount: 2
    }
  ]
})
const chart = chartFor(africa.videoId)

const pitch = HtmlLocator.role("region", { name: "Pitch" })
const scoreRows = Locator.inside(HtmlLocator.role("list", { name: "Scores" }), Locator.tag("li"))
const resultsRegion = HtmlLocator.role("region", { name: "Results" })
const songTop = Locator.inside(HtmlLocator.role("list", { name: "Song high scores" }), Locator.tag("li"))

/** Subscription keys: the name, and its deps as JSON. */
const takeKey = (keyShift: number) => `take:${JSON.stringify(`e1/1/${keyShift}`)}`
const resultsKey = `results:${JSON.stringify("e1/1")}`

const parts: ReadonlyArray<PartScore> = [
  { mic: 1, score: 8_450, perfectLines: 12, lines: 30 },
  { mic: 2, score: 6_120, perfectLines: 4, lines: 30 }
]

describe("TvScoring", () => {
  it.effect("scene: draws the lanes once the chart is in, opens the mics, then shows how the take went", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvScoring, { stage: countIn, keyShift: 0 })
      assert.deepStrictEqual(
        s.queryInfo.map((query) => query.args),
        [{ videoId: africa.videoId }]
      )
      // Nothing to draw until the chart is in.
      s.expect(pitch)
        .toBeAbsent()
        .check((current) => assert.deepStrictEqual(current.subscriptions(), []))
      s.loaded("chart", chart)
        .expectMount(DrawScoring({ entryId: jed.id, take: 1 }))
        .expect(pitch)
        .toExist()
        .expect(scoreRows)
        .toHaveCount(0)
        .subscription(takeKey(0), TvScoringMessage.StartedTake({ entryId: jed.id, take: 1 }))
        .expectExact(OpenScoringMics)
      assert.deepStrictEqual(s.pending[0]?.command.args, { entryId: jed.id, take: 1, chart })
      s.resolve(
        OpenScoringMics,
        TvScoringMessage.CompletedOpenScoringMics({
          entryId: jed.id,
          take: 1,
          check: { _tag: "Listening", mics: ["mic1", "mic2"] }
        })
      )
        .expect(scoreRows)
        .toHaveCount(2)
        .expect(Locator.inside(pitch, Locator.text("Mic 2")))
        .toExist()
        // The song starts: the same take, still scored.
        .props({ stage: singing, keyShift: 0 })
        .expect(scoreRows)
        .toHaveCount(2)
        .check((current) => assert.deepStrictEqual(current.subscriptions(), [takeKey(0)]))

      // The song ends: the scores go to the score book once, and the results show.
      s.props({ stage: results, keyShift: 0 })
        .expect(pitch)
        .toBeAbsent()
        .check((current) => assert.deepStrictEqual(current.subscriptions(), [resultsKey]))
        .subscription(resultsKey, TvScoringMessage.EndedTake({ entryId: jed.id, take: 1 }))
        .expectExact(RecordTakeScores)
      assert.deepStrictEqual(s.pending[0]?.command.args, { entryId: jed.id, take: 1 })
      const kept = takeScore("e1", "Jed", africa, 8_450)
      s.resolve(
        RecordTakeScores,
        TvScoringMessage.SucceededRecordTakeScores({
          entryId: jed.id,
          take: 1,
          parts,
          recorded: new RecordedTake({
            take: kept,
            previousBest: 7_900,
            songTop: [takeScore("e0", "Ana", africa, 9_100), kept]
          })
        })
      )
        .expect(Locator.inside(resultsRegion, Locator.text("8,450")))
        .toExist()
        .expect(Locator.inside(resultsRegion, Locator.text("Rock star")))
        .toExist()
        .expect(Locator.inside(resultsRegion, Locator.text("12 of 30 lines perfect")))
        .toExist()
        .expect(Locator.inside(resultsRegion, Locator.text("Mic 2")))
        .toExist()
        .expect(Locator.text("New personal best! Up from 7,900"))
        .toExist()
        .expect(songTop)
        .toHaveCount(2)
        .expect(Locator.inside(songTop, Locator.text("Ana")))
        .toExist()
    })
  )

  it.effect("scene: without a mic, shows the lanes and says singing isn't scored", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TvScoring, { stage: singing, keyShift: 0 })
      s.loaded("chart", chart)
        .expectMount(DrawScoring({ entryId: jed.id, take: 1 }))
        .subscription(takeKey(0), TvScoringMessage.StartedTake({ entryId: jed.id, take: 1 }))
        .resolve(
          OpenScoringMics,
          TvScoringMessage.CompletedOpenScoringMics({
            entryId: jed.id,
            take: 1,
            check: { _tag: "NoMic", reason: "Permission denied" }
          })
        )
        .expect(pitch)
        .toExist()
        .expect(HtmlLocator.role("status"))
        .toHaveText("No mic connected: singing isn't scored")
        .expect(scoreRows)
        .toHaveCount(0)
    })
  )

  it.effect("story: scores against the chart in the key the song plays in, never another song's", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TvScoring, { stage: singing, keyShift: 2 })
      assert.deepStrictEqual(
        s.queryInfo.map((query) => query.args),
        [{ videoId: africa.videoId, keyShift: 2 }]
      )
      // The last song's chart, or this song's in its own key, is still showing while the new one loads.
      s.loaded("chart", chartFor(prayer.videoId, 2))
      assert.deepStrictEqual(s.subscriptions, [])
      s.loaded("chart", chartFor(africa.videoId))
      assert.deepStrictEqual(s.subscriptions, [])
      s.loaded("chart", chartFor(africa.videoId, 2))
      assert.deepStrictEqual(s.subscriptions, [takeKey(2)])
      // No chart is needed once the song is over.
      s.props({ stage: results, keyShift: 2 })
      assert.deepStrictEqual(
        s.queryInfo.map((query) => query.args),
        [undefined]
      )
    })
  )

  it.effect("story: shows nothing when nobody sang, and says when the score couldn't be kept", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(TvScoring, { stage: results, keyShift: 0 })
      s.subscription(resultsKey, TvScoringMessage.EndedTake({ entryId: jed.id, take: 1 })).resolve(
        RecordTakeScores,
        TvScoringMessage.SucceededRecordTakeScores({ entryId: jed.id, take: 1, parts: [], recorded: null })
      )
      assert.deepStrictEqual(s.model.results?.parts, [])

      const scene = yield* HtmlScene.make(TvScoring, { stage: results, keyShift: 0 })
      scene
        .subscription(resultsKey, TvScoringMessage.EndedTake({ entryId: jed.id, take: 1 }))
        .resolve(
          RecordTakeScores,
          TvScoringMessage.FailedRecordTakeScores({
            entryId: jed.id,
            take: 1,
            parts: parts.slice(0, 1),
            reason: "Couldn't reach the server."
          })
        )
        .expect(Locator.inside(resultsRegion, Locator.text("8,450")))
        .toExist()
        // One singer: no mic names.
        .expect(Locator.inside(resultsRegion, Locator.text("Mic 1")))
        .toBeAbsent()
        .expect(HtmlLocator.role("alert"))
        .toHaveText("Couldn't keep the score: Couldn't reach the server.")
        .expect(songTop)
        .toHaveCount(0)
    })
  )
})

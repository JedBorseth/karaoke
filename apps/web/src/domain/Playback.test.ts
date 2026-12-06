import { assert, describe, it } from "@effect/vitest"
import { SongId } from "@karaoke/api"
import { clampAvOffset, linearGain, loudnessUrl, maxAvOffsetMs, trackUrls } from "./Playback.ts"

const videoId = SongId.make("FTQbiNvZqaY")

describe("trackUrls", () => {
  it("tries the backing track first, then the original song", () => {
    assert.deepStrictEqual(trackUrls(videoId), [
      { source: "instrumental", keyShift: 0, url: "/karaoke/FTQbiNvZqaY/instrumental.m4a" },
      { source: "original", keyShift: 0, url: "/audio/FTQbiNvZqaY" }
    ])
  })

  it("plays only the original when asked", () => {
    assert.deepStrictEqual(trackUrls(videoId, "original"), [
      { source: "original", keyShift: 0, url: "/audio/FTQbiNvZqaY" }
    ])
  })

  it("tries the asked-for key first, then the song's own key", () => {
    assert.deepStrictEqual(trackUrls(videoId, "instrumental", -3), [
      { source: "instrumental", keyShift: -3, url: "/karaoke/FTQbiNvZqaY/keys/-3/instrumental.m4a" },
      { source: "original", keyShift: -3, url: "/karaoke/FTQbiNvZqaY/keys/-3/original.m4a" },
      { source: "instrumental", keyShift: 0, url: "/karaoke/FTQbiNvZqaY/instrumental.m4a" },
      { source: "original", keyShift: 0, url: "/audio/FTQbiNvZqaY" }
    ])
    assert.deepStrictEqual(
      trackUrls(videoId, "original", 2).map((url) => url.url),
      ["/karaoke/FTQbiNvZqaY/keys/2/original.m4a", "/audio/FTQbiNvZqaY"]
    )
  })

  it("asks for the loudness next to the audio", () => {
    assert.strictEqual(loudnessUrl(videoId), "/audio/FTQbiNvZqaY/loudness")
  })
})

describe("linearGain", () => {
  it("turns decibels into a GainNode factor", () => {
    assert.strictEqual(linearGain(0), 1)
    assert.closeTo(linearGain(-6), 0.501, 0.001)
    assert.closeTo(linearGain(6), 1.995, 0.001)
  })

  it("keeps a bad measurement from blasting or muting the room", () => {
    assert.closeTo(linearGain(60), linearGain(18), 1e-9)
    assert.closeTo(linearGain(-200), linearGain(-24), 1e-9)
    assert.strictEqual(linearGain(Number.NaN), 1)
  })
})

describe("clampAvOffset", () => {
  it("rounds to a millisecond and stays in bounds", () => {
    assert.strictEqual(clampAvOffset(80.4), 80)
    assert.strictEqual(clampAvOffset(-80.6), -81)
    assert.strictEqual(clampAvOffset(10_000), maxAvOffsetMs)
    assert.strictEqual(clampAvOffset(Number.POSITIVE_INFINITY), 0)
  })
})

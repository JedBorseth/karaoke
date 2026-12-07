import { assert, describe, it } from "@effect/vitest"
import { isLoopback, joinUrl, partyJoinUrl } from "./JoinUrl.ts"

describe("joinUrl", () => {
  it("defaults to the page's origin", () => {
    assert.strictEqual(joinUrl("http://192.168.1.20:3000", undefined), "http://192.168.1.20:3000/")
    assert.strictEqual(joinUrl("http://192.168.1.20:3000", " "), "http://192.168.1.20:3000/")
  })

  it("takes a ?join= override, with or without a scheme", () => {
    assert.strictEqual(joinUrl("http://localhost:3000", "http://192.168.1.30:3000"), "http://192.168.1.30:3000")
    assert.strictEqual(joinUrl("http://localhost:3000", "192.168.1.30:3000"), "http://192.168.1.30:3000")
    assert.strictEqual(joinUrl("http://localhost:3000", "https://karaoke.example"), "https://karaoke.example")
  })

  it("spots URLs phones can't reach", () => {
    assert.isTrue(isLoopback("http://localhost:3000/"))
    assert.isTrue(isLoopback("http://127.0.0.1:5173/"))
    assert.isTrue(isLoopback("http://[::1]:3000/"))
    assert.isFalse(isLoopback("http://192.168.1.20:3000/"))
    assert.isFalse(isLoopback("not a url"))
  })
})

describe("partyJoinUrl", () => {
  it("puts the party code in the join link at the phones' origin", () => {
    assert.strictEqual(partyJoinUrl("https://party.ts.net/", "PIZZA42"), "https://party.ts.net/join?code=PIZZA42")
    assert.strictEqual(
      partyJoinUrl("http://192.168.1.30:3000", "PIZZA42"),
      "http://192.168.1.30:3000/join?code=PIZZA42"
    )
  })

  it("is the app itself without a code", () => {
    assert.strictEqual(partyJoinUrl("http://192.168.1.30:3000/", null), "http://192.168.1.30:3000/")
  })
})

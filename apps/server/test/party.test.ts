import { createServer } from "node:http"
import { NodeHttpServer } from "@effect/platform-node"
import { assert, describe, it, layer } from "@effect/vitest"
import { Effect, Layer, Option } from "effect"
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse
} from "effect/http"
import { TestClock } from "effect/testing"
import { SEED_SONGS } from "../src/catalog/index.ts"
import { ApiRoutes, PartyApiRoutes } from "../src/http.ts"
import {
  clientAddress,
  codeMatches,
  cookieKey,
  isLoopbackAddress,
  normalizeCode,
  publicOrigin,
  signSession,
  tailnetUser,
  verifySession
} from "../src/party/code.ts"
import { WindowCounter } from "../src/party/limits.ts"
import { LIMITS, makeParty, Party } from "../src/party/Party.ts"
import { PartyRoutes, safeNext } from "../src/party/routes.ts"

const secret = new Uint8Array(32).fill(7)

/** A request as the server would see it, from `peer`. */
const requestFrom = (peer: string, headers: Record<string, string> = {}, url = "http://karaoke.test/queue") =>
  HttpServerRequest.fromWeb(new Request(url, { headers })).modify({ remoteAddress: Option.some(peer) })

const proxied = { "x-forwarded-for": "203.0.113.9", "x-forwarded-host": "party.example.ts.net" }

describe("party codes", () => {
  it("ignore case, spaces and dashes", () => {
    assert.strictEqual(normalizeCode(" pizza-42 "), "PIZZA42")
    assert.strictEqual(normalizeCode("Pi zz\u2013a 4\u22122"), "PIZZA42")
    assert.isTrue(codeMatches(secret, "PIZZA42", "pizza 42"))
    assert.isTrue(codeMatches(secret, "PIZZA42", "PIZZA-42"))
    assert.isFalse(codeMatches(secret, "PIZZA42", "pizza4"))
    assert.isFalse(codeMatches(secret, "PIZZA42", ""))
    assert.isFalse(codeMatches(secret, "PIZZA42", "x".repeat(500)))
  })
})

describe("session cookies", () => {
  const key = cookieKey(secret, "PIZZA42")
  const guest = "AAAAAAAAAAAAAAAAAAAAAA"
  const cookie = signSession(key, guest, 1_000)

  it("name their guest until they expire", () => {
    assert.deepStrictEqual(verifySession(key, cookie, 999), Option.some(guest))
    assert.deepStrictEqual(verifySession(key, cookie, 1_000), Option.none())
  })

  it("can't be forged or stretched", () => {
    assert.deepStrictEqual(verifySession(key, cookie.replace(".1000.", ".9999."), 999), Option.none())
    assert.deepStrictEqual(verifySession(key, cookie.replace(guest, "BBBBBBBBBBBBBBBBBBBBBB"), 999), Option.none())
    assert.deepStrictEqual(verifySession(key, `${cookie.slice(0, -1)}A`, 999), Option.none())
    assert.deepStrictEqual(verifySession(key, "v1.junk", 999), Option.none())
  })

  it("stop working when the code or the server's secret changes", () => {
    assert.deepStrictEqual(verifySession(cookieKey(secret, "TACOS99"), cookie, 999), Option.none())
    assert.deepStrictEqual(verifySession(cookieKey(new Uint8Array(32), "PIZZA42"), cookie, 999), Option.none())
  })
})

describe("where a request came from", () => {
  it("knows loopback addresses", () => {
    for (const address of ["127.0.0.1", "127.1.2.3", "::1", "::ffff:127.0.0.1", "[::1]"]) {
      assert.isTrue(isLoopbackAddress(address), address)
    }
    for (const address of ["192.168.1.5", "100.64.0.1", "::ffff:10.0.0.1", "1270.0.0.1", "fe80::1"]) {
      assert.isFalse(isLoopbackAddress(address), address)
    }
  })

  it("trusts Tailscale's identity header only from a proxy on this box, never on Funnel requests", () => {
    const login = { ...proxied, "tailscale-user-login": "jed@example.com" }
    assert.deepStrictEqual(tailnetUser(requestFrom("127.0.0.1", login)), Option.some("jed@example.com"))
    // Straight from the LAN, anyone could send the header.
    assert.deepStrictEqual(tailnetUser(requestFrom("192.168.1.5", login)), Option.none())
    assert.deepStrictEqual(
      tailnetUser(requestFrom("127.0.0.1", { ...login, "tailscale-funnel-request": "?1" })),
      Option.none()
    )
    assert.deepStrictEqual(tailnetUser(requestFrom("127.0.0.1", proxied)), Option.none())
  })

  it("counts clients by the proxy's X-Forwarded-For, and by their own address otherwise", () => {
    assert.strictEqual(clientAddress(requestFrom("127.0.0.1", proxied)), "203.0.113.9")
    assert.strictEqual(
      clientAddress(requestFrom("127.0.0.1", { "x-forwarded-for": "6.6.6.6, 198.51.100.7" })),
      "198.51.100.7"
    )
    // A client that connects directly can't pick who it is.
    assert.strictEqual(clientAddress(requestFrom("192.168.1.5", proxied)), "192.168.1.5")
  })

  it("finds the public origin the proxy was reached at", () => {
    assert.strictEqual(
      publicOrigin(requestFrom("127.0.0.1", { ...proxied, "x-forwarded-proto": "https" })),
      "https://party.example.ts.net"
    )
    assert.strictEqual(
      publicOrigin(requestFrom("192.168.1.5", { ...proxied, host: "192.168.1.20:3000" })),
      "http://192.168.1.20:3000"
    )
  })
})

describe("Party.access", () => {
  const party = makeParty(Option.some("PIZZA42"), secret)
  const access = (request: HttpServerRequest.HttpServerRequest) => Effect.map(party.access(request), (a) => a._tag)

  it.effect("lets in this box, the tailnet and guests, and nobody else", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* access(requestFrom("127.0.0.1")), "Local")
      assert.strictEqual(yield* access(requestFrom("::1")), "Local")
      assert.strictEqual(yield* access(requestFrom("127.0.0.1", proxied)), "Denied")
      assert.strictEqual(yield* access(requestFrom("192.168.1.5")), "Denied")
      assert.strictEqual(
        yield* access(requestFrom("192.168.1.5", { "tailscale-user-login": "spoofed@example.com" })),
        "Denied"
      )
      assert.strictEqual(
        yield* access(requestFrom("127.0.0.1", { ...proxied, "tailscale-user-login": "jed@example.com" })),
        "Tailnet"
      )
      const joined = yield* party.join(requestFrom("192.168.1.5"), "pizza-42")
      assert.strictEqual(joined._tag, "Joined")
      if (joined._tag !== "Joined") return
      const withCookie = { cookie: `karaoke_party=${joined.cookie}` }
      assert.strictEqual(yield* access(requestFrom("192.168.1.5", withCookie)), "Guest")
      assert.strictEqual(yield* access(requestFrom("127.0.0.1", { ...proxied, ...withCookie })), "Guest")
    })
  )

  it.effect("ends a guest's session after 12 hours", () =>
    Effect.gen(function* () {
      const joined = yield* party.join(requestFrom("192.168.1.5"), "PIZZA42")
      if (joined._tag !== "Joined") return assert.fail(joined._tag)
      const request = requestFrom("192.168.1.5", { cookie: `karaoke_party=${joined.cookie}` })
      yield* TestClock.adjust("11 hours")
      assert.strictEqual(yield* access(request), "Guest")
      yield* TestClock.adjust("1 hour")
      assert.strictEqual(yield* access(request), "Denied")
    })
  )

  it.effect("lets everyone in with no code", () =>
    Effect.gen(function* () {
      const open = makeParty(Option.none(), secret)
      assert.strictEqual((yield* open.access(requestFrom("192.168.1.5", proxied)))._tag, "Open")
    })
  )
})

describe("safeNext", () => {
  it("only leads back to the app's own pages", () => {
    assert.strictEqual(safeNext("/tv"), "/tv")
    assert.strictEqual(safeNext("/tv?join=https://party.example.ts.net/"), "/tv?join=https://party.example.ts.net/")
    assert.strictEqual(safeNext("/tv/mics"), "/tv/mics")
    for (const next of [
      undefined,
      "",
      "//evil.example/",
      "https://evil.example/",
      "/\\evil.example",
      "/queue",
      '/tv?x="><script>'
    ]) {
      assert.strictEqual(safeNext(next), "/", String(next))
    }
  })
})

describe("WindowCounter", () => {
  it("allows `limit` hits a window per key", () => {
    const counter = new WindowCounter(2, 60_000)
    assert.isTrue(counter.take("a", 0))
    assert.isTrue(counter.take("a", 1))
    assert.isFalse(counter.take("a", 2))
    assert.isTrue(counter.take("b", 2))
    assert.strictEqual(counter.retryAfterMs("a", 30_000), 30_000)
    assert.isTrue(counter.take("a", 60_000))
  })
})

// The real thing over a socket on 127.0.0.1, like Tailscale Serve and Funnel
// reach it: requests with proxy headers stand for theirs. Redirects aren't
// followed, so the tests see `/join`'s.
const TestServer = HttpServer.layerTestClient.pipe(
  Layer.provide(
    Layer.fresh(FetchHttpClient.layer).pipe(
      Layer.provide(Layer.succeed(FetchHttpClient.RequestInit)({ keepalive: false, redirect: "manual" }))
    )
  ),
  Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0, host: "127.0.0.1" }))
)

// `/audio/:videoId` stands in for the plain router routes outside the API contract.
const AudioStandIn = HttpRouter.add("GET", "/audio/:videoId", HttpServerResponse.text("audio bytes"))

const send = (
  method: "GET" | "POST",
  path: string,
  headers: Record<string, string> = {},
  form?: Record<string, string>
) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    let request = HttpClientRequest.make(method)(path).pipe(HttpClientRequest.setHeaders(headers))
    if (form !== undefined) request = HttpClientRequest.bodyUrlParams(request, form)
    const response = yield* client.execute(request)
    return { status: response.status, headers: response.headers, text: yield* response.text }
  })

const funnel = (address = "203.0.113.9") => ({
  "x-forwarded-for": address,
  "x-forwarded-host": "party.example.ts.net",
  "x-forwarded-proto": "https"
})

const joinAs = (address: string) =>
  Effect.gen(function* () {
    const joined = yield* send("GET", "/join?code=pizza-42", funnel(address))
    assert.strictEqual(joined.status, 303)
    const cookie = /karaoke_party=([^;]+)/.exec(joined.headers["set-cookie"] ?? "")?.[1]
    assert.isDefined(cookie)
    return { ...funnel(address), cookie: `karaoke_party=${cookie}` }
  })

layer(
  HttpRouter.serve(Layer.mergeAll(PartyApiRoutes("Pizza-42"), AudioStandIn), { disableLogger: true }).pipe(
    Layer.provideMerge(TestServer)
  ),
  { timeout: 30_000 }
)("party code gate on", (it) => {
  it.effect("lets this box in without the code", () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* send("GET", "/queue")).status, 200)
      assert.strictEqual((yield* send("GET", "/audio/dQw4w9WgXcQ")).status, 200)
    })
  )

  it.effect("refuses proxied requests without the cookie: 401 JSON for the API, SSE and audio", () =>
    Effect.gen(function* () {
      for (const path of ["/queue", "/queue/events", "/scores/events", "/audio/dQw4w9WgXcQ", "/party", "/songs"]) {
        const response = yield* send("GET", path, { ...funnel(), accept: "text/event-stream" })
        assert.strictEqual(response.status, 401, path)
        assert.strictEqual(JSON.parse(response.text)._tag, "PartyCodeRequired", path)
      }
      assert.strictEqual((yield* send("POST", "/session/skip", funnel())).status, 401)
    })
  )

  it.effect("shows pages the code form instead", () =>
    Effect.gen(function* () {
      const response = yield* send("GET", "/tv?join=https://party.example.ts.net/", {
        ...funnel(),
        accept: "text/html"
      })
      assert.strictEqual(response.status, 401)
      assert.include(response.text, "Enter party code")
      assert.include(response.text, '<input type="hidden" name="next" value="/tv?join=https://party.example.ts.net/">')
    })
  )

  it.effect("keeps /health open", () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* send("GET", "/health", funnel())).status, 204)
    })
  )

  it.effect("lets the tailnet in, but not Funnel requests", () =>
    Effect.gen(function* () {
      const tailnet = { ...funnel("100.101.102.103"), "tailscale-user-login": "jed@example.com" }
      assert.strictEqual((yield* send("GET", "/queue", tailnet)).status, 200)
      assert.strictEqual((yield* send("GET", "/queue", { ...tailnet, "tailscale-funnel-request": "?1" })).status, 401)
    })
  )

  it.effect("sets a signed session cookie at /join and lets the guest in with it", () =>
    Effect.gen(function* () {
      const joined = yield* send("GET", "/join?code=PIZZA%2042&next=/tv", funnel("198.51.100.1"))
      assert.strictEqual(joined.status, 303)
      assert.strictEqual(joined.headers.location, "/tv")
      const setCookie = joined.headers["set-cookie"] ?? ""
      for (const attribute of ["HttpOnly", "Secure", "SameSite=Lax", "Max-Age=43200", "Path=/"]) {
        assert.include(setCookie, attribute)
      }
      const guest = yield* joinAs("198.51.100.2")
      assert.strictEqual((yield* send("GET", "/queue", guest)).status, 200)
      assert.strictEqual((yield* send("GET", "/audio/dQw4w9WgXcQ", guest)).status, 200)
      const party = yield* send("GET", "/party", guest)
      assert.deepStrictEqual(JSON.parse(party.text), {
        code: "PIZZA42",
        joinUrl: "https://party.example.ts.net/join?code=PIZZA42"
      })
      // Forged: another guest id under the same signature.
      const forged = guest.cookie.replace(/v1\.[^.]+\./, "v1.AAAAAAAAAAAAAAAAAAAAAA.")
      assert.strictEqual((yield* send("GET", "/queue", { ...guest, cookie: forged })).status, 401)
    })
  )

  it.effect("takes the code from the form, and refuses redirects off the app", () =>
    Effect.gen(function* () {
      const posted = yield* send("POST", "/join", funnel("198.51.100.3"), { code: "pizza42", next: "/tv/mics" })
      assert.strictEqual(posted.status, 303)
      assert.strictEqual(posted.headers.location, "/tv/mics")
      const offsite = yield* send("GET", "/join?code=pizza42&next=//evil.example/", funnel("198.51.100.3"))
      assert.strictEqual(offsite.headers.location, "/")
      const form = yield* send("GET", "/join", { ...funnel("198.51.100.3"), accept: "text/html" })
      assert.strictEqual(form.status, 200)
      assert.include(form.text, 'name="code"')
    })
  )

  it.effect("turns away wrong codes, and stops a client after 10 a minute", () =>
    Effect.gen(function* () {
      const wrong = yield* send("GET", "/join?code=nachos", funnel("192.0.2.50"))
      assert.strictEqual(wrong.status, 401)
      assert.include(wrong.text, "That code didn&#39;t work")
      assert.isUndefined(wrong.headers["set-cookie"])
      for (let i = 1; i < LIMITS.failedJoinsPerAddress; i++) {
        assert.strictEqual((yield* send("GET", `/join?code=wrong${i}`, funnel("192.0.2.50"))).status, 401)
      }
      // Even the right code, until the minute is up.
      const limited = yield* send("GET", "/join?code=pizza42", funnel("192.0.2.50"))
      assert.strictEqual(limited.status, 429)
      assert.isDefined(limited.headers["retry-after"])
      // Someone else at another address is fine.
      assert.strictEqual((yield* send("GET", "/join?code=pizza42", funnel("192.0.2.51"))).status, 303)
    })
  )

  it.effect("lets a guest have 3 songs waiting at once", () =>
    Effect.gen(function* () {
      const guest = yield* joinAs("198.51.100.20")
      const enqueue = (headers: Record<string, string>) =>
        Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient
          const request = HttpClientRequest.post("/queue").pipe(
            HttpClientRequest.setHeaders(headers),
            HttpClientRequest.bodyJsonUnsafe({ singer: "Ana", songId: SEED_SONGS[0]?.videoId })
          )
          const response = yield* client.execute(request)
          return { status: response.status, body: yield* response.text }
        })
      for (let i = 0; i < LIMITS.waitingSongs; i++) assert.strictEqual((yield* enqueue(guest)).status, 200)
      const fourth = yield* enqueue(guest)
      assert.strictEqual(fourth.status, 429)
      assert.strictEqual(JSON.parse(fourth.body)._tag, "TooManySongs")
      // The host's box isn't limited.
      assert.strictEqual((yield* enqueue({})).status, 200)
    })
  )

  it.effect("rate limits a guest's searches", () =>
    Effect.gen(function* () {
      const guest = yield* joinAs("198.51.100.30")
      for (let i = 0; i < LIMITS.search; i++) {
        assert.strictEqual((yield* send("GET", `/songs/suggestions?q=a${i}`, guest)).status, 200)
      }
      const limited = yield* send("GET", "/songs?search=queen", guest)
      assert.strictEqual(limited.status, 429)
      assert.isDefined(limited.headers["retry-after"])
    })
  )
})

layer(
  HttpRouter.serve(Layer.mergeAll(ApiRoutes, PartyRoutes.pipe(Layer.provide(Party.layerOff)), AudioStandIn), {
    disableLogger: true
  }).pipe(Layer.provideMerge(TestServer))
)("party code gate off", (it) => {
  it.effect("lets every request in, as before", () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* send("GET", "/queue", funnel())).status, 200)
      assert.strictEqual((yield* send("GET", "/audio/dQw4w9WgXcQ", funnel())).status, 200)
      const party = yield* send("GET", "/party", funnel())
      assert.deepStrictEqual(JSON.parse(party.text), { code: null, joinUrl: "https://party.example.ts.net/" })
      // /join has nothing to check, and goes straight on.
      const joined = yield* send("GET", "/join?code=anything&next=/tv", funnel())
      assert.strictEqual(joined.status, 303)
      assert.strictEqual(joined.headers.location, "/tv")
    })
  )
})

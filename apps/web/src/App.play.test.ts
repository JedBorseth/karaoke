// The whole app against the real server, in process: the API handlers from
// apps/server answer the browser's fetches, so these tests cover the typed
// client, the server-sent queue events and the components together.
import { Router } from "@effect/ui"
import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing"
import { Locator, TestHost } from "@effect/ui/testing"
import { assert, it } from "@effect/vitest"
import { ApiRoutes } from "@karaoke/server/http"
import { Context, Effect, Layer } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpRouter, HttpServer } from "effect/http"
import { KeyValueStore } from "effect/persistence"
import { App, appProps } from "./App.ts"
import { singerNameKey } from "./phone/SingerName.ts"
import { AppRoute } from "./routes.ts"

const origin = "http://192.168.1.20:3000"

/** A fresh in-memory server per test, reached through `fetch`. */
class TestServer extends Context.Service<TestServer, { readonly fetch: typeof globalThis.fetch }>()("test/TestServer") {
  static readonly layer = Layer.effect(
    TestServer,
    Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(ApiRoutes.pipe(Layer.provide(HttpServer.layerServices)))),
      (server) => Effect.promise(() => server.dispose())
    ).pipe(
      Effect.map((server) =>
        TestServer.of({
          fetch: (input, init) => server.handler(new Request(input, init))
        })
      )
    )
  )
}

// What main.ts provides, with the network swapped for the in-process server.
// Relative URLs need a base outside a browser.
const HttpClientTest = Layer.effect(
  HttpClient.HttpClient,
  Effect.map(HttpClient.HttpClient, HttpClient.mapRequestInput(HttpClientRequest.prependUrl(origin)))
).pipe(
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(
    Layer.effect(
      FetchHttpClient.Fetch,
      TestServer.useSync((server) => server.fetch)
    )
  )
)

const AppTest = (url: string) =>
  Layer.mergeAll(Router.memory({ routes: AppRoute, url }), HttpClientTest, KeyValueStore.layerMemory).pipe(
    Layer.provideMerge(TestServer.layer),
    Layer.provideMerge(TestHost.layer())
  )

it.layer(AppTest("/"), { buildPerTest: true })("App on a phone", (it) => {
  it.effect("queues a song and shows the singer's place from the live queue", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(App, appProps(origin))
      yield* play.expect(HtmlLocator.role("button", { name: "Add Bohemian Rhapsody" })).toExist()
      yield* play.expect(Locator.text("Nobody's in line yet. Be the first!")).toExist()

      yield* play.type(HtmlLocator.role("textbox", { name: "Your name" }), "Jed")
      yield* play.click(HtmlLocator.role("button", { name: "Add Bohemian Rhapsody" }))
      yield* play.expect(Locator.text("Added “Bohemian Rhapsody”. See you on stage!")).toExist()
      // The queue arrives over the server's event stream, and Jed is called up.
      yield* play.expect(Locator.text("You're up! Grab the mic")).toExist()
      yield* play.expect(Locator.text("Jed (you)")).toExist()

      // The host skips Jed's turn; the stage is open again.
      yield* play.click(HtmlLocator.role("button", { name: "Skip" }))
      yield* play.expect(Locator.text("Nobody's on stage.")).toExist()
      yield* play.expect(Locator.text("Pick a song to get in line.")).toExist()

      const store = yield* KeyValueStore.KeyValueStore
      assert.strictEqual(yield* store.get(singerNameKey), "Jed")
    })
  )
})

it.layer(AppTest("/tv?join=192.168.1.20:3000"), { buildPerTest: true })("App on the TV", (it) => {
  it.effect("loads the stage and follows the queue as phones add singers", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(App, appProps("http://localhost:3000"))
      yield* play.expect(Locator.text("The stage is open")).toExist()
      // `?join=` wins over the localhost origin, so phones get a reachable URL.
      yield* play.expect(HtmlLocator.role("img", { name: "Join at http://192.168.1.20:3000" })).toExist()
      yield* play.expect(HtmlLocator.role("alert")).toBeAbsent()

      // A phone queues two singers.
      const server = yield* TestServer
      const songs: ReadonlyArray<{ readonly videoId: string }> = yield* Effect.promise(() =>
        server.fetch(`${origin}/songs`).then((response) => response.json())
      )
      for (const [singer, song] of [
        ["Ana", songs[0]],
        ["Josh", songs[1]]
      ] as const) {
        yield* Effect.promise(() =>
          server.fetch(`${origin}/queue`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ singer, songId: song?.videoId })
          })
        )
      }

      // Ana is counted in; Josh waits.
      yield* play.expect(HtmlLocator.role("heading", { name: "Ana" })).toExist()
      yield* play.expect(Locator.text("Get ready")).toExist()
      yield* play
        .expect(Locator.inside(HtmlLocator.role("region", { name: "Up next" }), Locator.text("Josh")))
        .toExist()

      // The count-in runs before the TV plays Ana's song, and the in-process
      // server has no lyrics for it.
      yield* play.expect(HtmlLocator.role("timer", { name: "Count-in" })).toExist()
      const lyrics = HtmlLocator.role("region", { name: "Lyrics" })
      yield* play.expect(Locator.inside(lyrics, Locator.text("No synced lyrics for this song"))).toExist()
    })
  )

  it.effect("shares mic settings edited on /tv when navigating to /tv/mics", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(App, appProps("http://localhost:3000"))
      yield* play.click(HtmlLocator.role("button", { name: "Mics (M)" }))
      yield* play.change(HtmlLocator.role("slider", { name: "Mic 1 volume" }), "130")
      yield* play.change(HtmlLocator.role("slider", { name: "Reverb amount" }), "55")
      yield* play
        .expect(HtmlLocator.role("link", { name: "Device setup & latency test" }))
        .toHaveAttribute("href", AppRoute.TvMics.href())

      // Navigate from /tv to /tv/mics: the updated settings carry over.
      const router = yield* Router.Router
      yield* router.push(AppRoute.TvMics())
      yield* play.expect(HtmlLocator.role("heading", { name: "Mic monitoring & latency test" })).toExist()
      yield* play.expect(HtmlLocator.role("slider", { name: "Mic 1 volume" })).toHaveValue("130")
      yield* play.expect(HtmlLocator.role("slider", { name: "Reverb amount" })).toHaveValue("55")
    })
  )
})

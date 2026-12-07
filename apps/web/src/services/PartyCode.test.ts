import { assert, describe, it } from "@effect/vitest"
import { SongId } from "@karaoke/api"
import { Effect, Layer, Ref } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { KaraokeApi } from "./KaraokeApi.ts"
import { askForCodeOn401, codePageUrl } from "./PartyCode.ts"

/** The app's client against a server that answers every request with `status`, counting trips to the code page. */
const apiAnswering = (status: number, body: unknown, codePages: Ref.Ref<number>) =>
  KaraokeApi.layerHttp.pipe(
    Layer.provide(
      Layer.effect(
        HttpClient.HttpClient,
        Effect.map(HttpClient.HttpClient, (client) =>
          askForCodeOn401(Ref.update(codePages, (n) => n + 1))(
            HttpClient.mapRequestInput(client, HttpClientRequest.prependUrl("https://party.example"))
          )
        )
      )
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(
      Layer.succeed(FetchHttpClient.Fetch, () =>
        Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }))
      )
    )
  )

describe("askForCodeOn401", () => {
  it.effect("goes to the code page when the server wants the party code", () =>
    Effect.gen(function* () {
      const codePages = yield* Ref.make(0)
      const result = yield* KaraokeApi.use((api) =>
        api.enqueue({ singer: "Jed", songId: SongId.make("fJ9rUzIMcZQ") }).pipe(Effect.flip)
      ).pipe(
        Effect.provide(apiAnswering(401, { _tag: "PartyCodeRequired", message: "Enter the party code" }, codePages))
      )
      assert.strictEqual(result._tag, "ApiUnavailable")
      assert.strictEqual(yield* Ref.get(codePages), 1)
    })
  )

  it.effect("leaves other answers alone", () =>
    Effect.gen(function* () {
      const codePages = yield* Ref.make(0)
      const party = yield* KaraokeApi.use((api) => api.party).pipe(
        Effect.provide(
          apiAnswering(200, { code: "PIZZA42", joinUrl: "https://party.example/join?code=PIZZA42" }, codePages)
        )
      )
      assert.strictEqual(party.code, "PIZZA42")
      assert.strictEqual(yield* Ref.get(codePages), 0)
    })
  )
})

describe("codePageUrl", () => {
  it("comes back to the page that needed the code", () => {
    assert.strictEqual(codePageUrl("/"), "/join?next=%2F")
    assert.strictEqual(
      codePageUrl("/tv?join=https://x.example/"),
      "/join?next=%2Ftv%3Fjoin%3Dhttps%3A%2F%2Fx.example%2F"
    )
  })
})

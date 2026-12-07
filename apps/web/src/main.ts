import { BrowserHost, BrowserRouter } from "@effect/ui/html"
import { Effect, Layer } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { KeyValueStore } from "effect/persistence"
import { App, appProps } from "./App.ts"
import { AppRoute } from "./routes.ts"
import { askForCodeOn401, codePageUrl } from "./services/PartyCode.ts"

// A deploy replaces the hashed chunks; a TV left open would fail to load the
// lazy stage chunk, so reload and pick up the new build.
window.addEventListener("vite:preloadError", () => window.location.reload())

const root = document.getElementById("app")
if (root === null) throw new Error("Missing #app element")

// With a party code on the server, a 401 means this device must enter it
// (again): go to the code page, which comes back here afterwards.
const goToCodePage = Effect.sync(() =>
  window.location.assign(codePageUrl(`${window.location.pathname}${window.location.search}`))
)
const HttpClientLive = Layer.effect(
  HttpClient.HttpClient,
  Effect.map(HttpClient.HttpClient, askForCodeOn401(goToCodePage))
).pipe(Layer.provide(FetchHttpClient.layer))

// Platform Layers only. Each page provides its own domain Layers.
const Main = BrowserHost.mount(App, appProps(window.location.origin), root).pipe(
  Layer.provide([
    BrowserRouter.layer({ routes: AppRoute }),
    HttpClientLive,
    KeyValueStore.layerStorage(() => localStorage)
  ])
)

Layer.launch(Main).pipe(Effect.runFork)

import { BrowserHost, BrowserRouter } from "@effect/ui/html"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { KeyValueStore } from "effect/persistence"
import { App, appProps } from "./App.ts"
import { AppRoute } from "./routes.ts"

// A deploy replaces the hashed chunks; a TV left open would fail to load the
// lazy stage chunk, so reload and pick up the new build.
window.addEventListener("vite:preloadError", () => window.location.reload())

const root = document.getElementById("app")
if (root === null) throw new Error("Missing #app element")

// Platform Layers only. Each page provides its own domain Layers.
const Main = BrowserHost.mount(App, appProps(window.location.origin), root).pipe(
  Layer.provide([
    BrowserRouter.layer({ routes: AppRoute }),
    FetchHttpClient.layer,
    KeyValueStore.layerStorage(() => localStorage)
  ])
)

Layer.launch(Main).pipe(Effect.runFork)

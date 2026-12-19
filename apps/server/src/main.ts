import { createServer } from "node:http"
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import { Effect, Layer } from "effect"
import { HttpRouter } from "effect/http"
import { Catalog } from "./catalog/index.ts"
import { Routes } from "./http.ts"
import { hasWebBuild, WebRoutes, webDistDir } from "./web.ts"

const port = Number(process.env.PORT ?? 3000)
// Every address unless HOST says otherwise (`0.0.0.0` leaves out IPv6, which a router may not firewall).
const host = process.env.HOST

const catalogMode = process.env.KARAOKE_CATALOG ?? "youtube"
const CatalogLayer =
  catalogMode === "memory"
    ? Catalog.layerMemory
    : catalogMode === "youtube"
      ? Catalog.layerYouTube
      : (() => {
          throw new Error(`Invalid KARAOKE_CATALOG="${catalogMode}" (expected "youtube" or "memory")`)
        })()

// Serve the web app too once it's been built (`pnpm build`). In development
// the Vite dev server serves it instead and proxies API calls here.
const Web = hasWebBuild(webDistDir)
  ? WebRoutes(webDistDir)
  : Layer.effectDiscard(Effect.logInfo("No web build found; serving the API only. Run `pnpm build` to serve the app."))

const HttpServerLive = HttpRouter.serve(Layer.mergeAll(Routes, Web)).pipe(
  Layer.provide(CatalogLayer),
  Layer.provide(NodeHttpServer.layer(createServer, { port, host }))
)

Layer.launch(HttpServerLive).pipe(NodeRuntime.runMain)

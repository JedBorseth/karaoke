import { createServer } from "node:http"
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import { Effect, Layer } from "effect"
import { HttpRouter } from "effect/http"
import { Routes } from "./http.ts"
import { hasWebBuild, WebRoutes, webDistDir } from "./web.ts"

const port = Number(process.env.PORT ?? 3000)

// Serve the web app too once it's been built (`pnpm build`). In development
// the Vite dev server serves it instead and proxies API calls here.
const Web = hasWebBuild(webDistDir)
  ? WebRoutes(webDistDir)
  : Layer.effectDiscard(Effect.logInfo("No web build found; serving the API only. Run `pnpm build` to serve the app."))

const HttpServerLive = HttpRouter.serve(Layer.mergeAll(Routes, Web)).pipe(
  Layer.provide(NodeHttpServer.layer(createServer, { port }))
)

Layer.launch(HttpServerLive).pipe(NodeRuntime.runMain)

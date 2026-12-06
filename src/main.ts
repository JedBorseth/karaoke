import { NodeHttpServer, NodeRuntime } from "@effect/platform-node"
import { Layer } from "effect"
import { HttpRouter } from "effect/http"
import { createServer } from "node:http"
import { Routes } from "./server/http.ts"

const port = Number(process.env.PORT ?? 3000)

const HttpServerLive = HttpRouter.serve(Routes).pipe(
  Layer.provide(NodeHttpServer.layer(createServer, { port }))
)

Layer.launch(HttpServerLive).pipe(NodeRuntime.runMain)

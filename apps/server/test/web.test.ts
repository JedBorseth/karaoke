import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NodeHttpServer } from "@effect/platform-node"
import { afterAll, assert, describe, it } from "@effect/vitest"
import { Layer } from "effect"
import { HttpRouter } from "effect/http"
import { ApiRoutes } from "../src/http.ts"
import { hasWebBuild, WebRoutes } from "../src/web.ts"

// A stand-in for apps/web/dist.
const dist = mkdtempSync(join(tmpdir(), "karaoke-web-"))
writeFileSync(join(dist, "index.html"), "<!doctype html><title>Karaoke</title>")
mkdirSync(join(dist, "assets"))
writeFileSync(join(dist, "assets", "app.js"), "console.log('karaoke')")

const app = HttpRouter.toWebHandler(
  Layer.mergeAll(ApiRoutes, WebRoutes(dist)).pipe(Layer.provide(NodeHttpServer.layerHttpServices))
)

afterAll(async () => {
  await app.dispose()
  rmSync(dist, { recursive: true, force: true })
})

const get = (path: string, accept = "text/html") =>
  app.handler(new Request(`http://localhost${path}`, { headers: { accept } }))

describe("web app serving", () => {
  it("detects a build", () => {
    assert.isTrue(hasWebBuild(dist))
    assert.isFalse(hasWebBuild(join(dist, "assets")))
  })

  it("serves index.html for the app's pages", async () => {
    for (const path of ["/", "/tv", "/tv?join=http%3A%2F%2Fexample.test"]) {
      const response = await get(path)
      assert.strictEqual(response.status, 200, path)
      assert.include(response.headers.get("content-type"), "text/html", path)
      assert.include(await response.text(), "<title>Karaoke</title>", path)
    }
  })

  it("serves built assets", async () => {
    const response = await get("/assets/app.js", "*/*")
    assert.strictEqual(response.status, 200)
    assert.include(response.headers.get("content-type"), "javascript")
    assert.strictEqual(await response.text(), "console.log('karaoke')")
  })

  it("lets API routes win over the catch-all", async () => {
    const queue = await get("/queue", "application/json")
    assert.strictEqual(queue.status, 200)
    assert.deepStrictEqual(await queue.json(), [])

    const songs = await get("/songs", "text/html")
    assert.strictEqual(songs.status, 200)
    assert.include(songs.headers.get("content-type"), "application/json")

    const health = await get("/health")
    assert.strictEqual(health.status, 204)
  })

  it("answers 404 for missing files", async () => {
    const response = await get("/assets/missing.js", "*/*")
    assert.strictEqual(response.status, 404)
  })
})

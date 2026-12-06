import { existsSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { HttpStaticServer } from "effect/http"

/** Where `pnpm build` puts the web app. `WEB_DIST` overrides it. */
export const webDistDir = process.env.WEB_DIST ?? fileURLToPath(new URL("../../web/dist", import.meta.url))

/** Whether `root` holds a built web app. */
export const hasWebBuild = (root: string) => existsSync(join(root, "index.html"))

/**
 * Serves the built web app from `root`, falling back to `index.html` for page
 * requests such as `/` and `/tv` (the app routes them in the browser).
 *
 * It is a `GET /*` catch-all, so every API route, being more specific, still
 * wins. Requests for files that don't exist, and non-HTML requests, get 404.
 */
export const WebRoutes = (root: string) => HttpStaticServer.layer({ root, spa: true })

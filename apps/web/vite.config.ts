import { DevToolsVite } from "@effect/ui-devtools/node"
import { Api } from "@karaoke/api"
import tailwindcss from "@tailwindcss/vite"
import { defineConfig, type ProxyOptions } from "vite"

// The API server (apps/server). `pnpm dev` at the repo root starts both.
const apiTarget = process.env.KARAOKE_API ?? `http://127.0.0.1:${process.env.PORT ?? 3000}`

// Proxy every top-level path the API contract declares (`/songs`, `/queue`,
// ...), so new endpoints work without touching this file, plus the server's
// routes outside the contract (`/join` is the party code's). Everything else,
// such as `/` and `/tv`, is the web app.
const apiPrefixes = new Set(["/openapi.json", "/docs", "/audio", "/join"])
for (const group of Object.values(Api.groups)) {
  for (const endpoint of Object.values(group.endpoints)) {
    const segment = endpoint.path.split("/")[1]
    if (segment) apiPrefixes.add(`/${segment}`)
  }
}
const proxy: Record<string, ProxyOptions> = {}
for (const prefix of apiPrefixes) {
  // Match `/queue` and `/queue/...`, never `/queueing`.
  // `xfwd` marks requests as proxied (X-Forwarded-For), so with a party code
  // set, phones on the LAN need it here too instead of passing as this box.
  proxy[`^${prefix.replace(".", "\\.")}(/|\\?|$)`] = { target: apiTarget, xfwd: true }
}

export default defineConfig({
  plugins: [
    tailwindcss(),
    DevToolsVite.plugin({
      overlay: { position: "BottomRight", exclude: ["TickedFrame"] }
    })
  ],
  server: {
    // Listen on the LAN so phones can open the dev server from the TV's QR code.
    host: true,
    proxy
  },
  preview: { host: true, proxy }
})

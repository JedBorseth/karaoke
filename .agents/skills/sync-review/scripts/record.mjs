// Records a take on the TV: node record.mjs <outDir> <videoId> [--test seconds]
// Env: CH (chrome-headless-shell), BASE (server, default http://localhost:3419),
// W/H (viewport, 1920x1080), DSF (device scale factor; 0.5 keeps ~25 fps),
// RESTART=1 with --test to restart the song first.
// Writes frames/ + frames.json (screencast), audio.webm (what the TV played),
// take.json (song clock + when each lyric word lit up), console.log.

import fs from "node:fs"
import path from "node:path"
import { chromium } from "playwright-core"

const [outDir, videoId, flag, flagValue] = process.argv.slice(2)
const testSeconds = flag === "--test" ? Number(flagValue) : 0
const base = process.env.BASE ?? "http://localhost:3419"
const width = Number(process.env.W ?? 1920)
const height = Number(process.env.H ?? 1080)
const here = path.dirname(new URL(import.meta.url).pathname)

fs.mkdirSync(path.join(outDir, "frames"), { recursive: true })
const audioPath = path.join(outDir, "audio.webm")
fs.writeFileSync(audioPath, Buffer.alloc(0))

const api = async (method, p) => {
  const r = await fetch(base + p, { method })
  return r.headers.get("content-type")?.includes("json") ? r.json() : r.status
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const browser = await chromium.launch({
  executablePath: process.env.CH,
  args: [
    "--autoplay-policy=no-user-gesture-required",
    "--use-gl=angle",
    "--use-angle=swiftshader",
    "--enable-unsafe-swiftshader",
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    "--disable-gpu-compositing"
  ]
})
const context = await browser.newContext({
  viewport: { width, height },
  deviceScaleFactor: Number(process.env.DSF ?? 1),
  permissions: ["microphone"]
})
await context.exposeBinding("__saveChunk", (_src, b64) => fs.appendFileSync(audioPath, Buffer.from(b64, "base64")))
const config = {
  vocalsUrl: `/karaoke/${videoId}/vocals.m4a`,
  singerGain: 1,
  singerLagSeconds: Number(process.env.LAG ?? 0)
}
await context.addInitScript(
  `window.__recConfig = ${JSON.stringify(config)};\n${fs.readFileSync(path.join(here, "inject.js"), "utf8")}`
)

const page = await context.newPage()
const log = fs.createWriteStream(path.join(outDir, "console.log"))
page.on("console", (m) => log.write(`[${new Date().toISOString()}] ${m.type()}: ${m.text()}\n`))
page.on("pageerror", (e) => log.write(`[${new Date().toISOString()}] pageerror: ${e.message}\n`))

await page.goto(`${base}/tv?join=http://karaoke.local:3417/`)

const cdp = await context.newCDPSession(page)
const frames = []
let n = 0
cdp.on("Page.screencastFrame", async ({ data, metadata, sessionId }) => {
  const file = `f${String(n++).padStart(6, "0")}.jpg`
  fs.writeFileSync(path.join(outDir, "frames", file), Buffer.from(data, "base64"))
  frames.push({ file, t: metadata.timestamp })
  cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {})
})
await cdp.send("Page.startScreencast", { format: "jpeg", quality: 88, everyNthFrame: 1 })

await sleep(2000)
await page.evaluate(() => window.__startRec())
console.log("recording; singer ready:", await page.evaluate(() => window.__singerReady ?? window.__singerError))

const started = Date.now()
if (testSeconds > 0) {
  if (process.env.RESTART) console.log("restart:", JSON.stringify(await api("POST", "/session/restart")).slice(0, 80))
  await sleep(testSeconds * 1000)
} else {
  console.log("restart:", JSON.stringify(await api("POST", "/session/restart")).slice(0, 120))
  let sawResults = false
  let resultsAt = 0
  while (Date.now() - started < 15 * 60_000) {
    await sleep(1000)
    const s = await api("GET", "/session")
    const tag = s?.stage?._tag
    if (tag === "Results" && !sawResults) {
      sawResults = true
      resultsAt = Date.now()
      console.log("results on stage")
    }
    if (sawResults && Date.now() - resultsAt > 11_000) break
    if (sawResults && tag === "Idle") break
  }
}

await cdp.send("Page.stopScreencast")
const take = await page.evaluate(() => ({ songZero: window.__songZero, words: window.__words, clock: window.__clock }))
fs.writeFileSync(path.join(outDir, "take.json"), JSON.stringify({ videoId, ...take }))
await page.evaluate(() => window.__stopRec())
await sleep(500)
fs.writeFileSync(path.join(outDir, "frames.json"), JSON.stringify(frames))
console.log(`frames: ${frames.length} over ${((frames.at(-1)?.t ?? 0) - (frames[0]?.t ?? 0)).toFixed(1)}s`)
await browser.close()

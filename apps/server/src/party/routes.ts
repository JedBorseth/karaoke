import { Api } from "@karaoke/api"
import { ByteSize, Effect, Layer, Option } from "effect"
import { HttpIncomingMessage, HttpRouter, HttpServerRequest, HttpServerResponse, UrlParams } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { COOKIE_NAME, isHttps } from "./code.ts"
import { type JoinResult, Party, type Throttled } from "./Party.ts"

/*
 * The party code gate over HTTP (see Party.ts and README "Hosting a party"):
 *
 * - `PartyGate`, middleware in front of every route. With a code set, a
 *   request that isn't from this box, the tailnet or a guest with a session
 *   cookie gets 401: the "Enter party code" page for pages, else
 *   `{ "_tag": "PartyCodeRequired" }`. `/health` and `/join` stay open.
 *   Guests' searches and song adds are rate limited (429).
 * - `GET /join` shows the form, and with `?code=` checks it; `POST /join`
 *   checks the form's. The right code sets the session cookie and redirects
 *   to the page the guest wanted (`next`, `/` by default).
 * - `GET /party`, the code and join URL for the TV's QR code.
 */

/** Paths anyone may reach. */
const OPEN_PATHS = new Set(["/health", "/join"])

/** The app's pages, where a refused browser gets the code form, and where joining may lead back to. */
const PAGES = new Set(["/", "/tv", "/tv/mics"])

const splitUrl = (url: string): { readonly path: string; readonly search: string } => {
  const index = url.indexOf("?")
  return index === -1 ? { path: url, search: "" } : { path: url.slice(0, index), search: url.slice(index) }
}

/** Where to send someone after they join: one of the app's pages (with its query), else `/`. */
export const safeNext = (next: string | undefined): string => {
  if (next === undefined || !next.startsWith("/") || next.startsWith("//") || next.includes("\\")) return "/"
  const { path, search } = splitUrl(next)
  return PAGES.has(path) && !/[\s<>"']/.test(search) ? `${path}${search}` : "/"
}

const throttledKind = (method: string, path: string): Throttled | undefined => {
  if (method === "GET" && (path === "/songs" || path.startsWith("/songs/"))) return "search"
  if (method === "POST" && path === "/queue") return "enqueue"
  return undefined
}

const noStore = { "cache-control": "no-store" }

const wantsPage = (request: HttpServerRequest.HttpServerRequest) =>
  (request.method === "GET" || request.method === "HEAD") && (request.headers.accept ?? "").includes("text/html")

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c)

/** The "Enter party code" page, self-contained so it works before the guest may load the app. */
export const codePage = (options: { readonly next: string; readonly error?: string | undefined }) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Enter party code · Karaoke</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100dvh; display: grid; place-items: center; padding: 16px;
    background: #0b0a12; color: #fff; font: 18px/1.4 system-ui, sans-serif; }
  main { width: 100%; max-width: 22rem; display: flex; flex-direction: column; gap: 16px; }
  h1 { margin: 0; font-size: 2rem; font-weight: 900; }
  p { margin: 0; color: rgb(255 255 255 / 0.7); }
  form { display: flex; flex-direction: column; gap: 16px; }
  label { display: flex; flex-direction: column; gap: 8px; font-weight: 600; }
  input { font: inherit; font-size: 1.5rem; letter-spacing: 0.1em; text-transform: uppercase; padding: 12px 16px;
    border-radius: 12px; border: 2px solid rgb(255 255 255 / 0.2); background: rgb(255 255 255 / 0.06); color: #fff; }
  input:focus { outline: none; border-color: #ff3d8b; }
  button { font: inherit; font-weight: 800; padding: 14px; border: 0; border-radius: 12px; background: #ff3d8b; color: #fff; }
  .error { padding: 12px; border-radius: 12px; background: rgb(239 68 68 / 0.2); color: #fecaca; }
</style>
</head>
<body>
<main>
<h1>Enter party code</h1>
<p>It's under the QR code on the TV.</p>
${options.error === undefined ? "" : `<p class="error" role="alert">${escapeHtml(options.error)}</p>`}
<form method="post" action="/join">
<label>Party code
<input name="code" required autofocus autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="64">
</label>
<input type="hidden" name="next" value="${escapeHtml(options.next)}">
<button type="submit">Join</button>
</form>
</main>
</body>
</html>
`

const page = (status: number, options: { readonly next: string; readonly error?: string }, headers = {}) =>
  HttpServerResponse.html(codePage(options)).pipe(
    HttpServerResponse.setStatus(status),
    HttpServerResponse.setHeaders({ ...noStore, ...headers })
  )

/** What a refused request gets. */
const refuse = (request: HttpServerRequest.HttpServerRequest, path: string, search: string) =>
  wantsPage(request)
    ? page(401, { next: safeNext(`${path}${search}`) })
    : HttpServerResponse.jsonUnsafe(
        { _tag: "PartyCodeRequired", message: "Enter the party code at /join first." },
        { status: 401, headers: noStore }
      )

const slowDown = (retryAfterSeconds: number) =>
  HttpServerResponse.jsonUnsafe(
    { _tag: "SlowDown", message: "Too many requests. Wait a moment and try again.", retryAfterSeconds },
    { status: 429, headers: { ...noStore, "retry-after": String(retryAfterSeconds) } }
  )

/** Lets a request through only when the party code gate allows it. Global: every route, the web app's too. */
export const PartyGate = HttpRouter.middleware(
  Effect.gen(function* () {
    const party = yield* Party
    return (app) =>
      Effect.gen(function* () {
        if (Option.isNone(party.code)) return yield* app
        const request = yield* HttpServerRequest.HttpServerRequest
        const { path, search } = splitUrl(request.url)
        if (OPEN_PATHS.has(path)) return yield* app
        const who = yield* party.access(request)
        if (who._tag === "Denied") return refuse(request, path, search)
        if (who._tag === "Guest") {
          const kind = throttledKind(request.method, path)
          if (kind !== undefined) {
            const wait = yield* party.throttle(who.guestId, kind)
            if (Option.isSome(wait)) return slowDown(wait.value)
          }
        }
        return yield* app
      })
  }),
  { global: true }
)

const respondToJoin = (request: HttpServerRequest.HttpServerRequest, result: JoinResult, next: string) => {
  switch (result._tag) {
    case "Open":
      return HttpServerResponse.redirect(next, { status: 303, headers: noStore })
    case "Joined":
      return HttpServerResponse.redirect(next, { status: 303, headers: noStore }).pipe(
        HttpServerResponse.setCookieUnsafe(COOKIE_NAME, result.cookie, {
          httpOnly: true,
          secure: isHttps(request),
          sameSite: "lax",
          path: "/",
          maxAge: `${result.maxAgeSeconds} seconds`
        })
      )
    case "WrongCode":
      return page(401, { next, error: "That code didn't work. Check the TV and try again." })
    case "TooManyTries":
      return page(
        429,
        { next, error: "Too many wrong codes. Wait a minute and try again." },
        { "retry-after": String(result.retryAfterSeconds) }
      )
  }
}

const join = (party: Party["Service"], code: string | undefined, next: string) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (code === undefined || code.trim() === "") {
      // Already in (or no code needed): go straight on.
      const who = yield* party.access(request)
      return who._tag === "Denied"
        ? page(200, { next })
        : HttpServerResponse.redirect(next, { status: 303, headers: noStore })
    }
    return respondToJoin(request, yield* party.join(request, code), next)
  })

/** `GET /join` and `POST /join`. Needs `Party`. */
export const JoinRoutes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const party = yield* Party
    yield* router.add(
      "GET",
      "/join",
      Effect.gen(function* () {
        const params = yield* HttpServerRequest.ParsedSearchParams
        const first = (name: string) => {
          const value = params[name]
          return typeof value === "string" ? value : value?.[0]
        }
        return yield* join(party, first("code"), safeNext(first("next")))
      })
    )
    yield* router.add(
      "POST",
      "/join",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const form = yield* request.urlParamsBody.pipe(
          Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(4)),
          Effect.option
        )
        if (Option.isNone(form)) return HttpServerResponse.text("Expected a form with the party code", { status: 400 })
        const field = (name: string) => Option.getOrUndefined(UrlParams.getFirst(form.value, name))
        return yield* join(party, field("code"), safeNext(field("next")))
      })
    )
  })
)

/** `GET /party`. Needs `Party`. */
export const PartyHandlers = HttpApiBuilder.group(
  Api,
  "party",
  Effect.fn(function* (handlers) {
    const party = yield* Party
    return handlers.handle("get", () =>
      Effect.gen(function* () {
        return party.info(yield* HttpServerRequest.HttpServerRequest)
      })
    )
  })
)

/** The gate and `/join`, for the full server. Needs `Party`. */
export const PartyRoutes = Layer.mergeAll(PartyGate, JoinRoutes)

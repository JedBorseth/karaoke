import { createHmac, timingSafeEqual } from "node:crypto"
import { Option } from "effect"
import type { HttpServerRequest } from "effect/http"

/*
 * The pure half of the party code gate: matching codes, signing session
 * cookies and telling where a request came from. `Party.ts` holds the state.
 *
 * Where a request came from (see README "Hosting a party"):
 * - Tailscale Serve and Funnel proxy to `http://127.0.0.1:<port>` and add
 *   `X-Forwarded-Host` (always), `X-Forwarded-For` and, over HTTPS,
 *   `X-Forwarded-Proto` to every request they pass on, Funnel's included.
 *   So a loopback connection that carries none of the proxy headers below
 *   came from this box itself (local development or a kiosk TV on the box).
 * - A loopback connection with proxy headers came through a local proxy, and
 *   its client is the last `X-Forwarded-For` entry: Tailscale sets that
 *   header to the address it accepted the connection from, replacing any
 *   copy the client sent.
 * - Tailscale Serve adds `Tailscale-User-Login` for tailnet users only, never
 *   for Funnel traffic, and removes copies sent by clients
 *   (https://tailscale.com/kb/1312/serve#identity-headers). It is trusted
 *   only on a proxied loopback connection: anyone who reaches the port
 *   directly could send it.
 */

/** The session cookie set by `/join`. */
export const COOKIE_NAME = "karaoke_party"

/** How long a guest stays in without typing the code again. */
export const SESSION_SECONDS = 12 * 60 * 60

/** Codes shorter than this, without spaces and dashes, are refused at startup. */
export const MIN_CODE_LENGTH = 4

/** Longer input can't be a code; it's refused before any work. */
const MAX_INPUT_LENGTH = 200

/**
 * A code as guests may type it: any case, with spaces and dashes (of any
 * kind) anywhere. "pizza-42", "PIZZA 42" and "Pizza42" are all `PIZZA42`.
 */
export const normalizeCode = (input: string): string =>
  input
    .normalize("NFKC")
    .replace(/[\s\u002d\u2010-\u2015\u2212]+/g, "")
    .toUpperCase()

const hmac = (key: Uint8Array | string, data: string): Buffer => createHmac("sha256", key).update(data).digest()

/**
 * Whether `input` is the party `code` (already normalized), in constant
 * time: both sides are hashed with the process secret first, so the
 * comparison sees two equal-length digests and leaks neither the code's
 * length nor how much of it matched.
 */
export const codeMatches = (secret: Uint8Array, code: string, input: string): boolean => {
  if (input.length > MAX_INPUT_LENGTH) return false
  const expected = hmac(secret, `code\0${code}`)
  const actual = hmac(secret, `code\0${normalizeCode(input)}`)
  return timingSafeEqual(expected, actual)
}

/**
 * The key that signs session cookies: from the per-process secret and the
 * code, so restarting the server or changing the code ends every session.
 */
export const cookieKey = (secret: Uint8Array, code: string): Buffer => hmac(secret, `karaoke party cookie v1\0${code}`)

const COOKIE = /^v1\.([A-Za-z0-9_-]{22})\.(\d{1,12})\.([A-Za-z0-9_-]{43})$/

/** A session cookie's value for `guestId` (22 base64url characters), good until `expiresAtSeconds`. */
export const signSession = (key: Uint8Array, guestId: string, expiresAtSeconds: number): string => {
  const payload = `v1.${guestId}.${expiresAtSeconds}`
  return `${payload}.${hmac(key, payload).toString("base64url")}`
}

/** The guest a session cookie names, when its signature is ours and it hasn't expired. */
export const verifySession = (key: Uint8Array, value: string, nowSeconds: number): Option.Option<string> => {
  const match = COOKIE.exec(value)
  if (match === null) return Option.none()
  const [, guestId = "", expires = "", signature = ""] = match
  const expected = hmac(key, `v1.${guestId}.${expires}`)
  const actual = Buffer.from(signature, "base64url")
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return Option.none()
  return Number(expires) > nowSeconds ? Option.some(guestId) : Option.none()
}

/** 127.0.0.0/8 and ::1, also as IPv4-mapped IPv6 (`::ffff:127.0.0.1`). */
export const isLoopbackAddress = (address: string): boolean => {
  const bare = address.startsWith("[") && address.endsWith("]") ? address.slice(1, -1) : address
  const v4 = bare.toLowerCase().startsWith("::ffff:") ? bare.slice(7) : bare
  return v4 === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4)
}

/** Headers that say a proxy passed the request on. Any `Tailscale-*` header counts too. */
const PROXY_HEADERS = new Set([
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  "via"
])

export const hasProxyHeaders = (headers: Readonly<Record<string, string | undefined>>): boolean =>
  Object.keys(headers).some((name) => {
    const lower = name.toLowerCase()
    return PROXY_HEADERS.has(lower) || lower.startsWith("tailscale-")
  })

type Request = Pick<HttpServerRequest.HttpServerRequest, "headers" | "peerAddress">

const fromLoopback = (request: Request): boolean =>
  Option.match(request.peerAddress, { onNone: () => false, onSome: isLoopbackAddress })

/** A connection from this box itself, not through a proxy: local development or a kiosk TV on the box. */
export const isLocal = (request: Request): boolean => fromLoopback(request) && !hasProxyHeaders(request.headers)

/** A request that a proxy on this box (Tailscale Serve or Funnel) passed on. */
export const viaLocalProxy = (request: Request): boolean => fromLoopback(request) && hasProxyHeaders(request.headers)

/** The tailnet user Tailscale Serve vouches for, if this request came through it from the tailnet. */
export const tailnetUser = (request: Request): Option.Option<string> => {
  if (!viaLocalProxy(request) || request.headers["tailscale-funnel-request"] !== undefined) return Option.none()
  const login = request.headers["tailscale-user-login"]?.trim() ?? ""
  return login === "" ? Option.none() : Option.some(login)
}

/**
 * Who to count failed joins and guest limits against: the client a local
 * proxy names in `X-Forwarded-For` (its last entry, the one the proxy
 * added), else the connection's own address. A client that connects
 * directly can't pick its address this way.
 */
export const clientAddress = (request: Request): string => {
  const forwarded = viaLocalProxy(request) ? request.headers["x-forwarded-for"] : undefined
  const last = forwarded?.split(",").at(-1)?.trim() ?? ""
  if (last !== "" && last.length <= 64) return last
  return Option.getOrElse(request.peerAddress, () => "unknown")
}

const HOST = /^(?:\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::\d{1,5})?$/i

/** Whether the request reached a local proxy over HTTPS, so cookies can be `Secure`. */
export const isHttps = (request: Request): boolean =>
  viaLocalProxy(request) && request.headers["x-forwarded-proto"]?.trim().toLowerCase() === "https"

/** The origin the client used to reach the server: the proxy's public one, or the Host header. */
export const publicOrigin = (request: Request): string => {
  const forwardedHost = viaLocalProxy(request) ? request.headers["x-forwarded-host"]?.split(",")[0]?.trim() : undefined
  const host = [forwardedHost, request.headers.host?.trim()].find((h) => h !== undefined && HOST.test(h)) ?? "localhost"
  return `${isHttps(request) ? "https" : "http"}://${host}`
}

/** The URL a phone opens to join: straight in with the code, or the app itself when there is none. */
export const joinUrlFor = (origin: string, code: Option.Option<string>): string =>
  Option.match(code, {
    onNone: () => `${origin}/`,
    onSome: (c) => `${origin}/join?code=${encodeURIComponent(c)}`
  })

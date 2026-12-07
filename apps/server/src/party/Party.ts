import { randomBytes } from "node:crypto"
import { type Party as PartyInfo, type QueueEntry, type QueueEntryId, TooManySongs } from "@karaoke/api"
import { Clock, Config, Context, Effect, Layer, Option, Redacted, Semaphore } from "effect"
import { HttpServerRequest } from "effect/http"
import {
  COOKIE_NAME,
  clientAddress,
  codeMatches,
  cookieKey,
  isLocal,
  joinUrlFor,
  MIN_CODE_LENGTH,
  normalizeCode,
  publicOrigin,
  SESSION_SECONDS,
  signSession,
  tailnetUser,
  verifySession
} from "./code.ts"
import { WindowCounter } from "./limits.ts"

/*
 * The party code gate's state: the code, this process's signing secret, and
 * the counters behind its limits. The HTTP side is in routes.ts.
 */

/** Who a request is, as far as the gate cares. */
export type Access =
  /** No party code is set: everyone is let in, as before. */
  | { readonly _tag: "Open" }
  /** This box itself, not through a proxy. */
  | { readonly _tag: "Local" }
  /** A tailnet user, vouched for by Tailscale Serve. */
  | { readonly _tag: "Tailnet"; readonly login: string }
  /** Someone who entered the code, with the id their session cookie carries. */
  | { readonly _tag: "Guest"; readonly guestId: string }
  | { readonly _tag: "Denied" }

export type JoinResult =
  | { readonly _tag: "Joined"; readonly cookie: string; readonly maxAgeSeconds: number }
  /** The gate is off: nothing to join. */
  | { readonly _tag: "Open" }
  | { readonly _tag: "WrongCode" }
  | { readonly _tag: "TooManyTries"; readonly retryAfterSeconds: number }

/** Requests a guest makes often enough to need a cap. */
export type Throttled = "search" | "enqueue"

export const LIMITS = {
  /** Failed joins per client address per minute. */
  failedJoinsPerAddress: 10,
  /** Failed joins from everyone per minute, against guessing from many addresses. */
  failedJoinsTotal: 100,
  /** Song searches and suggestions per guest per minute. The phone waits for typing to pause. */
  search: 40,
  /** Songs added per guest per minute. */
  enqueue: 10,
  /** Songs one guest may have waiting at once. */
  waitingSongs: 3
} as const

const MINUTE = 60_000

export class Party extends Context.Service<
  Party,
  {
    /** The party code, normalized; `None` when the gate is off. */
    readonly code: Option.Option<string>
    readonly access: (request: HttpServerRequest.HttpServerRequest) => Effect.Effect<Access>
    /** Checks a code someone typed, refusing clients with too many wrong ones this minute. */
    readonly join: (request: HttpServerRequest.HttpServerRequest, input: string) => Effect.Effect<JoinResult>
    /** The code and join URL for the TV's QR code, as this request reached the server. */
    readonly info: (request: HttpServerRequest.HttpServerRequest) => PartyInfo
    /** Counts a guest's request; `Some(seconds to wait)` once they've made too many this minute. */
    readonly throttle: (guestId: string, kind: Throttled) => Effect.Effect<Option.Option<number>>
    /**
     * Runs `enqueue` for the current request unless it is a guest's who has
     * `LIMITS.waitingSongs` songs waiting in `waiting` already.
     */
    readonly limitWaiting: <E, R>(
      waiting: Effect.Effect<ReadonlyArray<QueueEntry>>,
      enqueue: Effect.Effect<QueueEntry, E, R>
    ) => Effect.Effect<QueueEntry, E | TooManySongs, R | HttpServerRequest.HttpServerRequest>
  }
>()("karaoke/Party") {
  /** No party code: every request is let in. */
  static readonly layerOff = Layer.sync(Party, () => makeParty(Option.none(), randomBytes(32)))

  /** A gate with `code` (as guests would type it) and a fresh secret. */
  static readonly layerCode = (code: string) =>
    Layer.effect(
      Party,
      Effect.map(validCode(code), (valid) => makeParty(Option.some(valid), randomBytes(32)))
    )

  /** `KARAOKE_PARTY_CODE`, when it is set and not blank. */
  static readonly layer = Layer.effect(
    Party,
    Effect.gen(function* () {
      const configured = yield* Config.option(Config.Redacted("KARAOKE_PARTY_CODE"))
      const raw = Option.map(configured, Redacted.value)
      if (Option.isNone(raw) || raw.value.trim() === "") return makeParty(Option.none(), randomBytes(32))
      const code = yield* validCode(raw.value)
      yield* Effect.logInfo("Party code is on: guests need the code, tailnet users and this box don't.")
      return makeParty(Option.some(code), randomBytes(32))
    })
  )
}

const validCode = (raw: string) => {
  const code = normalizeCode(raw)
  return code.length >= MIN_CODE_LENGTH
    ? Effect.succeed(code)
    : Effect.die(
        new Error(`KARAOKE_PARTY_CODE must have at least ${MIN_CODE_LENGTH} characters besides spaces and dashes`)
      )
}

const nowMillis = Clock.currentTimeMillis

export const makeParty = (code: Option.Option<string>, secret: Uint8Array): Party["Service"] => {
  const key = Option.map(code, (c) => cookieKey(secret, c))
  const failedJoins = new WindowCounter(LIMITS.failedJoinsPerAddress, MINUTE)
  const allFailedJoins = new WindowCounter(LIMITS.failedJoinsTotal, MINUTE)
  const throttles: Record<Throttled, WindowCounter> = {
    search: new WindowCounter(LIMITS.search, MINUTE),
    enqueue: new WindowCounter(LIMITS.enqueue, MINUTE)
  }
  /** The entries each guest added, pruned to the ones still waiting whenever they add another. */
  const songsByGuest = new Map<string, Set<QueueEntryId>>()
  const enqueueing = Semaphore.makeUnsafe(1)
  const ALL = "*"

  const access = (request: HttpServerRequest.HttpServerRequest): Effect.Effect<Access> =>
    Effect.gen(function* () {
      if (Option.isNone(key)) return { _tag: "Open" } as const
      if (isLocal(request)) return { _tag: "Local" } as const
      const login = tailnetUser(request)
      if (Option.isSome(login)) return { _tag: "Tailnet", login: login.value } as const
      const cookie = request.cookies[COOKIE_NAME]
      if (cookie !== undefined) {
        const now = yield* nowMillis
        const guest = verifySession(key.value, cookie, Math.floor(now / 1000))
        if (Option.isSome(guest)) return { _tag: "Guest", guestId: guest.value } as const
      }
      return { _tag: "Denied" } as const
    })

  return Party.of({
    code,
    access,
    join: (request, input) =>
      Effect.gen(function* () {
        if (Option.isNone(code) || Option.isNone(key)) return { _tag: "Open" } as const
        const now = yield* nowMillis
        const address = clientAddress(request)
        if (failedJoins.isFull(address, now) || allFailedJoins.isFull(ALL, now)) {
          const wait = Math.max(failedJoins.retryAfterMs(address, now), allFailedJoins.retryAfterMs(ALL, now))
          return { _tag: "TooManyTries", retryAfterSeconds: Math.max(1, Math.ceil(wait / 1000)) } as const
        }
        if (!codeMatches(secret, code.value, input)) {
          failedJoins.add(address, now)
          allFailedJoins.add(ALL, now)
          yield* Effect.logInfo("Wrong party code", address)
          return { _tag: "WrongCode" } as const
        }
        const guestId = randomBytes(16).toString("base64url")
        const expires = Math.floor(now / 1000) + SESSION_SECONDS
        return {
          _tag: "Joined",
          cookie: signSession(key.value, guestId, expires),
          maxAgeSeconds: SESSION_SECONDS
        } as const
      }),
    info: (request) => ({
      code: Option.getOrNull(code),
      joinUrl: joinUrlFor(publicOrigin(request), code)
    }),
    throttle: (guestId, kind) =>
      Effect.map(nowMillis, (now) => {
        const counter = throttles[kind]
        return counter.take(guestId, now)
          ? Option.none()
          : Option.some(Math.max(1, Math.ceil(counter.retryAfterMs(guestId, now) / 1000)))
      }),
    limitWaiting: (waiting, enqueue) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const who = yield* access(request)
        if (who._tag !== "Guest") return yield* enqueue
        const guestId = who.guestId
        // One at a time, so two quick taps can't both slip under the limit.
        return yield* enqueueing.withPermits(1)(
          Effect.gen(function* () {
            const queued = new Set((yield* waiting).map((entry) => entry.id))
            const mine = new Set([...(songsByGuest.get(guestId) ?? [])].filter((id) => queued.has(id)))
            if (mine.size >= LIMITS.waitingSongs) return yield* new TooManySongs({ limit: LIMITS.waitingSongs })
            const entry = yield* enqueue
            songsByGuest.set(guestId, mine.add(entry.id))
            return entry
          })
        )
      })
  })
}

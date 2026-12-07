/**
 * The URL a phone opens to join, encoded in the TV's QR code.
 *
 * The TV may load the app from `localhost`, which a phone can't reach, so
 * `/tv?join=http://192.168.1.20:3000` overrides it. Otherwise it's the TV
 * page's own origin.
 */
export const joinUrl = (origin: string, join: string | undefined): string => {
  if (join !== undefined && join.trim() !== "") {
    const trimmed = join.trim()
    return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  }
  return `${origin}/`
}

/** True when the URL only works on the TV itself, so phones can't use it. */
export const isLoopback = (url: string): boolean => {
  try {
    const { hostname } = new URL(url)
    return hostname === "localhost" || hostname === "[::1]" || hostname.startsWith("127.")
  } catch {
    return false
  }
}

/**
 * The URL in the TV's QR code: with a party code (`GET /party`), the join
 * page at the phones' origin with the code filled in, so scanning lets them
 * straight in; without one, the app itself.
 */
export const partyJoinUrl = (base: string, code: string | null): string => {
  if (code === null) return base
  try {
    const url = new URL("/join", base)
    url.searchParams.set("code", code)
    return url.href
  } catch {
    return base
  }
}

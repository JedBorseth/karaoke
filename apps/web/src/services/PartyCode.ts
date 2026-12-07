import { Effect } from "effect"
import { HttpClient } from "effect/http"

/** The server's "Enter party code" page, which comes back to `path` once the code is in. */
export const codePageUrl = (path: string): string => `/join?next=${encodeURIComponent(path)}`

/**
 * Runs `goToCodePage` whenever the server answers 401: it has a party code
 * and this device's session ran out (or the server restarted, or the code
 * changed). The app's pages then ask for the code instead of showing errors.
 */
export const askForCodeOn401 =
  (goToCodePage: Effect.Effect<void>) =>
  <E, R>(client: HttpClient.HttpClient.With<E, R>): HttpClient.HttpClient.With<E, R> =>
    HttpClient.tap(client, (response) => (response.status === 401 ? goToCodePage : Effect.void))

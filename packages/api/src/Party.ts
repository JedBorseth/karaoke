import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"

/*
 * The party code: with `KARAOKE_PARTY_CODE` set, the server answers only
 * guests who entered the code (`/join`), tailnet users and the box itself.
 * Everyone else gets 401 `{ "_tag": "PartyCodeRequired" }` from the API, or
 * the "Enter party code" page. `/join` and `/health` stay open.
 */

/** What the TV puts in its QR code. */
export const Party = Schema.Struct({
  /** The code guests type, without spaces or dashes, in capitals. `null` when the server has no code. */
  code: Schema.NullOr(Schema.String),
  /**
   * The URL a phone opens to join, as this request reached the server:
   * `<origin>/join?code=<code>`, or `<origin>/` with no code.
   */
  joinUrl: Schema.String
})
export type Party = typeof Party.Type

/** A guest already has this many songs waiting. */
export class TooManySongs extends Schema.TaggedError<TooManySongs>()(
  "TooManySongs",
  { limit: Schema.Int },
  { httpApiStatus: 429 }
) {}

export class PartyApi extends HttpApiGroup.make("party")
  .add(
    HttpApiEndpoint.get("get", "/party", {
      success: Party
    })
  )
  .annotateMerge(
    OpenApi.annotations({ title: "Party", description: "The party code that the TV's QR code carries" })
  ) {}

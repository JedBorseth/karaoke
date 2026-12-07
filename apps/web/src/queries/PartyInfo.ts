import { Query } from "@effect/ui"
import { Party } from "@karaoke/api"
import { Effect, Schema } from "effect"
import { KaraokeApi } from "../services/KaraokeApi.ts"

/** The party code from `GET /party`, for the TV's QR code. It only changes when the server restarts. */
export class PartyInfo extends Query.Service<PartyInfo>()("karaoke/PartyInfo", {
  success: Party,
  error: Schema.String,
  staleTime: "1 hour"
}) {
  static readonly layer = this.toLayer(
    KaraokeApi.useSync((api) => () => api.party.pipe(Effect.mapError((error) => error.message)))
  )
}

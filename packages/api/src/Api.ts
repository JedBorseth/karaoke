// The API definition is shared by the server and any typed clients
// (e.g. a future web or mobile frontend), so keep server code out of here.

import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import { KaraokeApi, KeyChangeUnavailable } from "./Karaoke.ts"
import { LyricsApi } from "./Lyrics.ts"
import { PartyApi, TooManySongs } from "./Party.ts"
import { Enqueue, EntryOnStage, QueueEmpty, QueueEntry, QueueEntryId, QueueEntryNotFound, SetKey } from "./Queue.ts"
import { ScoresApi } from "./Scores.ts"
import { MoveEntry, NothingOnStage, NotSinging, PlayerReport, QueueState, SessionState } from "./Session.ts"
import { CatalogUnavailable, SongNotFound } from "./Song.ts"
import { SongsApi } from "./SongsApi.ts"

export { SongsApi }

export class SystemApi extends HttpApiGroup.make("system", { topLevel: true }).add(
  HttpApiEndpoint.get("health", "/health", {
    success: HttpApiSchema.NoContent
  })
) {}

export class QueueApi extends HttpApiGroup.make("queue")
  .add(
    HttpApiEndpoint.get("list", "/", {
      success: Schema.Array(QueueEntry)
    }),
    // Server-sent events: the whole queue and session once on connect, then
    // again after every change. Clients replace their copy with each event.
    HttpApiEndpoint.get("events", "/events", {
      success: HttpApiSchema.StreamSse({ data: QueueState, keepAlive: "20 seconds" })
    }),
    HttpApiEndpoint.post("enqueue", "/", {
      payload: Enqueue,
      success: QueueEntry,
      // TooManySongs: a party guest (see Party.ts) already has songs waiting.
      error: [SongNotFound, CatalogUnavailable, KeyChangeUnavailable, TooManySongs]
    }),
    HttpApiEndpoint.post("next", "/next", {
      success: QueueEntry,
      error: QueueEmpty
    }),
    HttpApiEndpoint.delete("remove", "/:id", {
      params: { id: QueueEntryId },
      success: HttpApiSchema.NoContent,
      error: QueueEntryNotFound
    }),
    // Reorder: `before` (or the end, when null) must be another queued entry.
    HttpApiEndpoint.post("move", "/:id/move", {
      params: { id: QueueEntryId },
      payload: MoveEntry,
      success: HttpApiSchema.NoContent,
      error: QueueEntryNotFound
    }),
    // Sing a queued song in another key. Its backing track is moved there
    // before its turn (prep status `ChangingKey`); not while it is on stage.
    HttpApiEndpoint.put("setKey", "/:id/key", {
      params: { id: QueueEntryId },
      payload: SetKey,
      success: QueueEntry,
      error: [QueueEntryNotFound, EntryOnStage, KeyChangeUnavailable]
    })
  )
  .prefix("/queue")
  .annotateMerge(OpenApi.annotations({ title: "Queue", description: "Singer queue for the current session" })) {}

// Host controls answer with the session after the change, and the TV reports
// what it plays. Each change also goes out on `GET /queue/events`.
export class SessionApi extends HttpApiGroup.make("session")
  .add(
    HttpApiEndpoint.get("get", "/", {
      success: SessionState
    }),
    HttpApiEndpoint.post("pause", "/pause", {
      success: SessionState,
      error: NotSinging
    }),
    HttpApiEndpoint.post("resume", "/resume", {
      success: SessionState,
      error: NotSinging
    }),
    // End the current singer's turn now and count in the next one.
    HttpApiEndpoint.post("skip", "/skip", {
      success: SessionState,
      error: NothingOnStage
    }),
    // Count the current singer in again from the top of their song.
    HttpApiEndpoint.post("restart", "/restart", {
      success: SessionState,
      error: NothingOnStage
    }),
    // From the TV. A report about another song or an earlier take is ignored.
    HttpApiEndpoint.post("report", "/player", {
      payload: PlayerReport,
      success: SessionState
    })
  )
  .prefix("/session")
  .annotateMerge(
    OpenApi.annotations({ title: "Session", description: "Who's on stage, the TV's playback and host controls" })
  ) {}

export class Api extends HttpApi.make("karaoke-api")
  .add(SystemApi)
  .add(SongsApi)
  .add(QueueApi)
  .add(SessionApi)
  .add(LyricsApi)
  .add(KaraokeApi)
  .add(ScoresApi)
  .add(PartyApi)
  .annotateMerge(OpenApi.annotations({ title: "Karaoke API" })) {}

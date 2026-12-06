# karaoke

Karaoke app. Backend is an [Effect](https://effect.website) v4 `HttpApi` running on Node.

## Getting started

Requires Node 24+ (runs TypeScript directly) and pnpm.

```sh
pnpm install
pnpm dev          # http://localhost:3000 (PORT env var to override)
pnpm typecheck
```

- API docs (Scalar): http://localhost:3000/docs
- OpenAPI spec: http://localhost:3000/openapi.json

## Layout

```
src/
  domain/   Schemas + tagged errors (Song, QueueEntry, ...)
  api/      HttpApi definition — shared with clients, no server code
  server/   Services (Songs, Queue) and HTTP handlers
  main.ts   Node entrypoint
```

## Endpoints

| Method | Path            | Description                      |
| ------ | --------------- | -------------------------------- |
| GET    | `/health`       | Health check                     |
| GET    | `/songs`        | List songs (`?search=`)          |
| GET    | `/songs/:id`    | Get a song                       |
| POST   | `/songs`        | Add a song                       |
| GET    | `/queue`        | Current singer queue             |
| POST   | `/queue`        | Queue a singer + song            |
| POST   | `/queue/next`   | Pop the next singer              |
| DELETE | `/queue/:id`    | Remove a queue entry             |

Storage is in-memory for now (seeded with a few songs). The `Songs` / `Queue`
services are the seam for swapping in a real database.

# karaoke

Karaoke app. Backend is an [Effect](https://effect.website) v4 `HttpApi` running on Node.

## Getting started

Requires Node 24+ (runs TypeScript directly) and pnpm.

```sh
pnpm install
pnpm dev          # http://localhost:3000 (PORT env var to override)
pnpm check        # typecheck + Biome lint/format + Vitest
pnpm lint:fix     # apply formatting and safe lint fixes
```

- API docs (Scalar): http://localhost:3000/docs
- OpenAPI spec: http://localhost:3000/openapi.json

## Layout

pnpm workspace:

```
packages/api/   @karaoke/api: the HttpApi contract, schemas and errors,
                shared by the server and every client
apps/server/    @karaoke/server: Effect services (Songs, Queue), HTTP handlers,
                Node entrypoint (src/main.ts) and HttpApi tests (test/)
```

## Endpoints

| Method | Path          | Description             |
| ------ | ------------- | ----------------------- |
| GET    | `/health`     | Health check            |
| GET    | `/songs`      | List songs (`?search=`) |
| GET    | `/songs/:id`  | Get a song              |
| POST   | `/songs`      | Add a song              |
| GET    | `/queue`      | Current singer queue    |
| POST   | `/queue`      | Queue a singer + song   |
| POST   | `/queue/next` | Pop the next singer     |
| DELETE | `/queue/:id`  | Remove a queue entry    |

Storage is in-memory for now (seeded with a few songs). The `Songs` / `Queue`
services are the seam for swapping in a real database.

## Contributing

`main` is protected: every change goes through a pull request, and the
`CI passed` check must succeed before it merges. No review is required, so turn
on auto-merge and it lands by itself once CI is green:

```sh
git switch -c my-change
# ...commit...
git push -u origin HEAD
gh pr create --fill
gh pr merge --auto --squash
```

CI (`.github/workflows/ci.yml`) runs Biome, `tsc`, Vitest, and a smoke test
that boots the real server (`.github/scripts/smoke.sh`). Its final `CI passed`
job is the only check the ruleset requires, so jobs can be added or renamed
without touching repo settings.

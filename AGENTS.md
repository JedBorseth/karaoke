# Agent instructions

## Claim the work first

Other agents and people work on this repository at the same time. Before you change files, run the [claim-issue](.agents/skills/claim-issue/SKILL.md) skill: check which GitHub issues are `in-progress` and `ready`, stop if your task overlaps someone else's, and claim (or file) a short issue for your task. Do this without being asked. Skip it only for read-only work.

## Land every change

When a task changes files in this repository, finish it with the [ship-pr](.agents/skills/ship-pr/SKILL.md) skill: open a pull request, wait for every CI check to pass, fix any failures, and squash-merge it into `main`. Do this without being asked. Skip it only for read-only work, or when the user says not to push, not to merge, draft only, or local only.

## Project conventions

- Backend is an [Effect](https://effect.website) v4 `HttpApi`. Effect v4's APIs differ from v3 and from most examples online: before using an unfamiliar API, read the examples bundled in `node_modules/effect/ai-docs/src/` (HTTP servers: `51_http-server/`, testing: `09_testing/`).
- pnpm workspace: `packages/api` (`@karaoke/api`) is the API contract (HttpApi definition, schemas, errors) shared by the server and every client. Keep server-only and browser-only code out of it. `apps/server` is the Effect server. `apps/web` is the Effect UI web app (phone remote at `/`, TV view at `/tv`).
- Effect UI (`@effect/ui`) is an experimental preview installed from `pkg.pr.new` snapshots pinned to one commit; its APIs differ from React and change between snapshots. Before writing web code, read the version-matched docs in `apps/web/node_modules/@effect/ui/AGENTS.md` and `apps/web/node_modules/@effect/ui/ai-docs/`. When bumping, change every `@effect/ui*` URL to the same commit.
- Web components get headless tests next to them (`*.test.ts`, Story/HtmlScene/HtmlPlay, no browser needed).
- Domain errors are `Schema.TaggedError`s with an `httpApiStatus`; add them to the endpoint's `error` in `packages/api/src/Api.ts`.
- Every endpoint gets a test in `apps/server/test/` using `HttpApiTest` (see `apps/server/test/api.test.ts`).
- Before pushing, run `pnpm check` (typecheck, Biome lint/format, tests). `pnpm lint:fix` applies formatting.

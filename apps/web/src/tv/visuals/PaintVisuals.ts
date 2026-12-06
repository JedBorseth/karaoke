import { Component, Mount } from "@effect/ui"
import { Effect, Schema, Stream } from "effect"
import { loadCoverPixels } from "./coverPixels.ts"
import { mountVisuals } from "./engine.ts"
import { type CoverPalette, coverPalette, DEFAULT_PALETTE } from "./palette.ts"

/** How long a cover may take to load before the song gets the stage's own colors. */
const COVER_TIMEOUT = "6 seconds"

/**
 * Draws the visuals into the element: the song's cover colors and a scene
 * picked by `seed` (one per song). A new `cover` or `seed` eases into the
 * next song without restarting. `cover` is the song's artwork URL, or null
 * for the stage's own colors. The WebGL work lives in `engine.ts`; this only
 * connects it to the element's lifetime and its args.
 */
export const PaintVisuals = Mount.make(
  "PaintVisuals",
  { args: { cover: Schema.NullOr(Schema.String), seed: Schema.String } },
  (node: HTMLElement, _args, changes) =>
    Effect.gen(function* () {
      const visuals = yield* Effect.acquireRelease(
        Effect.sync(() => mountVisuals(node)),
        (visuals) => Effect.sync(visuals.dispose)
      )
      // Each cover is read once, however often its song comes round.
      const palettes = new Map<string, CoverPalette>()
      const paletteFor = (cover: string | null): Effect.Effect<CoverPalette> => {
        if (cover === null) return Effect.succeed(DEFAULT_PALETTE)
        const known = palettes.get(cover)
        if (known !== undefined) return Effect.succeed(known)
        return Effect.tryPromise((signal) => loadCoverPixels(cover, signal)).pipe(
          Effect.map(coverPalette),
          Effect.tap((palette) => Effect.sync(() => palettes.set(cover, palette))),
          Effect.timeout(COVER_TIMEOUT),
          Effect.tapError((error) => Effect.logWarning("Visuals: using the stage's colors", error)),
          Effect.orElseSucceed(() => DEFAULT_PALETTE)
        )
      }
      // `changes` starts with the current args; a newer song cancels a cover still loading.
      yield* changes.pipe(
        Stream.changesWith((a, b) => a.cover === b.cover && a.seed === b.seed),
        Stream.switchMap(({ cover, seed }) =>
          Stream.fromEffect(paletteFor(cover).pipe(Effect.map((palette) => ({ palette, seed }))))
        ),
        Stream.runForEach((look) => Effect.sync(() => visuals.show(look)))
      )
    }).pipe(Effect.andThen(Effect.never), Effect.as(Component.noop))
)

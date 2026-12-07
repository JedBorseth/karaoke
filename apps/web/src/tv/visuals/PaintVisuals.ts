import { Component, Mount } from "@effect/ui"
import { SongId } from "@karaoke/api"
import { Effect, Option, Schedule, Schema, Stream } from "effect"
import { AudioEngine } from "../audio/AudioEngine.ts"
import { type Choreography, choreographyOf, type Frame, frameAt } from "../show/choreography.ts"
import { cuesOf } from "../show/cues.ts"
import { makeLiveCues } from "../show/live.ts"
import { pictureAt } from "../show/picture.ts"
import { ShowPulse } from "../show/ShowPulse.ts"
import { SongShows } from "../show/SongShows.ts"
import { loadCoverPixels } from "./coverPixels.ts"
import { mountVisuals } from "./engine.ts"
import { makeMusicVideoPlayer, musicVideoUrl } from "./musicVideo.ts"
import { type CoverPalette, coverPalette, DEFAULT_PALETTE, fromHsv, type Rgb } from "./palette.ts"
import { sceneFor, seedValue } from "./scenes.ts"

/** How long a cover may take to load before the song gets the stage's own colors. */
const COVER_TIMEOUT = "6 seconds"
/** How often to ask again for a show the server is still working out, and for how long. */
const SHOW_RETRY = Schedule.spaced("15 seconds")
const SHOW_TRIES = 40
/** How often to look where the lyrics panel is. */
const PROTECT_EVERY_MS = 500

/**
 * Marks the element the visuals keep dark and flash-free behind (the
 * lyrics panel). The visuals also set `--show-vocal` (0 to 1, the singer's
 * level), `--show-kick` (0 to 1, the kick) and `--show-glow` (a color, the
 * song's) on it each frame, for it to glow with.
 */
export const PROTECT_ATTRIBUTE = "data-visuals-protect"

const cssColor = ([red, green, blue]: Rgb) =>
  `rgb(${Math.round(red * 255)} ${Math.round(green * 255)} ${Math.round(blue * 255)})`

/**
 * Draws the visuals into the element: the song's cover colors, and its
 * show (`show/`) cued from the TV's audio clock once the server has worked
 * it out; till then the backing track's live spectrum drives a scene. A
 * new song eases in without restarting. Under the show's light, the
 * song's picture (`show/picture.ts`): its cover, or, with `musicVideo`,
 * its music video kept in step with the song (`musicVideo.ts`) wherever
 * the server lined one up. `cover` is the song's artwork URL, or null for
 * the stage's own colors; `seed` names the performance, so each gets its
 * own scenes; `videoId` is the song, null for none. The WebGL work lives
 * in `engine.ts`; this connects it to the element's lifetime, its args,
 * the song's clock, its show and its video. Each frame of the show goes
 * to `ShowPulse` too, when the TV has one, for the singing track to pulse
 * with.
 */
export const PaintVisuals = Mount.make(
  "PaintVisuals",
  {
    args: {
      cover: Schema.NullOr(Schema.String),
      seed: Schema.String,
      videoId: Schema.NullOr(SongId),
      musicVideo: Schema.Boolean
    }
  },
  (node: HTMLElement, _args, changes) =>
    Effect.gen(function* () {
      const engine = yield* AudioEngine
      const shows = yield* SongShows
      const pulse = yield* Effect.serviceOption(ShowPulse)
      const visuals = yield* Effect.acquireRelease(
        Effect.sync(() => mountVisuals(node)),
        (visuals) => Effect.sync(visuals.dispose)
      )
      const player = yield* Effect.acquireRelease(
        Effect.sync(() => makeMusicVideoPlayer(node)),
        (player) =>
          Effect.sync(() => {
            visuals.video(null)
            player.dispose()
          })
      )
      visuals.video(player.element)

      // The song now, and its show once it comes.
      let videoId: SongId | null = null
      let seed = "stage"
      let seedNumber = seedValue(seed)
      let hasCover = false
      let choreography: Choreography | null = null
      let live: ReturnType<typeof makeLiveCues> | null = null
      let analyser: AnalyserNode | null = null
      let bins = new Uint8Array(0)
      let panel: HTMLElement | null = null

      const listen = (): AnalyserNode | null => {
        if (analyser !== null) return analyser
        const graph = engine.graph
        if (Option.isNone(graph)) return null
        analyser = graph.value.context.createAnalyser()
        analyser.fftSize = 2048
        analyser.smoothingTimeConstant = 0.5
        graph.value.music.connect(analyser)
        bins = new Uint8Array(analyser.frequencyBinCount)
        return analyser
      }
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          const graph = engine.graph
          if (analyser === null || Option.isNone(graph)) return
          try {
            graph.value.music.disconnect(analyser)
          } catch {
            // The engine's graph went with its context.
          }
        })
      )

      const glow = (frame: Frame) => {
        if (panel === null || !panel.isConnected) return
        panel.style.setProperty("--show-vocal", frame.vocals.toFixed(3))
        panel.style.setProperty("--show-kick", (frame.kick * frame.intensity).toFixed(3))
        panel.style.setProperty("--show-glow", cssColor(fromHsv(frame.keyHue, 0.6, 1)))
      }

      visuals.direct((now) => {
        const position = engine.positionAt(now)
        if (videoId === null || position === undefined || position.videoId !== videoId) {
          player.rest()
          return null
        }
        let frame: Frame | null = null
        if (choreography !== null) {
          frame = frameAt(choreography, position.seconds)
        } else {
          const ear = listen()
          if (ear !== null && position.playing) {
            live ??= makeLiveCues(sceneFor(seed))
            ear.getByteFrequencyData(bins)
            frame = live.next(bins, ear.context.sampleRate, now / 1000)
          }
        }
        if (Option.isSome(pulse)) pulse.value.publish(frame, now)
        if (frame === null) {
          player.rest()
          return null
        }
        glow(frame)
        const video = player.follow(position.seconds, position.playing, now)
        const picture = pictureAt(frame, {
          t: position.seconds,
          seed: seedNumber,
          plan: choreography?.plan ?? null,
          duration: position.durationSeconds,
          hasCover,
          video
        })
        return { frame, picture }
      })

      // Where the lyrics panel is, kept dark behind.
      const measure = () => {
        panel = document.querySelector<HTMLElement>(`[${PROTECT_ATTRIBUTE}]`)
        if (panel === null) return visuals.protect(null)
        const box = panel.getBoundingClientRect()
        const host = node.getBoundingClientRect()
        visuals.protect({
          left: box.left - host.left,
          top: box.top - host.top,
          right: box.right - host.left,
          bottom: box.bottom - host.top
        })
      }
      measure()
      const measuring = setInterval(measure, PROTECT_EVERY_MS)
      yield* Effect.addFinalizer(() => Effect.sync(() => clearInterval(measuring)))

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
      // The show, asked for again while the server is still working it out.
      const showFor = (song: SongId, songSeed: string) =>
        shows.show(song).pipe(
          Effect.retry({ schedule: SHOW_RETRY, times: SHOW_TRIES }),
          Effect.map((show) => choreographyOf(cuesOf(show), songSeed)),
          Effect.tap((made) =>
            Effect.sync(() => {
              if (videoId === song) choreography = made
            })
          ),
          Effect.tapError((error) => Effect.logInfo("Visuals: no show for this song, following the music", error)),
          Effect.ignore
        )

      // The song's music video, asked for again while the server is still finding it.
      const videoFor = (song: SongId) =>
        shows.musicVideo(song).pipe(
          Effect.retry({ schedule: SHOW_RETRY, times: SHOW_TRIES, while: (error) => error !== "None" }),
          Effect.tap((found) =>
            Effect.sync(() => {
              if (videoId === song) player.load({ url: musicVideoUrl(found.musicVideoId), segments: found.segments })
            })
          ),
          Effect.tapError((error) => Effect.logInfo("Visuals: no music video for this song, showing its cover", error)),
          Effect.ignore
        )

      // `changes` starts with the current args; a newer song cancels the last one's loading.
      yield* changes.pipe(
        Stream.changesWith(
          (a, b) => a.cover === b.cover && a.seed === b.seed && a.videoId === b.videoId && a.musicVideo === b.musicVideo
        ),
        Stream.switchMap((args) =>
          Stream.fromEffect(
            Effect.gen(function* () {
              const newSong = args.videoId !== videoId || args.seed !== seed
              if (newSong) {
                videoId = args.videoId
                seed = args.seed
                seedNumber = seedValue(seed)
                choreography = null
                live = null
              }
              hasCover = args.cover !== null
              // Another song, or the music video turned off: none till the next one is found.
              if (newSong || !args.musicVideo) player.load(null)
              const look = paletteFor(args.cover).pipe(
                Effect.tap((palette) =>
                  Effect.sync(() => visuals.show({ palette, cover: args.cover, seed: args.seed }))
                )
              )
              const song = args.videoId
              yield* Effect.all(
                [
                  look,
                  song === null || choreography !== null ? Effect.void : showFor(song, args.seed),
                  song === null || !args.musicVideo ? Effect.void : videoFor(song)
                ],
                { concurrency: 3, discard: true }
              )
            })
          )
        ),
        Stream.runDrain
      )
    }).pipe(Effect.andThen(Effect.never), Effect.as(Component.noop))
)

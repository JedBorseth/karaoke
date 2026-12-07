// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { BURST_SECONDS, type Frame, MAX_BURSTS, quietFrame } from "../show/choreography.ts"
import { type Picture, pictureAt } from "../show/picture.ts"
import { LETTERBOXED_HOST } from "./coverPixels.ts"
import { calmMusic, FBM_SIDE, fbmPixels, SPECTRUM_BANDS } from "./noise.ts"
import { type CoverColors, type CoverPalette, DEFAULT_PALETTE, fromHsv, type Rgb, toHex } from "./palette.ts"
import { easeColor, medianOf, nextScale, renderSize, type SceneName, sceneFor, seedValue } from "./scenes.ts"
import aurora from "./shaders/aurora.glsl?raw"
import common from "./shaders/common.glsl?raw"
import fragment from "./shaders/fragment.glsl?raw"
import fullscreen from "./shaders/fullscreen.vert?raw"
import grid from "./shaders/grid.glsl?raw"
import helpers from "./shaders/helpers.glsl?raw"
import kaleido from "./shaders/kaleido.glsl?raw"
import lasers from "./shaders/lasers.glsl?raw"
import liquid from "./shaders/liquid.glsl?raw"
import composite from "./shaders/post/composite.frag?raw"
import down from "./shaders/post/down.frag?raw"
import feedback from "./shaders/post/feedback.frag?raw"
import particlesFragment from "./shaders/post/particles.frag?raw"
import particlesVertex from "./shaders/post/particles.vert?raw"
import up from "./shaders/post/up.frag?raw"
import silk from "./shaders/silk.glsl?raw"
import tunnel from "./shaders/tunnel.glsl?raw"
import warp from "./shaders/warp.glsl?raw"

/*
 * The TV's visuals: WebGL 2 scenes lit in the cover's colors and cued by
 * the song (`show/choreography.ts`), drawn into a canvas that fills
 * `host`. Browser-only, and the only module that touches WebGL. Made for a
 * real GPU, and drawn smaller when the GPU can't keep up. Each frame:
 *
 * 1. the scene (and, while one fades in, the one before it) into a
 *    floating-point picture, which may run brighter than white;
 * 2. a drop's sparks, added on top;
 * 3. trails: the last finished picture, zoomed, turned and dimmed, under
 *    the new one;
 * 4. bloom: the brightest parts blurred wide, five sizes down and back up;
 * 5. the screen: shockwave, color fringes, flash and tone mapping, all
 *    laid as light over the picture under it (the cover or the music
 *    video, `show/picture.ts`), then vignette, grain, and a darker,
 *    flash-free patch behind the lyrics.
 *
 * Up to 60 frames a second (a GTX 1060 keeps 60 at 1920 × 1080 in every
 * scene), nothing while the page is hidden. With `prefers-reduced-motion`
 * there are no flashes, shockwaves or sparks. Without
 * WebGL 2 (or when its context is lost) the host shows a plain gradient
 * in the cover's colors instead.
 */

/** How long the picture fades out and in when another song comes on. */
const FADE_MS = 700
const PARTICLES_PER_BURST = 700
const BLOOM_LEVELS = 5

const SCENE_SOURCES: Readonly<Record<SceneName, string>> = {
  silk,
  aurora,
  liquid,
  tunnel,
  lasers,
  grid,
  warp,
  kaleido
}

/** What to show: a cover's palette, its artwork, and a seed (the song) for the scene and its variation. */
export interface Look {
  readonly palette: CoverPalette
  readonly cover: string | null
  readonly seed: string
}

/** Where on the host the lyrics are, in CSS pixels from its top left. */
export interface Protect {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}

/** What to draw at one moment: the show's frame, and the picture under it. */
export interface Shot {
  readonly frame: Frame
  readonly picture: Picture
}

/** Says what to draw at a `performance.now()`; null for the quiet idle picture. */
export type Director = (now: number) => Shot | null

export interface Visuals {
  /** `webgl` while the scenes draw; `gradient` without WebGL 2. */
  readonly kind: () => "webgl" | "gradient"
  /** Shows a song: the colors ease in, and the picture fades through dark to the next song's. */
  readonly show: (look: Look) => void
  /** Who says what each frame shows. */
  readonly direct: (director: Director) => void
  /** Keeps a patch dark and flash-free (the lyrics panel); null for none. */
  readonly protect: (area: Protect | null) => void
  /** The music video to draw when a shot asks for it; null for none. */
  readonly video: (element: HTMLVideoElement | null) => void
  /** Stops drawing and removes everything it added to the host. */
  readonly dispose: () => void
}

const css = ([red, green, blue]: Rgb, scale = 1): string =>
  `rgb(${[red, green, blue].map((channel) => Math.round(Math.min(1, Math.max(0, channel * scale)) * 255)).join(" ")})`

/** The plain gradient: the cover's color rising from the bottom into its dark backdrop. */
export const gradientFor = ({ colors, backdrop }: CoverPalette): string =>
  `radial-gradient(120% 80% at 50% 110%, ${css(colors[2], 0.7)} 0%, ${toHex(backdrop)} 55%, #0b0b12 100%)`

const showGradient = (host: HTMLElement, palette: CoverPalette): void => {
  host.style.background = gradientFor(palette)
}

/**
 * A frame's 32 spectrum bands (low to high) from its stems: the bass and
 * kick at the bottom, the band and the voice in the middle, the hats at
 * the top, each band rippling a little on its own.
 */
export const writeFrameSpectrum = (bands: Uint8Array, frame: Frame, seconds: number): void => {
  for (let i = 0; i < bands.length; i++) {
    const x = i / (bands.length - 1)
    const low = Math.max(frame.bass, frame.kick) * Math.exp(-x * 6)
    const middle = (0.6 * frame.other + 0.5 * frame.vocals) * Math.exp(-(((x - 0.45) / 0.25) ** 2))
    const high = (0.4 * frame.brightness + 0.8 * frame.hat) * Math.exp(-(((x - 0.9) / 0.2) ** 2))
    const ripple = 0.85 + 0.15 * Math.sin(seconds * (2 + i * 0.7) + i * 1.9)
    bands[i] = Math.round(Math.min(1, (low + middle + high) * ripple) * 255)
  }
}

interface Program {
  readonly program: WebGLProgram
  readonly uniforms: ReadonlyMap<string, WebGLUniformLocation>
}

const compileProgram = (
  gl: WebGL2RenderingContext,
  name: string,
  vertexSource: string,
  fragmentSource: string
): Program | null => {
  const shader = (type: number, source: string): WebGLShader | null => {
    const s = gl.createShader(type)
    if (s === null) return null
    gl.shaderSource(s, source)
    gl.compileShader(s)
    if (gl.getShaderParameter(s, gl.COMPILE_STATUS) !== true) {
      console.error(`Visuals: ${name} didn't compile`, gl.getShaderInfoLog(s))
      gl.deleteShader(s)
      return null
    }
    return s
  }
  const version = "#version 300 es\n"
  const vertex = shader(gl.VERTEX_SHADER, version + vertexSource)
  const frag = shader(gl.FRAGMENT_SHADER, version + fragmentSource)
  if (vertex === null || frag === null) return null
  const program = gl.createProgram()
  gl.attachShader(program, vertex)
  gl.attachShader(program, frag)
  gl.linkProgram(program)
  gl.deleteShader(vertex)
  gl.deleteShader(frag)
  if (gl.getProgramParameter(program, gl.LINK_STATUS) !== true) {
    console.error(`Visuals: ${name} didn't link`, gl.getProgramInfoLog(program))
    gl.deleteProgram(program)
    return null
  }
  const uniforms = new Map<string, WebGLUniformLocation>()
  const count = Number(gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS))
  for (let i = 0; i < count; i++) {
    const info = gl.getActiveUniform(program, i)
    if (info === null) continue
    const location = gl.getUniformLocation(program, info.name)
    if (location !== null) uniforms.set(info.name.replace(/\[0\]$/u, ""), location)
  }
  return { program, uniforms }
}

const dataTexture = (
  gl: WebGL2RenderingContext,
  width: number,
  height: number,
  format: "r" | "rgba",
  repeat: boolean,
  pixels: Uint8Array | null
): WebGLTexture => {
  const texture = gl.createTexture()
  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    format === "r" ? gl.R8 : gl.RGBA8,
    width,
    height,
    0,
    format === "r" ? gl.RED : gl.RGBA,
    gl.UNSIGNED_BYTE,
    pixels
  )
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  const wrap = repeat ? gl.REPEAT : gl.CLAMP_TO_EDGE
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap)
  return texture
}

/** A picture drawn into and read back: a texture and its framebuffer. */
interface Target {
  readonly texture: WebGLTexture
  readonly framebuffer: WebGLFramebuffer
  readonly width: number
  readonly height: number
}

/**
 * Starts the visuals in `host` (which should fill the area to draw, and be
 * positioned). Call `show` with each song, `direct` with what drives the
 * picture, and `dispose` when done.
 */
export const mountVisuals = (host: HTMLElement): Visuals => {
  let target: Look = { palette: DEFAULT_PALETTE, cover: null, seed: "" }
  const canvas = document.createElement("canvas")
  const gl = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: false,
    preserveDrawingBuffer: false,
    powerPreference: "high-performance"
  })

  let kind: "webgl" | "gradient" = "gradient"
  let disposed = false
  const cleanups: Array<() => void> = []
  const fallBack = () => {
    kind = "gradient"
    for (const cleanup of cleanups.splice(0)) cleanup()
    canvas.remove()
    showGradient(host, target.palette)
  }

  if (gl === null) {
    fallBack()
    return {
      kind: () => kind,
      show: (look) => {
        target = look
        showGradient(host, look.palette)
      },
      direct: () => {},
      protect: () => {},
      video: () => {},
      dispose: () => {
        host.style.background = ""
      }
    }
  }

  kind = "webgl"
  canvas.setAttribute("aria-hidden", "true")
  Object.assign(canvas.style, {
    position: "absolute",
    inset: "0",
    width: "100%",
    height: "100%",
    display: "block",
    transition: `opacity ${FADE_MS}ms ease`
  })
  host.append(canvas)

  // Floating-point pictures where the GPU can draw into them, so scenes can
  // run past white for the bloom; else plain bytes.
  const floats = gl.getExtension("EXT_color_buffer_float") !== null
  const makeTarget = (width: number, height: number): Target => {
    const texture = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      floats ? gl.RGBA16F : gl.RGBA8,
      width,
      height,
      0,
      gl.RGBA,
      floats ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE,
      null
    )
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    const framebuffer = gl.createFramebuffer()
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0)
    gl.clearColor(0, 0, 0, 1)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    return { texture, framebuffer, width, height }
  }
  const dropTarget = (t: Target) => {
    gl.deleteTexture(t.texture)
    gl.deleteFramebuffer(t.framebuffer)
  }

  // Unit 0: the fractal noise; unit 1: the spectrum; unit 2: the cover
  // (or the video, when the scene folds it); for the screen, unit 5 the
  // cover and unit 6 the video.
  const fbm = dataTexture(gl, FBM_SIDE, FBM_SIDE, "rgba", true, fbmPixels())
  const spectrumBands = new Uint8Array(SPECTRUM_BANDS)
  const spectrum = dataTexture(gl, SPECTRUM_BANDS, 1, "r", false, spectrumBands)
  const coverTexture = dataTexture(gl, 1, 1, "rgba", false, new Uint8Array([0, 0, 0, 255]))
  let hasCover = false
  let coverUrl: string | null = null
  let coverAspect = 1
  const videoTexture = dataTexture(gl, 1, 1, "rgba", false, new Uint8Array([0, 0, 0, 255]))
  let videoElement: HTMLVideoElement | null = null
  let videoAspect = 16 / 9
  // The video's time when its texture was last filled, so a frame is uploaded once.
  let videoUploadedAt = -1
  let hasVideoFrame = false
  // An empty vertex array: full-screen triangles and sparks come from gl_VertexID.
  const vertexArray = gl.createVertexArray()
  gl.bindVertexArray(vertexArray)

  const sceneSource = (scene: SceneName) => common + fragment + helpers + SCENE_SOURCES[scene]
  const programs = new Map<string, Program | null>()
  const programFor = (name: string, vertexSource: string, fragmentSource: () => string): Program | null => {
    if (!programs.has(name)) programs.set(name, compileProgram(gl, name, vertexSource, fragmentSource()))
    return programs.get(name) ?? null
  }
  const sceneProgram = (scene: SceneName) => programFor(scene, fullscreen, () => sceneSource(scene))
  const postProgram = (name: string, source: string) => programFor(name, fullscreen, () => source)

  // The pictures, made to the drawing size (`resize`).
  let sceneTarget: Target | null = null
  let trails: [Target, Target] | null = null
  let bloom: Array<Target> = []
  let scale = 1

  let director: Director = () => null
  const calmer = window.matchMedia("(prefers-reduced-motion: reduce)")
  let protectArea: Protect | null = null
  let seed = 0
  let shown = false
  let shownSeed = ""
  let idleScene: SceneName = "silk"
  let colors: CoverColors = target.palette.colors
  let keyColor: Rgb = [0, 0, 0]
  let drive = 0
  const started = performance.now()
  let lastDraw = started
  let frame = 0
  let fadeTimer: ReturnType<typeof setTimeout> | undefined
  // The last second's frame times, for the drawing size.
  const gaps: Array<number> = []

  const resize = () => {
    const ratio = window.devicePixelRatio || 1
    const full = renderSize(host.clientWidth * ratio, host.clientHeight * ratio)
    const width = Math.max(1, Math.round(full.width * scale))
    const height = Math.max(1, Math.round(full.height * scale))
    if (sceneTarget !== null && sceneTarget.width === width && sceneTarget.height === height) return
    canvas.width = width
    canvas.height = height
    if (sceneTarget !== null) dropTarget(sceneTarget)
    for (const t of trails ?? []) dropTarget(t)
    for (const t of bloom) dropTarget(t)
    sceneTarget = makeTarget(width, height)
    trails = [makeTarget(width, height), makeTarget(width, height)]
    bloom = []
    let w = width
    let h = height
    for (let i = 0; i < BLOOM_LEVELS; i++) {
      w = Math.max(1, Math.floor(w / 2))
      h = Math.max(1, Math.floor(h / 2))
      bloom.push(makeTarget(w, h))
    }
  }

  const loadCover = (url: string | null) => {
    if (url === coverUrl) return
    coverUrl = url
    hasCover = false
    if (url === null) return
    const image = new Image()
    image.crossOrigin = "anonymous"
    image.decoding = "async"
    image.onload = () => {
      if (disposed || coverUrl !== url) return
      // A letterboxed video thumbnail loses its black bars (coverPixels.ts).
      const { naturalWidth: width, naturalHeight: height } = image
      const bars = LETTERBOXED_HOST.test(new URL(url, document.baseURI).hostname) ? Math.round(height / 8) : 0
      const cropped = document.createElement("canvas")
      cropped.width = width
      cropped.height = Math.max(1, height - 2 * bars)
      cropped.getContext("2d")?.drawImage(image, 0, bars, width, cropped.height, 0, 0, width, cropped.height)
      gl.bindTexture(gl.TEXTURE_2D, coverTexture)
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, cropped)
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
      // Its smaller sizes are the backdrop's blur.
      gl.generateMipmap(gl.TEXTURE_2D)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
      coverAspect = width / cropped.height
      hasCover = true
    }
    image.src = url
  }

  const set = (program: Program) => {
    const u = program.uniforms
    return {
      f: (name: string, value: number) => {
        const at = u.get(name)
        if (at !== undefined) gl.uniform1f(at, value)
      },
      v2: (name: string, x: number, y: number) => {
        const at = u.get(name)
        if (at !== undefined) gl.uniform2f(at, x, y)
      },
      v3: (name: string, [x, y, z]: Rgb) => {
        const at = u.get(name)
        if (at !== undefined) gl.uniform3f(at, x, y, z)
      },
      v4: (name: string, x: number, y: number, z: number, w: number) => {
        const at = u.get(name)
        if (at !== undefined) gl.uniform4f(at, x, y, z, w)
      },
      i: (name: string, value: number) => {
        const at = u.get(name)
        if (at !== undefined) gl.uniform1i(at, value)
      },
      at: (name: string) => u.get(name)
    }
  }

  const bindTexture = (unit: number, texture: WebGLTexture) => {
    gl.activeTexture(gl.TEXTURE0 + unit)
    gl.bindTexture(gl.TEXTURE_2D, texture)
  }

  const drawTo = (to: Target | null, width: number, height: number) => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, to === null ? null : to.framebuffer)
    gl.viewport(0, 0, width, height)
  }

  /** Fills the video's texture with its newest frame; whether it has one to show. */
  const uploadVideo = (): boolean => {
    const element = videoElement
    if (element === null || element.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || element.videoWidth === 0) {
      hasVideoFrame = false
      return false
    }
    if (element.currentTime !== videoUploadedAt || !hasVideoFrame) {
      gl.bindTexture(gl.TEXTURE_2D, videoTexture)
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, element)
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false)
      videoUploadedAt = element.currentTime
      videoAspect = element.videoWidth / element.videoHeight
      hasVideoFrame = true
    }
    return true
  }

  const drawScene = (scene: SceneName, f: Frame, width: number, height: number, folding: boolean): boolean => {
    const program = sceneProgram(scene)
    if (program === null) return false
    gl.useProgram(program.program)
    const u = set(program)
    u.i("uFbm", 0)
    u.i("uSpectrum", 1)
    u.i("uCover", 2)
    u.v2("uRes", width, height)
    u.v4("uBands", f.bass, f.other, Math.max(f.hat, f.brightness * 0.6), f.mix)
    u.f("uDrive", drive)
    u.f("uSeed", seed)
    u.f("uEnergy", f.intensity)
    u.f("uBass", f.bass)
    u.f("uHit", Math.min(1, Math.max(f.kick, 0.7 * f.impact)))
    u.f("uHat", f.hat)
    u.f("uLead", f.vocals)
    u.f("uMelody", f.brightness)
    u.f("uKick", f.kick)
    u.f("uSnare", f.snare)
    u.f("uTension", f.tension)
    u.f("uImpact", f.impact)
    u.f("uBeat", f.beat)
    u.f("uBar", f.bar)
    u.f("uHasCover", hasCover || folding ? 1 : 0)
    u.v3("uKeyColor", keyColor)
    u.v3("uColorA", colors[0])
    u.v3("uColorB", colors[1])
    u.v3("uColorC", colors[2])
    u.v3("uColorD", colors[3])
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    return true
  }

  const burstUniforms = new Float32Array(MAX_BURSTS * 4)
  const drawSparks = (f: Frame, width: number, height: number) => {
    if (f.bursts.length === 0) return
    const sparks = programFor("sparks", particlesVertex, () => particlesFragment)
    if (sparks === null) return
    gl.useProgram(sparks.program)
    burstUniforms.fill(0)
    f.bursts.slice(0, MAX_BURSTS).forEach((burst, i) => {
      burstUniforms.set([burst.age, burst.strength, burst.seed, burst.age < BURST_SECONDS ? 1 : 0], i * 4)
    })
    const u = set(sparks)
    const bursts = u.at("uBursts")
    if (bursts !== undefined) gl.uniform4fv(bursts, burstUniforms)
    u.v2("uRes", width, height)
    u.f("uPointScale", height / 1080)
    u.v3("uColorA", colors[0])
    u.v3("uColorD", colors[3])
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE)
    gl.drawArrays(gl.POINTS, 0, MAX_BURSTS * PARTICLES_PER_BURST)
    gl.disable(gl.BLEND)
  }

  const idleShot = (seconds: number): Shot => {
    const music = calmMusic(seconds)
    const frame: Frame = {
      ...quietFrame(idleScene),
      intensity: 0.25 + 0.35 * music.energy,
      bass: music.bass,
      mix: music.bands[3],
      other: music.bands[1],
      brightness: music.bands[2],
      speed: 0.5 + 0.7 * music.energy
    }
    // Waiting on a song: its cover, as a card.
    return { frame, picture: pictureAt(frame, { t: 0, seed, plan: null, duration: 0, hasCover, video: 0 }) }
  }

  const draw = (now: number) => {
    const seconds = (now - started) / 1000
    const dt = Math.min(0.1, (now - lastDraw) / 1000)
    lastDraw = now
    const shot = director(now) ?? idleShot(seconds)
    const directed = shot.frame
    // A room that asked for less motion gets the show without its flashes, shockwaves and sparks.
    const f = calmer.matches ? { ...directed, flash: 0, shock: 0, bursts: [], impact: directed.impact * 0.4 } : directed
    const picture = shot.picture
    const wantsVideo = picture.video > 0.001 || picture.foldVideo
    const videoReady = wantsVideo && uploadVideo()
    const folding = picture.foldVideo && videoReady
    drive += dt * f.speed

    const goal = target.palette.colors
    colors = [
      easeColor(colors[0], goal[0], dt),
      easeColor(colors[1], goal[1], dt),
      easeColor(colors[2], goal[2], dt),
      easeColor(colors[3], goal[3], dt)
    ]
    keyColor = easeColor(keyColor, fromHsv(f.keyHue, 0.75, f.keyStrength), dt)
    writeFrameSpectrum(spectrumBands, f, seconds)

    resize()
    const scene = sceneTarget
    const pair = trails
    if (scene === null || pair === null) return
    const { width, height } = scene
    bindTexture(0, fbm)
    bindTexture(1, spectrum)
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, SPECTRUM_BANDS, 1, gl.RED, gl.UNSIGNED_BYTE, spectrumBands)
    bindTexture(2, folding ? videoTexture : coverTexture)

    // 1. The scene, over the one it is fading in from.
    drawTo(scene, width, height)
    if (f.previous !== null && f.fade < 1) {
      if (!drawScene(f.previous, f, width, height, folding)) return fallBack()
      gl.enable(gl.BLEND)
      gl.blendColor(0, 0, 0, f.fade)
      gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA)
    }
    const drew = drawScene(f.scene, f, width, height, folding)
    gl.disable(gl.BLEND)
    if (!drew) return fallBack()

    // 2. Sparks.
    drawSparks(f, width, height)

    // 3. Trails: the newest picture into the other half of the pair.
    const [previous, next] = pair
    const trailsProgram = postProgram("feedback", feedback)
    if (trailsProgram === null) return fallBack()
    drawTo(next, width, height)
    gl.useProgram(trailsProgram.program)
    const t = set(trailsProgram)
    bindTexture(3, scene.texture)
    bindTexture(4, previous.texture)
    t.i("uScene", 3)
    t.i("uPrevious", 4)
    const calm = f.kind === null || f.kind === "Verse" || f.kind === "Intro" || f.kind === "Outro"
    t.f("uKeep", Math.min(0.94, (calm ? 0.5 : 0.62) + 0.28 * f.intensity + 0.1 * f.impact) * (1 - f.blackout))
    t.f("uZoom", 1.002 + 0.012 * f.intensity * f.kick + 0.02 * f.impact + 0.012 * f.tension)
    t.f("uTurn", 0.003 * Math.sin(f.bar * Math.PI * 2) * f.intensity)
    t.f("uAspect", width / height)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    trails = [next, previous]

    // 4. Bloom: down the sizes, keeping the brightest at the first; back up, adding.
    const downProgram = postProgram("down", down)
    const upProgram = postProgram("up", up)
    if (downProgram === null || upProgram === null) return fallBack()
    gl.useProgram(downProgram.program)
    const d = set(downProgram)
    d.i("uSource", 3)
    let source: Target = next
    bloom.forEach((level, i) => {
      drawTo(level, level.width, level.height)
      bindTexture(3, source.texture)
      d.v2("uTexel", 1 / source.width, 1 / source.height)
      d.f("uThreshold", i === 0 ? 0.75 : 0)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
      source = level
    })
    gl.useProgram(upProgram.program)
    const upper = set(upProgram)
    upper.i("uSource", 3)
    gl.enable(gl.BLEND)
    gl.blendFunc(gl.ONE, gl.ONE)
    for (let i = bloom.length - 1; i > 0; i--) {
      const from = bloom[i]
      const to = bloom[i - 1]
      if (from === undefined || to === undefined) continue
      drawTo(to, to.width, to.height)
      bindTexture(3, from.texture)
      upper.v2("uTexel", 1 / from.width, 1 / from.height)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
    }
    gl.disable(gl.BLEND)

    // 5. The screen.
    const screen = postProgram("composite", composite)
    const glow = bloom[0]
    if (screen === null || glow === undefined) return fallBack()
    drawTo(null, width, height)
    gl.useProgram(screen.program)
    const s = set(screen)
    bindTexture(3, next.texture)
    bindTexture(4, glow.texture)
    s.i("uImage", 3)
    s.i("uBloom", 4)
    s.f("uAspect", width / height)
    s.f("uBloomStrength", 0.45 + 0.8 * f.intensity + 0.7 * f.impact)
    s.f("uAberration", 0.0015 + 0.005 * f.kick * f.intensity + 0.009 * f.impact + 0.004 * f.tension)
    s.f("uShockRadius", f.shockAge * 0.75)
    s.f("uShock", f.shock * Math.exp(-f.shockAge * 1.5))
    s.f("uFlash", f.flash)
    s.v3("uFlashColor", [0.65 + 0.35 * colors[0][0], 0.65 + 0.35 * colors[0][1], 0.65 + 0.35 * colors[0][2]])
    s.f("uBlackout", f.blackout)
    s.f("uVignette", 0.6)
    s.f("uGrain", 0.03)
    s.f("uTime", seconds % 1000)
    bindTexture(5, coverTexture)
    bindTexture(6, videoTexture)
    s.i("uCover", 5)
    s.i("uVideo", 6)
    const coverOn = hasCover ? 1 : 0
    s.f("uCoverAspect", coverAspect)
    s.f("uBackdrop", picture.backdrop * coverOn)
    s.f("uBlur", picture.blur)
    s.f("uCard", picture.card * coverOn)
    s.f("uCardScale", 1 + 0.035 * f.kick * f.intensity + 0.02 * Math.sin(seconds * 0.7))
    s.f("uVideoAspect", videoAspect)
    s.f("uVideoLevel", videoReady ? picture.video : 0)
    s.f("uGrade", picture.grade)
    // Without the video it asked for, the scenes' light comes back in full.
    s.f("uLights", videoReady || picture.video === 0 ? picture.lights : 1)
    s.f("uZoom", picture.zoom)
    s.v2("uPan", picture.panX, picture.panY)
    s.f("uPictureGain", (0.85 + 0.25 * f.kick * f.intensity + 0.2 * f.impact) * (1 - 0.6 * f.tension * f.tension))
    s.v3("uColorA", colors[0])
    s.v3("uColorC", colors[2])
    s.v3("uColorD", colors[3])
    const box = protectArea
    const hostWidth = host.clientWidth
    const hostHeight = host.clientHeight
    if (box !== null && hostWidth > 0 && hostHeight > 0) {
      s.v4(
        "uProtect",
        box.left / hostWidth,
        1 - box.bottom / hostHeight,
        box.right / hostWidth,
        1 - box.top / hostHeight
      )
      s.f("uProtectOn", 1)
    } else {
      s.f("uProtectOn", 0)
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  const tick = (now: number) => {
    frame = 0
    if (disposed || kind !== "webgl") return
    frame = requestAnimationFrame(tick)
    const gap = now - lastDraw
    draw(now)
    // Each second, draw smaller if frames came slow, bigger once they come at
    // 60. The middle gap, so a hitch (a screenshot, a tab switch) doesn't count.
    if (gap < 250) gaps.push(gap)
    if (gaps.length >= 60) {
      scale = nextScale(scale, medianOf(gaps))
      gaps.length = 0
    }
  }
  const start = () => {
    if (frame === 0 && !document.hidden && !disposed && kind === "webgl") {
      lastDraw = performance.now()
      frame = requestAnimationFrame(tick)
    }
  }
  const stop = () => {
    if (frame !== 0) cancelAnimationFrame(frame)
    frame = 0
  }
  const onVisibility = () => (document.hidden ? stop() : start())
  document.addEventListener("visibilitychange", onVisibility)
  const onContextLost = (event: Event) => {
    event.preventDefault()
    fallBack()
  }
  canvas.addEventListener("webglcontextlost", onContextLost)
  cleanups.push(
    stop,
    () => document.removeEventListener("visibilitychange", onVisibility),
    () => canvas.removeEventListener("webglcontextlost", onContextLost),
    () => clearTimeout(fadeTimer)
  )

  const show = (look: Look) => {
    target = look
    if (kind !== "webgl") {
      showGradient(host, look.palette)
      return
    }
    if (!shown) {
      // The first song: start in its colors, nothing to ease from.
      shown = true
      idleScene = sceneFor(look.seed)
      seed = seedValue(look.seed)
      shownSeed = look.seed
      colors = look.palette.colors
      loadCover(look.cover)
      start()
      return
    }
    loadCover(look.cover)
    // The same song: its colors ease in where they are.
    if (look.seed === shownSeed) return
    // Another song: fade out, change variation while dark, fade back in.
    // The colors ease across the fade.
    shownSeed = look.seed
    canvas.style.opacity = "0"
    clearTimeout(fadeTimer)
    fadeTimer = setTimeout(() => {
      idleScene = sceneFor(look.seed)
      seed = seedValue(look.seed)
      canvas.style.opacity = "1"
    }, FADE_MS)
  }

  return {
    kind: () => kind,
    show,
    direct: (next) => {
      director = next
    },
    protect: (area) => {
      protectArea = area
    },
    video: (element) => {
      videoElement = element
      videoUploadedAt = -1
      hasVideoFrame = false
    },
    dispose: () => {
      disposed = true
      for (const cleanup of cleanups.splice(0)) cleanup()
      for (const program of programs.values()) if (program !== null) gl.deleteProgram(program.program)
      if (sceneTarget !== null) dropTarget(sceneTarget)
      for (const t of trails ?? []) dropTarget(t)
      for (const t of bloom) dropTarget(t)
      gl.deleteTexture(fbm)
      gl.deleteTexture(spectrum)
      gl.deleteTexture(coverTexture)
      gl.deleteTexture(videoTexture)
      gl.deleteVertexArray(vertexArray)
      canvas.remove()
      host.style.background = ""
    }
  }
}

// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { calmMusic, FBM_SIDE, fbmPixels, SPECTRUM_BANDS, writeCalmSpectrum } from "./noise.ts"
import { type CoverColors, type CoverPalette, DEFAULT_PALETTE, type Rgb, toHex } from "./palette.ts"
import { easeColor, renderSize, type SceneName, sceneFor, seedValue } from "./scenes.ts"
import aurora from "./shaders/aurora.glsl?raw"
import common from "./shaders/common.glsl?raw"
import fragment from "./shaders/fragment.glsl?raw"
import fullscreen from "./shaders/fullscreen.vert?raw"
import helpers from "./shaders/helpers.glsl?raw"
import silk from "./shaders/silk.glsl?raw"

/*
 * The TV's visuals: one of the music app's calm WebGL 2 scenes, lit in the
 * cover's colors, drawn into a canvas that fills `host`. Browser-only, and
 * the only module that touches WebGL. Kept cheap for an unknown (maybe
 * integrated) GPU:
 *
 * - drawn at most `MAX_RENDER_PIXELS` and stretched to the screen, whatever
 *   its size or pixel ratio;
 * - at most `FPS` frames a second;
 * - nothing drawn while the page is hidden;
 * - one scene compiled at a time, one pass a frame.
 *
 * Without WebGL 2 (or when its context is lost) the host shows a plain
 * gradient in the cover's colors instead.
 */

const FPS = 30
/** How long the picture fades out and in when a song brings another scene. */
const FADE_MS = 700

const SCENE_SOURCES: Readonly<Record<SceneName, string>> = { silk, aurora }

/** What to show: a cover's palette, and a seed (the song) that picks the scene and its variation. */
export interface Look {
  readonly palette: CoverPalette
  readonly seed: string
}

export interface Visuals {
  /** `webgl` while the scenes draw; `gradient` without WebGL 2. */
  readonly kind: () => "webgl" | "gradient"
  /** Shows a song: the colors ease in, and a new scene fades in when the song brings one. */
  readonly show: (look: Look) => void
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

interface Program {
  readonly program: WebGLProgram
  readonly uniforms: ReadonlyMap<string, WebGLUniformLocation>
}

const compile = (gl: WebGL2RenderingContext, scene: SceneName): Program | null => {
  const shader = (type: number, source: string): WebGLShader | null => {
    const s = gl.createShader(type)
    if (s === null) return null
    gl.shaderSource(s, source)
    gl.compileShader(s)
    if (gl.getShaderParameter(s, gl.COMPILE_STATUS) !== true) {
      console.error(`Visuals: ${scene} didn't compile`, gl.getShaderInfoLog(s))
      gl.deleteShader(s)
      return null
    }
    return s
  }
  const version = "#version 300 es\n"
  const vertex = shader(gl.VERTEX_SHADER, version + fullscreen)
  const frag = shader(gl.FRAGMENT_SHADER, version + common + fragment + helpers + SCENE_SOURCES[scene])
  if (vertex === null || frag === null) return null
  const program = gl.createProgram()
  gl.attachShader(program, vertex)
  gl.attachShader(program, frag)
  gl.linkProgram(program)
  gl.deleteShader(vertex)
  gl.deleteShader(frag)
  if (gl.getProgramParameter(program, gl.LINK_STATUS) !== true) {
    console.error(`Visuals: ${scene} didn't link`, gl.getProgramInfoLog(program))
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

/**
 * Starts the visuals in `host` (which should fill the area to draw, and be
 * positioned). Call `show` with each song, and `dispose` when done.
 */
export const mountVisuals = (host: HTMLElement): Visuals => {
  let target: Look = { palette: DEFAULT_PALETTE, seed: "" }
  const canvas = document.createElement("canvas")
  const gl = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: false,
    preserveDrawingBuffer: false,
    powerPreference: "low-power"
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

  // Unit 0: the fractal noise; unit 1: the spectrum. An empty vertex array:
  // the full-screen triangle comes from gl_VertexID.
  const fbm = dataTexture(gl, FBM_SIDE, FBM_SIDE, "rgba", true, fbmPixels())
  const spectrumBands = new Uint8Array(SPECTRUM_BANDS)
  const spectrum = dataTexture(gl, SPECTRUM_BANDS, 1, "r", false, spectrumBands)
  const vertexArray = gl.createVertexArray()
  gl.bindVertexArray(vertexArray)

  const programs = new Map<SceneName, Program | null>()
  const programFor = (scene: SceneName): Program | null => {
    if (!programs.has(scene)) programs.set(scene, compile(gl, scene))
    return programs.get(scene) ?? null
  }

  let scene: SceneName | null = null
  let seed = 0
  let shownSeed = ""
  let colors: CoverColors = target.palette.colors
  let drive = 0
  const started = performance.now()
  let lastFrame = 0
  let lastDraw = started
  let frame = 0
  let fadeTimer: ReturnType<typeof setTimeout> | undefined

  const resize = () => {
    const { width, height } = renderSize(host.clientWidth, host.clientHeight)
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
    }
  }

  const draw = (now: number) => {
    const program = scene === null ? null : programFor(scene)
    if (program === null) {
      fallBack()
      return
    }
    const seconds = (now - started) / 1000
    const dt = Math.min(0.1, (now - lastDraw) / 1000)
    lastDraw = now
    const music = calmMusic(seconds)
    drive += dt * (0.6 + 0.8 * music.energy)
    const goal = target.palette.colors
    colors = [
      easeColor(colors[0], goal[0], dt),
      easeColor(colors[1], goal[1], dt),
      easeColor(colors[2], goal[2], dt),
      easeColor(colors[3], goal[3], dt)
    ]
    writeCalmSpectrum(spectrumBands, seconds)

    gl.viewport(0, 0, canvas.width, canvas.height)
    gl.useProgram(program.program)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, fbm)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, spectrum)
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, SPECTRUM_BANDS, 1, gl.RED, gl.UNSIGNED_BYTE, spectrumBands)
    const u = program.uniforms
    const set1 = (name: string, value: number) => {
      const at = u.get(name)
      if (at !== undefined) gl.uniform1f(at, value)
    }
    const set3 = (name: string, [x, y, z]: Rgb) => {
      const at = u.get(name)
      if (at !== undefined) gl.uniform3f(at, x, y, z)
    }
    const fbmAt = u.get("uFbm")
    if (fbmAt !== undefined) gl.uniform1i(fbmAt, 0)
    const spectrumAt = u.get("uSpectrum")
    if (spectrumAt !== undefined) gl.uniform1i(spectrumAt, 1)
    const resAt = u.get("uRes")
    if (resAt !== undefined) gl.uniform2f(resAt, canvas.width, canvas.height)
    const bandsAt = u.get("uBands")
    if (bandsAt !== undefined) gl.uniform4f(bandsAt, ...music.bands)
    set1("uDrive", drive)
    set1("uSeed", seed)
    set1("uEnergy", music.energy)
    set1("uBass", music.bass)
    set1("uHit", 0)
    set1("uHat", 0)
    set1("uLead", 0)
    set1("uMelody", 0.5)
    set3("uColorA", colors[0])
    set3("uColorB", colors[1])
    set3("uColorC", colors[2])
    set3("uColorD", colors[3])
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  const tick = (now: number) => {
    frame = 0
    if (disposed || kind !== "webgl") return
    frame = requestAnimationFrame(tick)
    // At most FPS frames a second; a little slack so 60 Hz screens get every other frame.
    if (now - lastFrame < 1000 / FPS - 2) return
    lastFrame = now
    resize()
    draw(now)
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
    if (scene === null) {
      // The first song: start in its colors, nothing to ease from.
      scene = sceneFor(look.seed)
      seed = seedValue(look.seed)
      shownSeed = look.seed
      colors = look.palette.colors
      start()
      return
    }
    // The same song: its colors ease in where they are.
    if (look.seed === shownSeed) return
    // Another song: fade out, change scene and variation while dark, fade
    // back in. The colors ease across the fade.
    shownSeed = look.seed
    canvas.style.opacity = "0"
    clearTimeout(fadeTimer)
    fadeTimer = setTimeout(() => {
      scene = sceneFor(look.seed)
      seed = seedValue(look.seed)
      canvas.style.opacity = "1"
    }, FADE_MS)
  }

  return {
    kind: () => kind,
    show,
    dispose: () => {
      disposed = true
      for (const cleanup of cleanups.splice(0)) cleanup()
      for (const program of programs.values()) if (program !== null) gl.deleteProgram(program.program)
      gl.deleteTexture(fbm)
      gl.deleteTexture(spectrum)
      gl.deleteVertexArray(vertexArray)
      canvas.remove()
      host.style.background = ""
    }
  }
}

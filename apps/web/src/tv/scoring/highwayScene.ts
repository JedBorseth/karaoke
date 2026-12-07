import { isGolden, noteName, semitonesOff } from "@karaoke/dsp"
import * as THREE from "three"
import type { MicId } from "../../audio/MicSettings.ts"
import {
  AHEAD_SECONDS,
  approach,
  type CameraFit,
  COMBO_HIT,
  FLOOR_Y,
  HIGHWAY_HALF_DEPTH,
  HIGHWAY_SPEED,
  JUDGE_AFTER_SECONDS,
  NOTE_HALF_DEPTH,
  noteBar,
  noteHeightFor,
  octaveLanes,
  PAST_SECONDS,
  PITCH_BOTTOM,
  PITCH_TOP,
  Sparks3D,
  voiceDepth,
  xAt,
  yOfPlace
} from "./highwayGeometry.ts"
import { beadsInWindow, hueOfPlace, notesInWindow } from "./stageGeometry.ts"
import { micColors } from "./stageStyle.ts"
import type { MicPart, TakeScoring } from "./takeScoring.ts"

/*
 * The TV's neon highway, drawn with three.js into a transparent canvas over
 * the visuals (`highwayGeometry.ts` places everything):
 *
 * - the notes as glowing glass bars, as high as their pitch and as long as
 *   they are held, scrolling right to left in front of a wall of faint
 *   pitch lanes, golden notes in gold; the part of a note already sung
 *   fills with light as it is hit, and a note sung well bursts as it
 *   leaves the sing line;
 * - the sing line, a blade of light standing on the highway's floor, which
 *   streams past with the song and pulses with its kick;
 * - each mic's voice as a comet on the sing line in the mic's color, its
 *   trail drawn back over the notes just sung, white-hot where it was on
 *   the note, throwing sparks while it hits;
 * - count-in cubes (3, 2, 1) rolling up to the sing line after a rest, and
 *   motes of light drifting with the song behind it all, for depth.
 *
 * Browser-only: the only module that touches three.js. `create` answers
 * null without WebGL; `lost` says when the context has gone since.
 */

// Colors are drawn as written: the canvas is composited as it is, with no color management.
THREE.ColorManagement.enabled = false

/*
 * The canvas is see-through, premultiplied, over the visuals. Light (glows,
 * trails, sparks) adds its color to the canvas's, and covers what's behind
 * only as much as it is opaque, so overlapping glows build up and a glow
 * never paints a dark box round itself. Glass (notes, the floor, the wall)
 * covers what's behind as its alpha says, its color premultiplied.
 */
const LIGHT = {
  transparent: true,
  depthWrite: false,
  blending: THREE.CustomBlending,
  blendEquation: THREE.AddEquation,
  blendSrc: THREE.SrcAlphaFactor,
  blendDst: THREE.OneFactor,
  blendSrcAlpha: THREE.OneFactor,
  blendDstAlpha: THREE.OneMinusSrcAlphaFactor
} as const
const GLASS = { transparent: true, depthWrite: false, premultipliedAlpha: true } as const

const GOLD = new THREE.Color("#ffd60a")
const WHITE = new THREE.Color(1, 1, 1)
const MISSED = new THREE.Color(0.5, 0.16, 0.24)
const LINE_COLOR = new THREE.Color(0.82, 0.84, 1)
const FAR_COLOR = new THREE.Color(micColors.mic1)
const NEAR_COLOR = new THREE.Color(micColors.mic2)

/**
 * Lights a LIGHT material `amount` bright in `color`: up to 1 it is as
 * opaque as it is bright (a dim light hardly covers what's behind); past 1
 * its color runs towards white.
 */
const shine = (material: THREE.MeshBasicMaterial | THREE.SpriteMaterial, color: THREE.Color, amount: number): void => {
  const level = Math.max(0, amount)
  material.color.copy(color).lerp(WHITE, Math.min(1, Math.max(0, level - 1) * 0.6))
  material.opacity = Math.min(1, level)
}

/** The ends of what's drawn: the future fades out at the far right, the past at the left. */
const FAR_X = AHEAD_SECONDS * HIGHWAY_SPEED
const NEAR_X = -PAST_SECONDS * HIGHWAY_SPEED
/** The wall of pitch lanes, just behind the notes. */
const WALL_Z = -NOTE_HALF_DEPTH - 0.2
/** Within this many semitones of the note, the voice is on it. */
const ON_PITCH_SEMITONES = 0.5
/** The comet shows while the singer's latest pitch is at most this old. */
const VOICE_SECONDS = 0.3
/** A gap in a trace longer than this breaks its trail. */
const TRAIL_GAP_SECONDS = 0.12
/** Readings kept in a trail: a little over `PAST_SECONDS` at 30 a second. */
const TRAIL_POINTS = 64
/** Half a trail's thickness; it is brightest along its middle. */
const TRAIL_HALF_WIDTH = 0.07
const FONT = "Inter, ui-sans-serif, system-ui, sans-serif"

/** The song's beat, from the visuals' show, for what pulses; null without one. */
export interface StagePulse {
  /** The kick, 0 to 1. */
  readonly kick: number
  /** How hard the song is going, 0 to 1. */
  readonly intensity: number
  /** The blow-out after a drop: 1 on its downbeat, dying away. */
  readonly impact: number
}

/** What one frame shows. */
export interface HighwayFrame {
  readonly take: TakeScoring
  /** The song second on the sing line. */
  readonly now: number
  /** Seconds on the performance clock, for what shimmers and pulses on its own. */
  readonly clock: number
  /** Seconds since the last frame. */
  readonly dt: number
  readonly pulse: StagePulse | null
  /** No flying sparks or bursts (`prefers-reduced-motion`). */
  readonly calm: boolean
}

// ---------------------------------------------------------------- shaders

const worldVertex = /* glsl */ `
varying vec3 vLocal;
varying vec3 vNormalL;
varying vec3 vWorld;
void main() {
  vLocal = position;
  vNormalL = normal;
  vec4 world = modelMatrix * vec4(position, 1.0);
  vWorld = world.xyz;
  gl_Position = projectionMatrix * viewMatrix * world;
}
`

/** Fades a thing out towards the far end of the highway and the near one. */
const endsFade = /* glsl */ `
float endsFade(float x, float nearX, float farX) {
  return (1.0 - smoothstep(farX * 0.72, farX, x)) * smoothstep(nearX, nearX * 0.55, x);
}
`

/*
 * A note bar: dark glass that glows from its edges in, the edges bright and
 * near white. Edge widths are in world units (the box is a unit cube scaled
 * by `uScale`), so a long note's edges are as fine as a short one's.
 * `uGlow` fills it with light; `uCut` lights the end on the sing line;
 * `uSheen` sweeps light along a golden note.
 */
const noteFragment = /* glsl */ `
uniform vec3 uColor;
uniform vec3 uScale;
uniform float uAlpha;
uniform float uGlow;
uniform float uCut;
uniform float uSheen;
uniform float uTime;
uniform float uNearX;
uniform float uFarX;
varying vec3 vLocal;
varying vec3 vNormalL;
varying vec3 vWorld;
${endsFade}
void main() {
  vec3 a = abs(vNormalL);
  vec2 p;
  vec2 s;
  if (a.x > 0.5) { p = vLocal.yz; s = uScale.yz; }
  else if (a.y > 0.5) { p = vLocal.xz; s = uScale.xz; }
  else { p = vLocal.xy; s = uScale.xy; }
  vec2 d = (0.5 - abs(p)) * s;
  float e = min(d.x, d.y);
  float edge = 1.0 - smoothstep(0.0, 0.03, e);
  float halo = exp(-e * 11.0);
  float shade = vNormalL.y > 0.5 ? 1.3 : (vNormalL.z > 0.5 ? 1.0 : 0.7);
  vec3 col = uColor * (0.2 + 0.75 * uGlow) * shade;
  col += uColor * halo * (0.5 + 0.6 * uGlow);
  col += mix(uColor, vec3(1.0), 0.6 + 0.3 * uGlow) * edge * (1.0 + uGlow);
  col = mix(col, vec3(1.0, 0.98, 0.92), 0.12 * uGlow * uGlow);
  // The end on the sing line burns white.
  float end = step(0.5, -vNormalL.x);
  col += vec3(1.0, 0.97, 0.9) * end * uCut * (0.7 + 0.8 * halo);
  // A golden note's sheen runs along it.
  float sweep = fract(uTime * 0.6 - vWorld.x * 0.12);
  col += vec3(1.0, 0.95, 0.7) * uSheen * smoothstep(0.08, 0.0, abs(sweep - 0.5)) * 0.9;
  float alpha = (0.55 + 0.45 * max(edge, halo * 0.6) + 0.3 * uGlow) * uAlpha;
  alpha = min(1.0, alpha) * endsFade(vWorld.x, uNearX, uFarX);
  gl_FragColor = vec4(col * alpha, alpha);
}
`

/*
 * The highway's floor: dark glass under the lanes, a crossbar every half
 * second of the song streaming past (every other one brighter), neon rails
 * along its near and far edges, and a pool of light at the sing line.
 */
const floorFragment = /* glsl */ `
uniform float uNow;
uniform float uSpeed;
uniform float uHalf;
uniform float uKick;
uniform float uNearX;
uniform float uFarX;
uniform vec3 uFar;
uniform vec3 uNear;
uniform vec3 uLine;
varying vec3 vLocal;
varying vec3 vNormalL;
varying vec3 vWorld;
${endsFade}
void main() {
  float x = vWorld.x;
  float z = vWorld.z;
  float inside = uHalf - abs(z);
  float t = uNow + x / uSpeed;
  float barWidth = fwidth(t * 2.0) * 1.2 + 0.01;
  float bar = 1.0 - smoothstep(barWidth, barWidth * 2.5, 1.0 - abs(fract(t * 2.0) - 0.5) * 2.0);
  float strong = 1.0 - smoothstep(barWidth * 0.5, barWidth * 1.5, 1.0 - abs(fract(t * 0.5) - 0.5) * 2.0);
  float glass = step(0.0, inside);
  bar *= glass;
  strong *= glass;
  float rail = exp(-abs(inside) * 22.0);
  float railGlow = exp(-abs(inside) * 4.0) * 0.3;
  vec3 railColor = z < 0.0 ? uFar : uNear;
  vec3 col = vec3(0.02, 0.022, 0.055) * glass;
  col += vec3(0.4, 0.45, 0.85) * bar * 0.35 + vec3(0.65, 0.7, 1.0) * strong * 0.3;
  col += railColor * (rail * (1.3 + 1.5 * uKick) + railGlow * (0.6 + uKick));
  float pool = exp(-abs(x) * 1.6) * glass;
  col += uLine * pool * (0.35 + 0.45 * uKick);
  float alpha = glass * 0.7 + rail * 0.9 + railGlow * 0.5 + bar * 0.2 + pool * 0.2;
  alpha = clamp(alpha, 0.0, 1.0) * endsFade(x, uNearX * 1.6, uFarX * 1.15);
  gl_FragColor = vec4(col * alpha, alpha);
}
`

/*
 * The wall behind the notes: dark glass ruled with a faint line for every
 * semitone lane and a brighter one at every C, and a faint upright line
 * each second of the song, darker where the song has been sung.
 */
const wallFragment = /* glsl */ `
uniform float uNow;
uniform float uSpeed;
uniform float uTop;
uniform float uStep;
uniform float uLanes;
uniform float uFirstC;
uniform float uKick;
uniform float uNearX;
uniform float uFarX;
varying vec3 vLocal;
varying vec3 vNormalL;
varying vec3 vWorld;
${endsFade}
void main() {
  float x = vWorld.x;
  float lane = (uTop - vWorld.y) / uStep;
  float nearest = floor(lane + 0.5);
  float inLanes = step(-0.5, nearest) * step(nearest, uLanes - 0.5);
  float w = fwidth(lane) * 1.2;
  float line = (1.0 - smoothstep(w * 0.5, w * 1.5, abs(lane - nearest))) * inLanes;
  float isC = 1.0 - step(0.5, abs(mod(nearest - uFirstC + 1200.0, 12.0)));
  float t = uNow + x / uSpeed;
  float tw = fwidth(t) * 1.2;
  float second = 1.0 - smoothstep(tw * 0.5, tw * 1.5, abs(fract(t + 0.5) - 0.5));
  float span = step(uTop - (uLanes - 0.5) * uStep - 0.15, vWorld.y) * step(vWorld.y, uTop + 0.5 * uStep + 0.15);
  vec3 col = vec3(0.025, 0.025, 0.06);
  col += vec3(0.55, 0.6, 1.0) * line * (0.16 + 0.34 * isC);
  col += vec3(0.5, 0.5, 0.9) * second * span * (0.12 + 0.12 * uKick);
  float alpha = 0.6 + line * (0.1 + 0.3 * isC) + second * span * 0.1;
  // What's been sung sinks into the dark.
  col *= x < 0.0 ? 0.6 : 1.0;
  alpha *= endsFade(x, uNearX * 1.3, uFarX * 1.1);
  gl_FragColor = vec4(col * alpha, alpha);
}
`

/** A voice's trail: a ribbon of light, brightest along its middle, fading into the past, white-hot where it was on the note. */
const trailVertex = /* glsl */ `
attribute float aFade;
attribute float aAcross;
attribute float aHot;
varying float vFade;
varying float vAcross;
varying float vHot;
void main() {
  vFade = aFade;
  vAcross = aAcross;
  vHot = aHot;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`
const trailFragment = /* glsl */ `
uniform vec3 uColor;
varying float vFade;
varying float vAcross;
varying float vHot;
void main() {
  float core = exp(-vAcross * vAcross * 10.0);
  float glow = exp(-vAcross * vAcross * 2.5) * 0.45;
  vec3 col = mix(uColor * 1.15, vec3(1.0, 0.98, 0.92), core * core * (0.1 + 0.25 * vHot));
  float alpha = (core * (0.85 + 0.15 * vHot) + glow * (0.55 + 0.5 * vHot)) * vFade;
  gl_FragColor = vec4(col, min(1.0, alpha));
}
`

/** Motes drifting with the song, behind the highway: each one's place in a loop the song moves it along. */
const dustVertex = /* glsl */ `
uniform float uPixels;
uniform float uNow;
uniform float uLoop;
uniform float uFar;
attribute float aSize;
attribute vec4 aColor;
varying vec4 vColor;
void main() {
  vec3 p = position;
  p.x = uFar - mod(position.x * uLoop + uNow * ${HIGHWAY_SPEED.toFixed(2)}, uLoop);
  float x01 = (uFar - p.x) / uLoop;
  vColor = vec4(aColor.rgb, aColor.a * smoothstep(0.0, 0.15, x01) * (1.0 - smoothstep(0.75, 1.0, x01)));
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  gl_PointSize = aSize * uPixels / max(0.5, -mv.z);
  gl_Position = projectionMatrix * mv;
}
`

/** Points of light: sparks and motes, round and soft, sized by distance. */
const pointsVertex = /* glsl */ `
uniform float uPixels;
attribute float aSize;
attribute vec4 aColor;
varying vec4 vColor;
void main() {
  vColor = aColor;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_PointSize = aSize * uPixels / max(0.5, -mv.z);
  gl_Position = projectionMatrix * mv;
}
`
const pointsFragment = /* glsl */ `
varying vec4 vColor;
void main() {
  vec2 c = gl_PointCoord - 0.5;
  float d = dot(c, c) * 4.0;
  float a = exp(-d * 3.5) * step(d, 1.0);
  gl_FragColor = vec4(vColor.rgb, a * vColor.a);
}
`

// ---------------------------------------------------------------- textures

/** A soft round glow, white, for tinting. */
const glowTexture = (): THREE.Texture => {
  const canvas = document.createElement("canvas")
  canvas.width = 128
  canvas.height = 128
  const ctx = canvas.getContext("2d")
  if (ctx !== null) {
    const g = ctx.createRadialGradient(64, 64, 0, 64, 64, 64)
    g.addColorStop(0, "rgba(255,255,255,1)")
    g.addColorStop(0.25, "rgba(255,255,255,0.45)")
    g.addColorStop(1, "rgba(255,255,255,0)")
    ctx.fillStyle = g
    ctx.fillRect(0, 0, 128, 128)
  }
  return new THREE.CanvasTexture(canvas)
}

interface TextLabel {
  readonly texture: THREE.Texture
  /** Width over height. */
  readonly aspect: number
}

/** White words, tinted by the sprite's color. */
const textLabel = (text: string, weight: number): TextLabel => {
  const canvas = document.createElement("canvas")
  const ctx = canvas.getContext("2d")
  const size = 96
  const pad = 20
  const font = `${weight} ${size}px ${FONT}`
  if (ctx === null) return { texture: new THREE.Texture(), aspect: 1 }
  ctx.font = font
  const width = Math.ceil(ctx.measureText(text).width) + pad * 2
  canvas.width = width
  canvas.height = size + pad * 2
  ctx.font = font
  ctx.textAlign = "center"
  ctx.textBaseline = "middle"
  ctx.fillStyle = "#ffffff"
  ctx.fillText(text, width / 2, canvas.height / 2 + size * 0.04)
  const texture = new THREE.CanvasTexture(canvas)
  texture.anisotropy = 4
  return { texture, aspect: width / canvas.height }
}

/** A count-in cube's face: its number in gold on dark glass. */
const beadFace = (count: number): THREE.Texture => {
  const canvas = document.createElement("canvas")
  canvas.width = 256
  canvas.height = 256
  const ctx = canvas.getContext("2d")
  if (ctx !== null) {
    const g = ctx.createRadialGradient(128, 128, 20, 128, 128, 180)
    g.addColorStop(0, "rgba(90, 60, 0, 0.85)")
    g.addColorStop(1, "rgba(30, 18, 0, 0.9)")
    ctx.fillStyle = g
    ctx.fillRect(0, 0, 256, 256)
    ctx.strokeStyle = "#ffd60a"
    ctx.lineWidth = 18
    ctx.strokeRect(9, 9, 238, 238)
    ctx.font = `900 170px ${FONT}`
    ctx.textAlign = "center"
    ctx.textBaseline = "middle"
    ctx.shadowColor = "#ffd60a"
    ctx.shadowBlur = 24
    ctx.fillStyle = "#fff3b0"
    ctx.fillText(String(count), 128, 140)
  }
  return new THREE.CanvasTexture(canvas)
}

// ---------------------------------------------------------------- pieces

/** Things drawn this frame, reused from frame to frame: `take` one each, and the rest hide at `end`. */
class Pool<A extends { visible: boolean }> {
  private readonly items: Array<A> = []
  private used = 0
  private readonly make: () => A

  constructor(make: () => A) {
    this.make = make
  }

  begin(): void {
    this.used = 0
  }

  take(): A {
    let item = this.items[this.used]
    if (item === undefined) {
      item = this.make()
      this.items.push(item)
    }
    this.used++
    item.visible = true
    return item
  }

  end(): void {
    for (let i = this.used; i < this.items.length; i++) {
      const item = this.items[i]
      if (item !== undefined) item.visible = false
    }
  }
}

interface NoteUniforms {
  readonly uColor: { value: THREE.Color }
  readonly uScale: { value: THREE.Vector3 }
  readonly uAlpha: { value: number }
  readonly uGlow: { value: number }
  readonly uCut: { value: number }
  readonly uSheen: { value: number }
  readonly uTime: { value: number }
  readonly uNearX: { value: number }
  readonly uFarX: { value: number }
}
type NoteMaterial = THREE.ShaderMaterial & { readonly uniforms: NoteUniforms }
type NoteMesh = THREE.Mesh<THREE.BoxGeometry, NoteMaterial>

/** A mic's voice: a comet on the sing line in its color, with its trail. */
interface Voice {
  readonly core: THREE.Sprite
  readonly flare: THREE.Sprite
  readonly trail: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>
  readonly color: THREE.Color
  /** Where the comet is drawn, eased towards the pitch. */
  y: number
  /** How lit it is: 1 while the singer sings, fading when they stop. */
  presence: number
  /** How much it was on the note at the last frame, eased, for the flare. */
  on: number
}

const hsl = (hue: number, saturation: number, lightness: number): THREE.Color =>
  new THREE.Color().setHSL((((hue % 360) + 360) % 360) / 360, saturation, lightness)

/** The note at `seconds` among `indexes`, if one is being sung then. */
const noteAt = (take: TakeScoring, indexes: ReadonlyArray<number>, seconds: number) => {
  for (const index of indexes) {
    const note = take.chart.notes[index]
    if (note !== undefined && note.startSeconds <= seconds && seconds < note.endSeconds) return { index, note }
  }
  return undefined
}

const setUniform = (material: THREE.ShaderMaterial, name: string, value: unknown): void => {
  const uniform = material.uniforms[name]
  if (uniform === undefined) material.uniforms[name] = { value }
  else uniform.value = value
}

export class HighwayScene {
  private readonly renderer: THREE.WebGLRenderer
  private readonly scene = new THREE.Scene()
  private readonly camera = new THREE.PerspectiveCamera()
  private readonly textures: { glow: THREE.Texture; beads: Array<THREE.Texture> }
  private readonly labels = new Map<string, TextLabel>()
  private readonly floor: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>
  private readonly wall: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>
  private readonly line: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>
  private readonly lineGlow: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>
  private readonly octaveLabels: Pool<THREE.Sprite>
  private readonly notes: Pool<NoteMesh>
  private readonly beads: Pool<THREE.Mesh<THREE.BoxGeometry, Array<THREE.MeshBasicMaterial>>>
  private readonly rings: Pool<THREE.Mesh<THREE.RingGeometry, THREE.MeshBasicMaterial>>
  private readonly sparkPoints: THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial>
  private readonly dust: THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial>
  private readonly voices = new Map<MicId, Voice>()
  private readonly noteGeometry = new THREE.BoxGeometry(1, 1, 1)
  private readonly sparks = new Sparks3D()
  /** Each mic's hit on each note at the last frame, to throw sparks as it grows. */
  private readonly hits = new Map<string, number>()
  /** Notes that have burst, and the rings of light going out from the sing line. */
  private readonly burst = new Set<number>()
  private readonly bursts: Array<{ y: number; z: number; at: number; color: THREE.Color; size: number }> = []
  private readonly beadsPopped = new Set<number>()
  private take: TakeScoring | undefined
  private lastNow = Number.NaN
  private pixels = 1
  private contextLost = false

  /** A scene drawing into `canvas`, or null when the browser can't do WebGL. */
  static create(canvas: HTMLCanvasElement): HighwayScene | null {
    try {
      const renderer = new THREE.WebGLRenderer({
        canvas,
        alpha: true,
        antialias: true,
        premultipliedAlpha: true,
        powerPreference: "high-performance"
      })
      return new HighwayScene(canvas, renderer)
    } catch {
      return null
    }
  }

  private constructor(canvas: HTMLCanvasElement, renderer: THREE.WebGLRenderer) {
    this.renderer = renderer
    renderer.setClearColor(0x000000, 0)
    renderer.outputColorSpace = THREE.LinearSRGBColorSpace
    canvas.addEventListener("webglcontextlost", (event) => {
      event.preventDefault()
      this.contextLost = true
    })
    this.textures = { glow: glowTexture(), beads: [beadFace(1), beadFace(2), beadFace(3)] }
    const length = FAR_X - NEAR_X + 10
    const middleX = (FAR_X + NEAR_X) / 2

    // The floor, under the lanes from end to end.
    const floorGeometry = new THREE.PlaneGeometry(length, HIGHWAY_HALF_DEPTH * 2 + 0.8)
    floorGeometry.rotateX(-Math.PI / 2)
    floorGeometry.translate(middleX, FLOOR_Y, 0)
    this.floor = new THREE.Mesh(
      floorGeometry,
      new THREE.ShaderMaterial({
        vertexShader: worldVertex,
        fragmentShader: floorFragment,
        ...GLASS,
        uniforms: {
          uNow: { value: 0 },
          uSpeed: { value: HIGHWAY_SPEED },
          uHalf: { value: HIGHWAY_HALF_DEPTH },
          uKick: { value: 0 },
          uNearX: { value: NEAR_X },
          uFarX: { value: FAR_X },
          uFar: { value: FAR_COLOR.clone() },
          uNear: { value: NEAR_COLOR.clone() },
          uLine: { value: new THREE.Color(0.6, 0.55, 1) }
        }
      })
    )
    this.floor.renderOrder = -2
    this.scene.add(this.floor)

    // The wall of lanes behind the notes.
    const wallHeight = PITCH_TOP - FLOOR_Y + 0.6
    const wallGeometry = new THREE.PlaneGeometry(length, wallHeight)
    wallGeometry.translate(middleX, FLOOR_Y + wallHeight / 2, WALL_Z)
    this.wall = new THREE.Mesh(
      wallGeometry,
      new THREE.ShaderMaterial({
        vertexShader: worldVertex,
        fragmentShader: wallFragment,
        ...GLASS,
        uniforms: {
          uNow: { value: 0 },
          uSpeed: { value: HIGHWAY_SPEED },
          uTop: { value: PITCH_TOP },
          uStep: { value: 0.2 },
          uLanes: { value: 12 },
          uFirstC: { value: 0 },
          uKick: { value: 0 },
          uNearX: { value: NEAR_X },
          uFarX: { value: FAR_X }
        }
      })
    )
    this.wall.renderOrder = -3
    this.scene.add(this.wall)

    // The sing line: a blade of light from the floor to over the top lane, in a soft glow.
    const lineBottom = PITCH_BOTTOM - 0.3
    const lineHeight = PITCH_TOP + 0.35 - lineBottom
    const lineGeometry = new THREE.PlaneGeometry(0.035, lineHeight)
    lineGeometry.translate(0, lineBottom + lineHeight / 2, NOTE_HALF_DEPTH + 0.05)
    this.line = new THREE.Mesh(lineGeometry, new THREE.MeshBasicMaterial({ ...LIGHT }))
    this.line.renderOrder = 3
    const glowGeometry = new THREE.PlaneGeometry(0.9, lineHeight + 0.8)
    glowGeometry.translate(0, lineBottom + lineHeight / 2, NOTE_HALF_DEPTH + 0.04)
    this.lineGlow = new THREE.Mesh(glowGeometry, new THREE.MeshBasicMaterial({ ...LIGHT, map: this.textures.glow }))
    this.lineGlow.renderOrder = 3
    this.scene.add(this.line, this.lineGlow)

    this.octaveLabels = new Pool(() => {
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ ...GLASS }))
      sprite.renderOrder = -1
      this.scene.add(sprite)
      return sprite
    })
    this.notes = new Pool(() => {
      const mesh: NoteMesh = new THREE.Mesh(this.noteGeometry, this.noteMaterial())
      this.scene.add(mesh)
      return mesh
    })
    const beadGeometry = new THREE.BoxGeometry(0.5, 0.5, 0.5)
    this.beads = new Pool(() => {
      const mesh = new THREE.Mesh(
        beadGeometry,
        Array.from({ length: 6 }, () => new THREE.MeshBasicMaterial({ ...GLASS, map: this.textures.beads[0] ?? null }))
      )
      mesh.renderOrder = 2
      this.scene.add(mesh)
      return mesh
    })
    const ringGeometry = new THREE.RingGeometry(0.9, 1, 64)
    this.rings = new Pool(() => {
      const ring = new THREE.Mesh(ringGeometry, new THREE.MeshBasicMaterial({ ...LIGHT, side: THREE.DoubleSide }))
      ring.renderOrder = 5
      this.scene.add(ring)
      return ring
    })

    this.sparkPoints = this.makePoints(700)
    this.sparkPoints.frustumCulled = false
    this.sparkPoints.renderOrder = 7
    this.scene.add(this.sparkPoints)
    this.dust = this.makeDust(220)
    this.scene.add(this.dust)
  }

  private noteMaterial(): NoteMaterial {
    const uniforms: NoteUniforms = {
      uColor: { value: new THREE.Color() },
      uScale: { value: new THREE.Vector3(1, 1, 1) },
      uAlpha: { value: 1 },
      uGlow: { value: 0 },
      uCut: { value: 0 },
      uSheen: { value: 0 },
      uTime: { value: 0 },
      uNearX: { value: NEAR_X },
      uFarX: { value: FAR_X }
    }
    return Object.assign(
      new THREE.ShaderMaterial({
        vertexShader: worldVertex,
        fragmentShader: noteFragment,
        ...GLASS,
        uniforms: { ...uniforms }
      }),
      { uniforms }
    )
  }

  private makePoints(count: number): THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial> {
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(count * 3), 3))
    geometry.setAttribute("aColor", new THREE.BufferAttribute(new Float32Array(count * 4), 4))
    geometry.setAttribute("aSize", new THREE.BufferAttribute(new Float32Array(count), 1))
    geometry.setDrawRange(0, 0)
    return new THREE.Points(
      geometry,
      new THREE.ShaderMaterial({
        ...LIGHT,
        vertexShader: pointsVertex,
        fragmentShader: pointsFragment,
        uniforms: { uPixels: { value: 1 } }
      })
    )
  }

  /** Motes of light drifting with the song behind the highway, so the space reads as deep and moving. */
  private makeDust(count: number): THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial> {
    const points = this.makePoints(count)
    const position = points.geometry.getAttribute("position") as THREE.BufferAttribute
    const color = points.geometry.getAttribute("aColor") as THREE.BufferAttribute
    const size = points.geometry.getAttribute("aSize") as THREE.BufferAttribute
    for (let i = 0; i < count; i++) {
      // x (0 to 1) is where it is in the loop; behind the wall, never on the lanes.
      position.setXYZ(i, Math.random(), FLOOR_Y + Math.random() * 6, -1.2 - Math.random() * 7)
      const tint = hsl(200 + Math.random() * 120, 0.8, 0.7)
      color.setXYZW(i, tint.r, tint.g, tint.b, 0.3 + Math.random() * 0.3)
      size.setX(i, 0.03 + Math.random() * 0.05)
    }
    points.geometry.setDrawRange(0, count)
    points.frustumCulled = false
    points.material.vertexShader = dustVertex
    setUniform(points.material, "uNow", 0)
    setUniform(points.material, "uLoop", FAR_X - NEAR_X + 12)
    setUniform(points.material, "uFar", FAR_X + 6)
    points.renderOrder = -5
    return points
  }

  get lost(): boolean {
    return this.contextLost
  }

  /** Sizes the canvas to `view` (CSS pixels) and sets the camera to `fit`. */
  aim(view: { readonly width: number; readonly height: number }, fit: CameraFit, ratio: number): void {
    this.renderer.setPixelRatio(ratio)
    this.renderer.setSize(view.width, view.height, false)
    this.pixels = view.height * ratio
    this.camera.position.set(fit.position.x, fit.position.y, fit.position.z)
    // three.js cameras look down -z; turned by -yaw about y they look towards +x.
    this.camera.rotation.set(0, -fit.yaw, 0)
    this.camera.updateMatrixWorld()
    const near = 0.2
    const far = 80
    const { left, right, top, bottom } = fit.frustum
    this.camera.near = near
    this.camera.far = far
    this.camera.projectionMatrix.makePerspective(left * near, right * near, top * near, bottom * near, near, far)
    this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert()
    // Points are sized in pixels at a unit distance: the focal length.
    const focal = this.pixels / (top - bottom)
    setUniform(this.sparkPoints.material, "uPixels", focal)
    setUniform(this.dust.material, "uPixels", focal)
  }

  /** Forgets what the last take left flying, and rules the wall for this take's lanes. */
  private reset(take: TakeScoring): void {
    this.take = take
    this.sparks.clear()
    this.hits.clear()
    this.burst.clear()
    this.bursts.length = 0
    this.beadsPopped.clear()
    for (const voice of this.voices.values()) {
      voice.presence = 0
      voice.on = 0
    }
    const { top, bottom } = take.lanes
    const span = Math.max(1, top - bottom)
    setUniform(this.wall.material, "uTop", PITCH_TOP)
    setUniform(this.wall.material, "uStep", (PITCH_TOP - PITCH_BOTTOM) / span)
    setUniform(this.wall.material, "uLanes", span + 1)
    setUniform(this.wall.material, "uFirstC", (((top % 12) + 12) % 12) + 0)
    // Each C named at the left, on its line.
    this.octaveLabels.begin()
    for (const lane of octaveLanes(bottom, top)) {
      const label = this.octaveLabels.take()
      this.labelSprite(label, noteName(lane), 700, 0.26)
      label.material.color.setRGB(0.75, 0.78, 1)
      label.material.opacity = 0.6
      label.position.set(NEAR_X * 0.45, yOfPlace((top - lane) / span) + 0.15, WALL_Z + 0.02)
    }
    this.octaveLabels.end()
  }

  private labelSprite(sprite: THREE.Sprite, text: string, weight: number, height: number): void {
    const key = `${weight}|${text}`
    let label = this.labels.get(key)
    if (label === undefined) {
      label = textLabel(text, weight)
      this.labels.set(key, label)
    }
    if (sprite.material.map !== label.texture) {
      sprite.material.map = label.texture
      sprite.material.needsUpdate = true
    }
    sprite.scale.set(height * label.aspect, height, 1)
  }

  private voiceFor(mic: MicId): Voice {
    const known = this.voices.get(mic)
    if (known !== undefined) return known
    const color = new THREE.Color(micColors[mic])
    const core = new THREE.Sprite(new THREE.SpriteMaterial({ ...LIGHT, map: this.textures.glow }))
    core.renderOrder = 8
    const flare = new THREE.Sprite(new THREE.SpriteMaterial({ ...LIGHT, map: this.textures.glow, color }))
    flare.renderOrder = 7
    const trailGeometry = new THREE.BufferGeometry()
    const vertices = TRAIL_POINTS * 6
    trailGeometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(vertices * 3), 3))
    trailGeometry.setAttribute("aFade", new THREE.BufferAttribute(new Float32Array(vertices), 1))
    trailGeometry.setAttribute("aAcross", new THREE.BufferAttribute(new Float32Array(vertices), 1))
    trailGeometry.setAttribute("aHot", new THREE.BufferAttribute(new Float32Array(vertices), 1))
    const trail = new THREE.Mesh(
      trailGeometry,
      new THREE.ShaderMaterial({
        ...LIGHT,
        vertexShader: trailVertex,
        fragmentShader: trailFragment,
        side: THREE.DoubleSide,
        uniforms: { uColor: { value: color } }
      })
    )
    trail.frustumCulled = false
    trail.renderOrder = 6
    this.scene.add(core, flare, trail)
    const voice: Voice = { core, flare, trail, color, y: (PITCH_TOP + PITCH_BOTTOM) / 2, presence: 0, on: 0 }
    this.voices.set(mic, voice)
    return voice
  }

  /** Draws one frame. */
  render(frame: HighwayFrame): void {
    if (this.contextLost) return
    const { take, now, dt, calm } = frame
    if (take !== this.take) this.reset(take)
    // A seek back (a restart) clears what was flying.
    if (Number.isFinite(this.lastNow) && now < this.lastNow - 0.5) this.reset(take)
    this.lastNow = now
    const kick = frame.pulse === null ? 0.25 + 0.25 * Math.max(0, Math.sin(now * Math.PI * 2)) ** 8 : frame.pulse.kick
    const indexes = notesInWindow(take.chart, { from: now - PAST_SECONDS, to: now + AHEAD_SECONDS })
    const noteHeight = noteHeightFor(take.lanes.count())

    setUniform(this.floor.material, "uNow", now)
    setUniform(this.floor.material, "uKick", kick)
    setUniform(this.wall.material, "uNow", now)
    setUniform(this.wall.material, "uKick", kick)
    setUniform(this.dust.material, "uNow", now)
    shine(this.line.material, LINE_COLOR, 1.1 + 0.6 * kick)
    shine(this.lineGlow.material, LINE_COLOR, 0.3 + 0.35 * kick)

    this.drawNotes(frame, indexes, noteHeight)
    this.drawBeads(frame)
    this.drawVoices(frame, indexes, noteHeight)
    if (!calm) this.sparks.step(dt)
    else this.sparks.clear()
    this.drawRings(frame)
    this.drawSparks()

    this.renderer.render(this.scene, this.camera)
  }

  private drawNotes(frame: HighwayFrame, indexes: ReadonlyArray<number>, noteHeight: number): void {
    const { take, now, clock } = frame
    this.notes.begin()
    for (const index of indexes) {
      const note = take.chart.notes[index]
      if (note === undefined) continue
      const place = take.lanes.place(note.midi)
      const golden = isGolden(note)
      const color = golden ? GOLD : hsl(hueOfPlace(place), 0.95, 0.6)
      const y = yOfPlace(place)
      const bar = noteBar(now, note.startSeconds, note.endSeconds)
      const hit = take.noteHit(index)
      const sounding = note.startSeconds <= now && now < note.endSeconds
      const judged = now >= note.endSeconds + JUDGE_AFTER_SECONDS

      // It bursts as it leaves the sing line, if it was sung well enough.
      if (!this.burst.has(index) && now >= note.endSeconds && now < note.endSeconds + JUDGE_AFTER_SECONDS + 0.05) {
        if (hit >= COMBO_HIT) this.burstNote(index, y, color, golden, hit, frame.calm)
      }

      if (bar.coming !== null) {
        const mesh = this.notes.take()
        this.placeNote(mesh, bar.coming, y, noteHeight)
        const u = mesh.material.uniforms
        u.uColor.value.copy(color)
        u.uAlpha.value = 1
        u.uGlow.value = (sounding ? 0.15 + 0.35 * Math.min(1, hit * 1.5) : 0) + (golden ? 0.3 : 0)
        u.uCut.value = sounding ? 0.5 + 0.5 * Math.min(1, hit * 2) : 0
        u.uSheen.value = golden ? 1 : 0
        u.uTime.value = clock
        mesh.renderOrder = 1
      }
      // What's been sung fills with light as it is hit; a miss goes dark red.
      if (bar.sung !== null) {
        const mesh = this.notes.take()
        this.placeNote(mesh, bar.sung, y, noteHeight)
        const u = mesh.material.uniforms
        const missed = judged && hit < COMBO_HIT
        if (missed) u.uColor.value.copy(MISSED)
        else u.uColor.value.copy(color)
        u.uAlpha.value = missed ? 0.55 : 1
        u.uGlow.value = missed ? 0 : 0.7 * Math.min(1, hit * 1.3)
        u.uCut.value = 0
        u.uSheen.value = golden && !missed ? 0.6 : 0
        u.uTime.value = clock
        mesh.renderOrder = 1
      }
    }
    this.notes.end()
  }

  private placeNote(mesh: NoteMesh, stretch: { from: number; to: number }, y: number, height: number): void {
    const length = stretch.to - stretch.from
    mesh.position.set((stretch.from + stretch.to) / 2, y, 0)
    mesh.scale.set(length, height, NOTE_HALF_DEPTH * 2)
    mesh.material.uniforms.uScale.value.set(length, height, NOTE_HALF_DEPTH * 2)
  }

  /** A note sung well bursts as it leaves the sing line: a ring of light and a shower of sparks. */
  private burstNote(index: number, y: number, color: THREE.Color, golden: boolean, hit: number, calm: boolean) {
    this.burst.add(index)
    if (calm) return
    const hue = golden ? 48 : color.getHSL({ h: 0, s: 0, l: 0 }).h * 360
    this.bursts.push({ y, z: NOTE_HALF_DEPTH + 0.05, at: this.lastNow, color: color.clone(), size: golden ? 1.5 : 1 })
    this.sparks.burst(0, y, NOTE_HALF_DEPTH, golden ? 40 : Math.round(12 + hit * 16), hue, golden ? 1.3 : 1)
  }

  private drawRings(frame: HighwayFrame): void {
    this.rings.begin()
    let kept = 0
    for (const burst of this.bursts) {
      const age = frame.now - burst.at
      if (age < 0 || age > 0.45) continue
      this.bursts[kept++] = burst
      const t = age / 0.45
      const ring = this.rings.take()
      const r = (0.15 + t * 0.75) * burst.size
      ring.position.set(0, burst.y, burst.z)
      ring.scale.set(r, r, 1)
      shine(ring.material, burst.color, (1 - t) * 1.5)
    }
    this.bursts.length = kept
    this.rings.end()
  }

  private drawBeads(frame: HighwayFrame): void {
    const { take, now, clock } = frame
    this.beads.begin()
    for (const bead of beadsInWindow(take.chart, { from: now - 0.1, to: now + AHEAD_SECONDS })) {
      const x = xAt(now, bead.atSeconds)
      const y = (PITCH_TOP + PITCH_BOTTOM) / 2
      if (x <= 0) {
        // It bursts on the sing line.
        if (!this.beadsPopped.has(bead.atSeconds)) {
          this.beadsPopped.add(bead.atSeconds)
          if (!frame.calm) {
            this.bursts.push({ y, z: 0.3, at: now, color: GOLD.clone(), size: 1.3 })
            this.sparks.burst(0, y, 0.3, 26, 48, 1.1)
          }
        }
        continue
      }
      const mesh = this.beads.take()
      mesh.position.set(x, y, 0)
      mesh.rotation.set(0.2 * Math.sin(clock * 1.3), -0.5 + 0.25 * Math.sin(clock * 0.9), 0.1 * Math.sin(clock * 1.7))
      const texture = this.textures.beads[bead.count - 1] ?? this.textures.beads[0]
      const fade = Math.min(1, Math.max(0, (FAR_X - x) / 3))
      for (const material of mesh.material) {
        if (material.map !== texture) {
          material.map = texture ?? null
          material.needsUpdate = true
        }
        material.opacity = fade
      }
    }
    this.beads.end()
  }

  private drawVoices(frame: HighwayFrame, indexes: ReadonlyArray<number>, noteHeight: number): void {
    const { take, now, dt, clock } = frame
    const parts = take.parts
    const seen = new Set<MicId>()
    parts.forEach((part, slot) => {
      seen.add(part.mic)
      const voice = this.voiceFor(part.mic)
      const z = NOTE_HALF_DEPTH + 0.06 + voiceDepth(slot, parts.length)
      const head = this.headOf(take, part)
      const live = head !== undefined && now - head.at <= VOICE_SECONDS
      if (live) voice.y = voice.presence > 0.05 ? approach(voice.y, head.y, dt, 30) : head.y
      voice.presence = approach(voice.presence, live ? 1 : 0, dt, live ? 20 : 5)
      const note = live ? noteAt(take, indexes, head.at) : undefined
      const on = note !== undefined && semitonesOff(head?.midi ?? 0, note.note.midi) <= ON_PITCH_SEMITONES ? 1 : 0
      voice.on = approach(voice.on, on, dt, 14)
      const p = voice.presence
      voice.core.position.set(0, voice.y, z + 0.01)
      const coreSize = 0.32 + 0.14 * voice.on
      voice.core.scale.set(coreSize, coreSize, 1)
      shine(voice.core.material, WHITE.clone().lerp(voice.color, 0.35 - 0.25 * voice.on), p * 1.6)
      voice.flare.position.set(0, voice.y, z)
      const flare = (0.7 + voice.on * 0.9) * (1 + 0.07 * Math.sin(clock * 17))
      voice.flare.scale.set(flare * 1.25, flare, 1)
      voice.flare.material.opacity = p * (0.45 + 0.55 * voice.on)

      // Sparks fly off the comet while the note is being hit.
      if (note !== undefined && !frame.calm) {
        const key = `${part.mic}:${note.index}`
        const hit = part.scorer.noteHit(note.index)
        if (hit > (this.hits.get(key) ?? 0)) {
          const golden = isGolden(note.note)
          const hue = golden ? 48 : hueOfPlace(take.lanes.place(note.note.midi))
          this.sparks.burst(
            0,
            yOfPlace(take.lanes.place(note.note.midi)) + noteHeight / 2,
            z,
            golden ? 3 : 2,
            hue,
            0.55
          )
        }
        this.hits.set(key, hit)
      }
      this.drawTrail(take, part, voice, indexes, z, now)
    })
    for (const [mic, voice] of this.voices) {
      const visible = seen.has(mic)
      voice.core.visible = visible
      voice.flare.visible = visible
      voice.trail.visible = visible
    }
  }

  /** Where the singer is now: the latest pitched reading, placed on the song. */
  private headOf(take: TakeScoring, part: MicPart) {
    const trace = part.trace
    for (let i = trace.length - 1; i >= 0; i--) {
      const midi = trace.midiAt(i)
      const at = take.placedAt(part, trace.secondsAt(i))
      if (!Number.isFinite(at)) continue
      if (!Number.isFinite(midi)) return undefined
      const near = part.scorer.noteNear(at) ?? midi
      return { at, midi, y: yOfPlace(take.lanes.placeSung(midi, near)) }
    }
    return undefined
  }

  /** A voice's trail: its pitch over the last moments, drawn back from the comet over what was just sung. */
  private drawTrail(
    take: TakeScoring,
    part: MicPart,
    voice: Voice,
    indexes: ReadonlyArray<number>,
    z: number,
    now: number
  ): void {
    const geometry = voice.trail.geometry
    const position = geometry.getAttribute("position") as THREE.BufferAttribute
    const fade = geometry.getAttribute("aFade") as THREE.BufferAttribute
    const across = geometry.getAttribute("aAcross") as THREE.BufferAttribute
    const hot = geometry.getAttribute("aHot") as THREE.BufferAttribute
    const trace = part.trace
    const points: Array<{ x: number; y: number; age: number; hot: number; gap: boolean }> = []
    // The newer reading drawn, and whether the voice dropped out since it.
    let newer: number | undefined
    let dropped = false
    for (let i = trace.length - 1; i >= 0 && points.length < TRAIL_POINTS; i--) {
      const at = take.placedAt(part, trace.secondsAt(i))
      const midi = trace.midiAt(i)
      const age = now - at
      if (!Number.isFinite(at) || age < -0.05) continue
      if (age > PAST_SECONDS) break
      if (!Number.isFinite(midi)) {
        dropped = true
        continue
      }
      const note = noteAt(take, indexes, at)
      const near = part.scorer.noteNear(at) ?? midi
      points.push({
        x: Math.min(0, xAt(now, at)),
        y: yOfPlace(take.lanes.placeSung(midi, near)),
        age: Math.max(0, age),
        hot: note !== undefined && semitonesOff(midi, note.note.midi) <= ON_PITCH_SEMITONES ? 1 : 0,
        // A rest or a dropout breaks the trail between this point and the newer one.
        gap: newer !== undefined && (dropped || newer - at > TRAIL_GAP_SECONDS)
      })
      newer = at
      dropped = false
    }
    // Joined to the comet on the sing line, while the voice is still going.
    if (voice.presence > 0.5 && (points[0]?.age ?? Number.POSITIVE_INFINITY) < TRAIL_GAP_SECONDS) {
      points.unshift({ x: 0, y: voice.y, age: 0, hot: voice.on, gap: false })
    }
    let v = 0
    const put = (x: number, y: number, f: number, a: number, h: number) => {
      position.setXYZ(v, x, y, z)
      fade.setX(v, f)
      across.setX(v, a)
      hot.setX(v, h)
      v++
    }
    const w = TRAIL_HALF_WIDTH
    for (let i = 0; i + 1 < points.length; i++) {
      const a = points[i]
      const b = points[i + 1]
      if (a === undefined || b === undefined || b.gap) continue
      const fa = Math.max(0, 1 - a.age / PAST_SECONDS) * voice.presence
      const fb = Math.max(0, 1 - b.age / PAST_SECONDS) * voice.presence
      put(a.x, a.y - w, fa, -1, a.hot)
      put(a.x, a.y + w, fa, 1, a.hot)
      put(b.x, b.y + w, fb, 1, b.hot)
      put(a.x, a.y - w, fa, -1, a.hot)
      put(b.x, b.y + w, fb, 1, b.hot)
      put(b.x, b.y - w, fb, -1, b.hot)
    }
    geometry.setDrawRange(0, v)
    position.needsUpdate = true
    fade.needsUpdate = true
    across.needsUpdate = true
    hot.needsUpdate = true
  }

  private drawSparks(): void {
    const geometry = this.sparkPoints.geometry
    const position = geometry.getAttribute("position") as THREE.BufferAttribute
    const color = geometry.getAttribute("aColor") as THREE.BufferAttribute
    const size = geometry.getAttribute("aSize") as THREE.BufferAttribute
    let i = 0
    const tint = new THREE.Color()
    for (const spark of this.sparks.all) {
      if (i >= position.count) break
      const life = spark.life / spark.lifespan
      position.setXYZ(i, spark.x, spark.y, spark.z)
      tint.setHSL(spark.hue / 360, 1, 0.6 + 0.3 * life)
      color.setXYZW(i, tint.r, tint.g, tint.b, Math.min(1, life * 1.5))
      size.setX(i, 0.04 + 0.07 * life)
      i++
    }
    geometry.setDrawRange(0, i)
    position.needsUpdate = true
    color.needsUpdate = true
    size.needsUpdate = true
  }

  dispose(): void {
    this.renderer.dispose()
    // Hand the context back now: a TV sings many songs, and browsers keep only so many.
    this.renderer.forceContextLoss()
    this.scene.traverse((object) => {
      if (object instanceof THREE.Mesh || object instanceof THREE.Points) {
        object.geometry.dispose()
        const material = object.material
        for (const m of Array.isArray(material) ? material : [material]) m.dispose()
      }
      if (object instanceof THREE.Sprite) object.material.dispose()
    })
    for (const label of this.labels.values()) label.texture.dispose()
    this.textures.glow.dispose()
    for (const texture of this.textures.beads) texture.dispose()
  }

  /** Shows nothing (between takes). */
  clear(): void {
    if (this.contextLost) return
    this.renderer.clear()
  }
}

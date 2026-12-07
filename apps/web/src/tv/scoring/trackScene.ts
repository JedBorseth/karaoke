import { isGolden, noteName, semitonesOff } from "@karaoke/dsp"
import * as THREE from "three"
import type { MicId } from "../../audio/MicSettings.ts"
import { beadsInWindow, hueOfPlace, lineStartsInWindow, notesInWindow, wordsInWindow } from "./stageGeometry.ts"
import { micColors } from "./stageStyle.ts"
import type { MicPart, TakeScoring } from "./takeScoring.ts"
import {
  approach,
  CAMERA_DISTANCE,
  type CameraFit,
  COMBO_HIT,
  FLOOR_Y,
  JUDGE_AFTER_SECONDS,
  NOTE_HALF_WIDTH,
  noteHeightFor,
  noteSpan,
  octaveLanes,
  PITCH_BOTTOM,
  PITCH_TOP,
  RUNWAY_HALF_WIDTH,
  Shards,
  Sparks3D,
  saberSpan,
  spacedWords,
  TRACK_AHEAD_SECONDS,
  TRACK_PAST_SECONDS,
  TRACK_SPEED,
  yOfPlace,
  zAt
} from "./trackGeometry.ts"

/*
 * The TV's singing track in 3D, drawn with three.js into a transparent
 * canvas over the visuals (`trackGeometry.ts` places everything):
 *
 * - a glass runway with neon rails, its crossbars streaming at the
 *   audience with the song, pulsing with the kick;
 * - the notes as glowing blocks, as high as their pitch and as long as
 *   they are held, coming out of the dark to the sing gate, golden notes in
 *   gold; a block is eaten at the gate as it is sung, and once it is sung
 *   well, sliced in two halves that tumble away in a shower of sparks;
 * - each mic's pitch as a saber across the gate in the mic's color, its
 *   trail streaming back over what was just sung;
 * - the words, under their notes, lit gold as they reach the gate;
 * - a portal at the start of each line, count-in cubes (3, 2, 1) after a
 *   rest, and each line's rating popping off the gate.
 *
 * Browser-only: the only module that touches three.js. `create` answers
 * null without WebGL; `lost` says when the context has gone since.
 */

// Colors are drawn as written: the canvas is composited as it is, with no color management.
THREE.ColorManagement.enabled = false

const GOLD = new THREE.Color("#ffd60a")

/*
 * The canvas is see-through, premultiplied, over the visuals. Light (glows,
 * sabers, sparks) adds its color to the canvas's, and covers what's behind
 * only as much as it is opaque, so overlapping glows build up and a glow
 * never paints a dark box round itself. Glass (notes, the runway, words)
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
const WHITE = new THREE.Color(1, 1, 1)
const GATE_COLOR = new THREE.Color(0.78, 0.8, 1)
const LEFT_COLOR = new THREE.Color(micColors.mic1)
const RIGHT_COLOR = new THREE.Color(micColors.mic2)

/**
 * Lights a LIGHT material `amount` bright in `color`: up to 1 it is as
 * opaque as it is bright (a dim light hardly covers what's behind); past 1
 * its color runs towards white.
 */
const shine = (
  material: THREE.MeshBasicMaterial | THREE.SpriteMaterial | THREE.LineBasicMaterial,
  color: THREE.Color,
  amount: number
): void => {
  const level = Math.max(0, amount)
  material.color.copy(color).lerp(WHITE, Math.min(1, Math.max(0, level - 1) * 0.6))
  material.opacity = Math.min(1, level)
}
const FAR_Z = -TRACK_AHEAD_SECONDS * TRACK_SPEED
/** The octagons each line comes in through: round the lanes and the runway. */
const PORTAL_RADIUS = 3.2
const PORTAL_Y = (PITCH_TOP + FLOOR_Y) / 2 + 0.25
const PORTAL_COLOR = new THREE.Color(0.7, 0.5, 1)
/** The light pillars down each side of the runway. */
const PILLAR_X = RUNWAY_HALF_WIDTH + 1.1
const PILLAR_HEIGHT = 3.6
/** Words show this far ahead of the gate: further off they would pile up at the horizon. */
const WORDS_AHEAD_SECONDS = 2
/** Within this many semitones of the note, the saber is on it. */
const ON_PITCH_SEMITONES = 0.5
/** The saber shows while the singer's latest pitch is at most this old. */
const SABER_SECONDS = 0.3
/** A gap in a trace longer than this breaks its trail. */
const TRAIL_GAP_SECONDS = 0.12
/** Readings kept in a trail: a little over `TRACK_PAST_SECONDS` at 30 a second. */
const TRAIL_POINTS = 24
/** How long a line's rating floats up off the gate. */
const FONT = "Inter, ui-sans-serif, system-ui, sans-serif"

/** The song's beat, from the visuals' show, for what pulses; null without one. */
export interface TrackPulse {
  /** The kick, 0 to 1. */
  readonly kick: number
  /** How hard the song is going, 0 to 1. */
  readonly intensity: number
  /** The blow-out after a drop: 1 on its downbeat, dying away. */
  readonly impact: number
}

/** What one frame shows. */
export interface TrackFrame {
  readonly take: TakeScoring
  /** The song second at the gate. */
  readonly now: number
  /** Seconds on the performance clock, for what shimmers and pulses on its own. */
  readonly clock: number
  /** Seconds since the last frame. */
  readonly dt: number
  readonly pulse: TrackPulse | null
  /** No shaking, slicing or flying sparks (`prefers-reduced-motion`). */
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

/*
 * A note block: dark glass that glows from its edges in, the edges bright
 * and near white. Edge widths are in world units (the box is a unit cube
 * scaled by `uScale`), so a long note's edges are as fine as a short one's.
 * `uCut` lights the face the gate is slicing; `uSheen` sweeps light along a
 * golden note.
 */
const noteFragment = /* glsl */ `
uniform vec3 uColor;
uniform vec3 uScale;
uniform float uAlpha;
uniform float uGlow;
uniform float uCut;
uniform float uSheen;
uniform float uTime;
uniform float uFarZ;
varying vec3 vLocal;
varying vec3 vNormalL;
varying vec3 vWorld;
void main() {
  vec3 a = abs(vNormalL);
  vec2 p;
  vec2 s;
  if (a.x > 0.5) { p = vLocal.yz; s = uScale.yz; }
  else if (a.y > 0.5) { p = vLocal.xz; s = uScale.xz; }
  else { p = vLocal.xy; s = uScale.xy; }
  vec2 d = (0.5 - abs(p)) * s;
  float e = min(d.x, d.y);
  float edge = 1.0 - smoothstep(0.0, 0.035, e);
  float halo = exp(-e * 9.0);
  float shade = vNormalL.y > 0.5 ? 1.25 : (a.x > 0.5 ? 0.75 : 1.0);
  vec3 col = uColor * (0.22 + 0.35 * uGlow) * shade;
  col += uColor * halo * (0.55 + 0.5 * uGlow);
  col += mix(uColor, vec3(1.0), 0.65) * edge * (1.1 + uGlow);
  // The face being cut burns white.
  float front = step(0.5, vNormalL.z);
  col += vec3(1.0, 0.97, 0.9) * front * uCut * (0.6 + 0.8 * halo);
  // A golden note's sheen runs along it.
  float sweep = fract(uTime * 0.55 - vWorld.z * 0.08);
  col += vec3(1.0, 0.95, 0.7) * uSheen * smoothstep(0.08, 0.0, abs(sweep - 0.5)) * 0.9;
  float alpha = (0.5 + 0.5 * max(edge, halo * 0.6)) * uAlpha;
  alpha *= smoothstep(uFarZ, uFarZ * 0.72, vWorld.z);
  gl_FragColor = vec4(col * alpha, alpha);
}
`

/*
 * The runway: dark glass under the notes, its crossbars every half second
 * of the song streaming at the audience, neon rails down each side and a
 * pool of light under the gate.
 */
const runwayFragment = /* glsl */ `
uniform float uNow;
uniform float uSpeed;
uniform float uHalf;
uniform float uKick;
uniform float uFarZ;
uniform vec3 uLeft;
uniform vec3 uRight;
uniform vec3 uGate;
varying vec3 vLocal;
varying vec3 vNormalL;
varying vec3 vWorld;
void main() {
  float x = vWorld.x;
  float z = vWorld.z;
  float inside = uHalf - abs(x);
  float t = uNow - z / uSpeed;
  float bar = abs(fract(t * 2.0) - 0.5) * 2.0;
  float barWidth = fwidth(t * 2.0) * 1.5 + 0.012;
  float crossbar = (1.0 - smoothstep(barWidth, barWidth * 2.5, 1.0 - bar)) * step(0.0, inside);
  float beatBar = abs(fract(t * 0.5) - 0.5) * 2.0;
  float strong = (1.0 - smoothstep(barWidth * 0.5, barWidth * 1.5, 1.0 - beatBar)) * step(0.0, inside);
  float rail = exp(-abs(inside) * 18.0);
  float railGlow = exp(-abs(inside) * 3.0) * 0.35;
  vec3 railColor = x < 0.0 ? uLeft : uRight;
  float glass = step(0.0, inside);
  vec3 col = vec3(0.02, 0.025, 0.06) * glass;
  col += vec3(0.35, 0.4, 0.75) * crossbar * 0.35 + vec3(0.6, 0.65, 1.0) * strong * 0.25;
  col += railColor * (rail * (1.4 + 1.6 * uKick) + railGlow * (0.6 + uKick));
  float gate = exp(-abs(z) * 0.9) * glass;
  col += uGate * gate * (0.35 + 0.4 * uKick);
  float alpha = glass * 0.72 + rail * 0.9 + railGlow * 0.5 + crossbar * 0.2;
  alpha *= smoothstep(uFarZ, uFarZ * 0.7, z) * (1.0 - smoothstep(3.5, 7.0, z));
  alpha = clamp(alpha, 0.0, 1.0);
  gl_FragColor = vec4(col * alpha, alpha);
}
`

/** The saber's trail: a ribbon across the saber's span, fading into the past. */
const trailVertex = /* glsl */ `
attribute float aFade;
varying float vFade;
void main() {
  vFade = aFade;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`
const trailFragment = /* glsl */ `
uniform vec3 uColor;
varying float vFade;
void main() {
  gl_FragColor = vec4(mix(uColor, vec3(1.0), 0.25 * vFade), vFade * 0.6);
}
`

/** Motes: each one's place in a loop down the track that the song moves it along, fading in far off and out near. */
const dustVertex = /* glsl */ `
uniform float uPixels;
uniform float uNow;
uniform float uLoop;
attribute float aSize;
attribute vec4 aColor;
varying vec4 vColor;
void main() {
  vec3 p = position;
  p.z = 8.0 - uLoop + mod(position.z * uLoop + uNow * ${TRACK_SPEED.toFixed(1)}, uLoop);
  vColor = vec4(aColor.rgb, aColor.a * smoothstep(8.0 - uLoop, 8.0 - uLoop * 0.6, p.z) * (1.0 - smoothstep(4.0, 8.0, p.z)));
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  gl_PointSize = aSize * uPixels / max(0.5, -mv.z);
  gl_Position = projectionMatrix * mv;
}
`

/** Points of light: sparks and dust, round and soft, sized by distance. */
const pointsVertex = /* glsl */ `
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

/**
 * White words, tinted by the sprite's color: with a dark edge and a soft
 * glow to read over anything (`outlined`), or plain.
 */
const textLabel = (text: string, weight: number, outlined: boolean): TextLabel => {
  const canvas = document.createElement("canvas")
  const ctx = canvas.getContext("2d")
  const size = 96
  const pad = 28
  const font = `${weight} ${size}px ${FONT}`
  if (ctx === null) return { texture: new THREE.Texture(), aspect: 1 }
  ctx.font = font
  const width = Math.ceil(ctx.measureText(text).width) + pad * 2
  canvas.width = width
  canvas.height = size + pad * 2
  ctx.font = font
  ctx.textAlign = "center"
  ctx.textBaseline = "middle"
  const x = width / 2
  const y = canvas.height / 2 + size * 0.04
  ctx.fillStyle = "#ffffff"
  if (outlined) {
    // A soft glow, then a dark edge over it, then the letters.
    ctx.shadowColor = "rgba(255, 255, 255, 0.5)"
    ctx.shadowBlur = size * 0.2
    ctx.fillText(text, x, y)
    ctx.shadowBlur = 0
    ctx.lineJoin = "round"
    ctx.lineWidth = size * 0.14
    ctx.strokeStyle = "rgba(0, 0, 0, 0.85)"
    ctx.strokeText(text, x, y)
  }
  ctx.fillText(text, x, y)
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

/** The sing gate in the x-y plane: bright corner brackets round the lanes, joined by a faint outline. */
class Gate {
  readonly group = new THREE.Group()
  private readonly bright = new THREE.MeshBasicMaterial({ ...LIGHT, color: 0xffffff })
  private readonly faint = new THREE.MeshBasicMaterial({ ...LIGHT, color: 0xffffff })
  private readonly plane = new THREE.PlaneGeometry(1, 1)

  constructor(width: number, height: number, thickness: number, corner: number) {
    const halfWidth = width / 2
    const halfHeight = height / 2
    for (const sx of [-1, 1]) {
      for (const sy of [-1, 1]) {
        this.bar(this.bright, sx * (halfWidth - corner / 2), sy * halfHeight, corner + thickness, thickness)
        this.bar(this.bright, sx * halfWidth, sy * (halfHeight - corner / 2), thickness, corner + thickness)
      }
      this.bar(this.faint, sx * halfWidth, 0, thickness / 2, height - 2 * corner)
      this.bar(this.faint, 0, sx * halfHeight, width - 2 * corner, thickness / 2)
    }
  }

  private bar(material: THREE.MeshBasicMaterial, x: number, y: number, width: number, height: number): void {
    const mesh = new THREE.Mesh(this.plane, material)
    mesh.position.set(x, y, 0)
    mesh.scale.set(width, height, 1)
    this.group.add(mesh)
  }

  light(color: THREE.Color, bright: number, faint: number): void {
    shine(this.bright, color, bright)
    shine(this.faint, color, faint)
  }

  dispose(): void {
    this.bright.dispose()
    this.faint.dispose()
    this.plane.dispose()
  }
}

/** Grows a pool of objects as a frame asks for more, and hides the ones a frame didn't use. */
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

  get all(): ReadonlyArray<A> {
    return this.items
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
  readonly uFarZ: { value: number }
}
type NoteMaterial = THREE.ShaderMaterial & { readonly uniforms: NoteUniforms }
type NoteMesh = THREE.Mesh<THREE.BoxGeometry, NoteMaterial>

/** A mic's saber: a white-hot blade in a glow of its color, with its trail. */
interface Saber {
  readonly blade: THREE.Mesh<THREE.BoxGeometry, THREE.MeshBasicMaterial>
  readonly glow: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>
  readonly flare: THREE.Sprite
  readonly trail: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>
  readonly color: THREE.Color
  /** Where the blade is drawn, eased towards the pitch. */
  y: number
  /** How lit it is: 1 while the singer sings, fading to idle when they stop. */
  presence: number
  /** Whether it was on the note at the last frame, for the flare. */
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

export class TrackScene {
  private readonly renderer: THREE.WebGLRenderer
  private readonly scene = new THREE.Scene()
  private readonly camera = new THREE.PerspectiveCamera()
  private readonly textures: { glow: THREE.Texture; beads: Array<THREE.Texture> }
  private readonly labels = new Map<string, TextLabel>()
  private readonly runway: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>
  private readonly gate: Gate
  private readonly guides: THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial>
  private readonly octaveLabels: Pool<THREE.Sprite>
  private readonly notes: Pool<NoteMesh>
  private readonly portals: Pool<THREE.Mesh<THREE.RingGeometry, THREE.MeshBasicMaterial>>
  private readonly pillars: Pool<THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>>
  private readonly beads: Pool<THREE.Mesh<THREE.BoxGeometry, Array<THREE.MeshBasicMaterial>>>
  private readonly words: Pool<THREE.Sprite>
  private readonly shardMeshes: Pool<NoteMesh>
  private readonly rings: Pool<THREE.Mesh<THREE.RingGeometry, THREE.MeshBasicMaterial>>
  private readonly sparkPoints: THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial>
  private readonly dust: THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial>
  private readonly sabers = new Map<MicId, Saber>()
  private readonly noteGeometry = new THREE.BoxGeometry(1, 1, 1)
  private readonly sparks = new Sparks3D()
  private readonly shards = new Shards()
  /** Each mic's hit on each note at the last frame, to throw sparks as it grows. */
  private readonly hits = new Map<string, number>()
  /** Notes sliced, and the burst rings going out from the gate. */
  private readonly sliced = new Set<number>()
  private readonly bursts: Array<{ x: number; y: number; at: number; color: THREE.Color; size: number }> = []
  /** Each mic's latest rating and when (clock seconds) it came. */
  private readonly beadsPopped = new Set<number>()
  private take: TakeScoring | undefined
  private lastNow = Number.NaN
  private pixels = 1
  private contextLost = false

  /** A scene drawing into `canvas`, or null when the browser can't do WebGL. */
  static create(canvas: HTMLCanvasElement): TrackScene | null {
    try {
      const renderer = new THREE.WebGLRenderer({
        canvas,
        alpha: true,
        antialias: true,
        premultipliedAlpha: true,
        powerPreference: "high-performance"
      })
      return new TrackScene(canvas, renderer)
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
    this.camera.matrixAutoUpdate = true
    this.textures = {
      glow: glowTexture(),
      beads: [beadFace(1), beadFace(2), beadFace(3)]
    }

    // The runway, from behind the camera to past the horizon.
    const runwayLength = -FAR_Z + 12
    const runwayGeometry = new THREE.PlaneGeometry(RUNWAY_HALF_WIDTH * 2 + 1.4, runwayLength)
    runwayGeometry.rotateX(-Math.PI / 2)
    runwayGeometry.translate(0, FLOOR_Y, -runwayLength / 2 + 8)
    this.runway = new THREE.Mesh(
      runwayGeometry,
      new THREE.ShaderMaterial({
        vertexShader: worldVertex,
        fragmentShader: runwayFragment,
        ...GLASS,
        uniforms: {
          uNow: { value: 0 },
          uSpeed: { value: TRACK_SPEED },
          uHalf: { value: RUNWAY_HALF_WIDTH },
          uKick: { value: 0 },
          uFarZ: { value: FAR_Z },
          uLeft: { value: new THREE.Color(micColors.mic1) },
          uRight: { value: new THREE.Color(micColors.mic2) },
          uGate: { value: new THREE.Color(0.55, 0.5, 0.9) }
        }
      })
    )
    this.runway.renderOrder = -2
    this.scene.add(this.runway)

    // The sing gate: corner brackets round the lanes.
    this.gate = new Gate(NOTE_HALF_WIDTH * 2 + 0.4, PITCH_TOP - PITCH_BOTTOM + 0.3, 0.04, 0.45)
    this.gate.group.position.set(0, (PITCH_TOP + PITCH_BOTTOM) / 2, 0)
    this.scene.add(this.gate.group)

    // Octave guides: a line down each side of the lanes at every C.
    this.guides = new THREE.LineSegments(
      new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({
        ...LIGHT,
        color: new THREE.Color(0.5, 0.55, 0.9),
        opacity: 0.22
      })
    )
    this.scene.add(this.guides)
    this.octaveLabels = new Pool(() => {
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ ...GLASS }))
      this.scene.add(sprite)
      return sprite
    })

    this.notes = new Pool(() => {
      const mesh: NoteMesh = new THREE.Mesh(this.noteGeometry, this.noteMaterial())
      this.scene.add(mesh)
      return mesh
    })
    this.shardMeshes = new Pool(() => {
      const mesh: NoteMesh = new THREE.Mesh(this.noteGeometry, this.noteMaterial())
      this.scene.add(mesh)
      return mesh
    })
    // Each line comes in through an octagon of light round the whole track.
    const portalGeometry = new THREE.RingGeometry(PORTAL_RADIUS - 0.05, PORTAL_RADIUS, 8, 1, Math.PI / 8)
    this.portals = new Pool(() => {
      const portal = new THREE.Mesh(portalGeometry, new THREE.MeshBasicMaterial({ ...LIGHT, side: THREE.DoubleSide }))
      this.scene.add(portal)
      return portal
    })
    // Light pillars stream past both sides of the runway, a pair a second.
    const pillarGeometry = new THREE.PlaneGeometry(0.07, PILLAR_HEIGHT)
    pillarGeometry.translate(0, FLOOR_Y + PILLAR_HEIGHT / 2, 0)
    this.pillars = new Pool(() => {
      const pillar = new THREE.Mesh(pillarGeometry, new THREE.MeshBasicMaterial({ ...LIGHT, side: THREE.DoubleSide }))
      pillar.renderOrder = -1
      this.scene.add(pillar)
      return pillar
    })
    const beadGeometry = new THREE.BoxGeometry(0.62, 0.62, 0.62)
    this.beads = new Pool(() => {
      const mesh = new THREE.Mesh(
        beadGeometry,
        Array.from({ length: 6 }, () => new THREE.MeshBasicMaterial({ ...GLASS, map: this.textures.beads[0] ?? null }))
      )
      this.scene.add(mesh)
      return mesh
    })
    this.words = new Pool(() => {
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ ...GLASS }))
      sprite.renderOrder = 2
      this.scene.add(sprite)
      return sprite
    })
    const ringGeometry = new THREE.RingGeometry(0.9, 1, 64)
    this.rings = new Pool(() => {
      const ring = new THREE.Mesh(
        ringGeometry,
        new THREE.MeshBasicMaterial({
          ...LIGHT,
          side: THREE.DoubleSide
        })
      )
      this.scene.add(ring)
      return ring
    })

    this.sparkPoints = this.makePoints(700)
    this.sparkPoints.frustumCulled = false
    this.sparkPoints.renderOrder = 5
    this.scene.add(this.sparkPoints)
    this.dust = this.makeDust(260)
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
      uFarZ: { value: FAR_Z }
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
        vertexShader: `uniform float uPixels;\n${pointsVertex}`,
        fragmentShader: pointsFragment,
        uniforms: { uPixels: { value: 1 } }
      })
    )
  }

  /** Motes of light drifting at the audience round the track, so the space reads as deep and moving. */
  private makeDust(count: number): THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial> {
    const points = this.makePoints(count)
    const position = points.geometry.getAttribute("position") as THREE.BufferAttribute
    const color = points.geometry.getAttribute("aColor") as THREE.BufferAttribute
    const size = points.geometry.getAttribute("aSize") as THREE.BufferAttribute
    for (let i = 0; i < count; i++) {
      // Out to the sides of the track, never on it.
      const side = i % 2 === 0 ? -1 : 1
      position.setXYZ(i, side * (RUNWAY_HALF_WIDTH + 0.6 + Math.random() * 7), -1 + Math.random() * 8, Math.random())
      const tint = hsl(200 + Math.random() * 120, 0.8, 0.7)
      color.setXYZW(i, tint.r, tint.g, tint.b, 0.35 + Math.random() * 0.3)
      size.setX(i, 0.03 + Math.random() * 0.05)
    }
    points.geometry.setDrawRange(0, count)
    points.frustumCulled = false
    // Each mote's z (0 to 1 above) is where it is in a loop the song moves it along.
    points.material.vertexShader = dustVertex
    points.material.uniforms.uNow = { value: 0 }
    points.material.uniforms.uLoop = { value: -FAR_Z + 8 }
    points.renderOrder = -1
    return points
  }

  get lost(): boolean {
    return this.contextLost
  }

  /** Sizes the canvas to `view` (CSS pixels) and aims the camera so the lanes at the gate fill `fit`. */
  aim(view: { readonly width: number; readonly height: number }, fit: CameraFit, ratio: number): void {
    this.renderer.setPixelRatio(ratio)
    this.renderer.setSize(view.width, view.height, false)
    this.pixels = view.height * ratio
    this.camera.position.set(fit.x, fit.y, CAMERA_DISTANCE)
    this.camera.rotation.set(0, 0, 0)
    this.camera.updateMatrixWorld()
    const near = 0.2
    const far = CAMERA_DISTANCE - FAR_Z + 20
    const { left, right, top, bottom } = fit.frustum
    this.camera.near = near
    this.camera.far = far
    this.camera.projectionMatrix.makePerspective(left * near, right * near, top * near, bottom * near, near, far)
    this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert()
    // Points are sized in pixels at a unit distance: the focal length.
    const focal = this.pixels / (top - bottom)
    this.sparkPoints.material.uniforms.uPixels = { value: focal }
    this.dust.material.uniforms.uPixels = { value: focal }
  }

  /** Forgets what the last take left flying. */
  private reset(take: TakeScoring): void {
    this.take = take
    this.sparks.clear()
    this.shards.clear()
    this.hits.clear()
    this.sliced.clear()
    this.bursts.length = 0
    this.beadsPopped.clear()
    for (const saber of this.sabers.values()) {
      saber.presence = 0
      saber.on = 0
    }
    this.layOctaves(take)
  }

  /** The octave guides and their names, for this take's lanes. */
  private layOctaves(take: TakeScoring): void {
    const { top, bottom } = take.lanes
    const span = Math.max(1, top - bottom)
    const positions: Array<number> = []
    this.octaveLabels.begin()
    for (const lane of octaveLanes(bottom, top)) {
      const y = yOfPlace((top - lane) / span)
      for (const x of [-(NOTE_HALF_WIDTH + 0.25), NOTE_HALF_WIDTH + 0.25]) positions.push(x, y, 0.3, x, y, FAR_Z)
      const label = this.octaveLabels.take()
      const name = noteName(lane)
      this.labelSprite(label, name, 700, 0.3, false)
      label.material.color.setRGB(0.75, 0.78, 1)
      label.material.opacity = 0.55
      label.position.set(-(NOTE_HALF_WIDTH + 0.62), y, 0)
    }
    this.octaveLabels.end()
    this.guides.geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3))
    this.guides.geometry.computeBoundingSphere()
  }

  private label(text: string, weight: number, outlined: boolean): TextLabel {
    const key = `${weight}|${outlined}|${text}`
    let label = this.labels.get(key)
    if (label === undefined) {
      label = textLabel(text, weight, outlined)
      this.labels.set(key, label)
    }
    return label
  }

  /** Puts `text` on `sprite`, `height` units tall; answers its width. */
  private labelSprite(sprite: THREE.Sprite, text: string, weight: number, height: number, outlined = true): number {
    const label = this.label(text, weight, outlined)
    if (sprite.material.map !== label.texture) {
      sprite.material.map = label.texture
      sprite.material.needsUpdate = true
    }
    sprite.scale.set(height * label.aspect, height, 1)
    return height * label.aspect
  }

  private saberFor(mic: MicId): Saber {
    const known = this.sabers.get(mic)
    if (known !== undefined) return known
    const color = new THREE.Color(micColors[mic])
    const blade = new THREE.Mesh(
      new THREE.BoxGeometry(1, 0.045, 0.045),
      new THREE.MeshBasicMaterial({ ...LIGHT, color: 0xffffff })
    )
    blade.renderOrder = 6
    const glow = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({
        ...LIGHT,
        color,
        map: this.textures.glow
      })
    )
    glow.renderOrder = 6
    const flare = new THREE.Sprite(
      new THREE.SpriteMaterial({
        ...LIGHT,
        map: this.textures.glow,
        color
      })
    )
    flare.renderOrder = 7
    const trailGeometry = new THREE.BufferGeometry()
    trailGeometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(TRAIL_POINTS * 6 * 3), 3))
    trailGeometry.setAttribute("aFade", new THREE.BufferAttribute(new Float32Array(TRAIL_POINTS * 6), 1))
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
    trail.renderOrder = 4
    this.scene.add(blade, glow, flare, trail)
    const saber: Saber = { blade, glow, flare, trail, color, y: (PITCH_TOP + PITCH_BOTTOM) / 2, presence: 0, on: 0 }
    this.sabers.set(mic, saber)
    return saber
  }

  /** Draws one frame. */
  render(frame: TrackFrame): void {
    if (this.contextLost) return
    const { take, now, dt, calm } = frame
    if (take !== this.take) this.reset(take)
    // A seek back (a restart) clears what was flying.
    if (Number.isFinite(this.lastNow) && now < this.lastNow - 0.5) this.reset(take)
    this.lastNow = now
    const kick = frame.pulse === null ? 0.25 + 0.25 * Math.max(0, Math.sin(now * Math.PI * 2)) ** 8 : frame.pulse.kick
    const window = { from: now - TRACK_PAST_SECONDS, to: now + TRACK_AHEAD_SECONDS }
    const indexes = notesInWindow(take.chart, window)
    const noteHeight = noteHeightFor(take.lanes.count())

    this.runway.material.uniforms.uNow = { value: now }
    this.runway.material.uniforms.uKick = { value: kick }
    this.dust.material.uniforms.uNow = { value: now }

    this.gate.light(GATE_COLOR, 0.7 + 0.5 * kick, 0.18 + 0.2 * kick)

    this.drawNotes(frame, indexes, noteHeight)
    this.drawPortals(frame, kick)
    this.drawPillars(frame, kick)
    this.drawBeads(frame)
    this.drawWords(frame, noteHeight)
    this.drawSabers(frame, indexes, noteHeight)
    if (!calm) this.sparks.step(dt)
    else this.sparks.clear()
    this.shards.step(dt)
    this.drawShards(frame)
    this.drawRings(frame)
    this.drawSparks()

    this.renderer.render(this.scene, this.camera)
  }

  private drawNotes(frame: TrackFrame, indexes: ReadonlyArray<number>, noteHeight: number): void {
    const { take, now, clock } = frame
    this.notes.begin()
    for (const index of indexes) {
      const note = take.chart.notes[index]
      if (note === undefined) continue
      const place = take.lanes.place(note.midi)
      const golden = isGolden(note)
      const color = golden ? GOLD : hsl(hueOfPlace(place), 0.95, 0.6)
      const y = yOfPlace(place)
      const span = noteSpan(now, note.startSeconds, note.endSeconds)
      const hit = take.noteHit(index)
      const isSounding = note.startSeconds <= now && now < note.endSeconds
      // How the note is going: it grows brighter as it is hit.
      const glow = Math.min(1, hit * 1.4) + (isSounding ? 0.25 : 0)
      const judged = now >= note.endSeconds + JUDGE_AFTER_SECONDS
      const sliced = this.sliced.has(index)

      // Slice it once its tail is through the gate, if it was sung well enough.
      if (!sliced && now >= note.endSeconds && now < note.endSeconds + JUDGE_AFTER_SECONDS + 0.05 && hit >= COMBO_HIT) {
        this.slice(index, y, noteHeight, color, golden, hit, frame.calm)
      }

      if (span.ahead !== null) {
        const mesh = this.notes.take()
        const depth = span.ahead.near - span.ahead.far
        mesh.position.set(0, y, (span.ahead.near + span.ahead.far) / 2)
        mesh.scale.set(NOTE_HALF_WIDTH * 2, noteHeight, depth)
        mesh.rotation.set(0, 0, 0)
        const u = mesh.material.uniforms
        u.uColor.value.copy(color)
        u.uScale.value.set(NOTE_HALF_WIDTH * 2, noteHeight, depth)
        // It comes out of the dark at the far end.
        u.uAlpha.value = 1
        u.uGlow.value = glow
        u.uCut.value = isSounding ? 0.5 + 0.5 * Math.min(1, hit * 2) : 0
        u.uSheen.value = golden ? 1 : 0
        u.uTime.value = clock
        mesh.renderOrder = 1
      }
      // What's been sung runs on through the gate as a ghost, unless it was sung well.
      if (span.past !== null && !sliced) {
        const ghost = Math.max(0, 1 - hit / COMBO_HIT)
        if (ghost > 0.02) {
          const mesh = this.notes.take()
          const depth = span.past.near - span.past.far
          mesh.position.set(0, y, (span.past.near + span.past.far) / 2)
          mesh.scale.set(NOTE_HALF_WIDTH * 2, noteHeight, depth)
          mesh.rotation.set(0, 0, 0)
          const u = mesh.material.uniforms
          // A miss goes grey and red as it passes.
          u.uColor.value.copy(judged ? new THREE.Color(0.55, 0.12, 0.18) : color).multiplyScalar(0.6)
          u.uScale.value.set(NOTE_HALF_WIDTH * 2, noteHeight, depth)
          const fade = 1 - span.past.far / (TRACK_PAST_SECONDS * TRACK_SPEED)
          u.uAlpha.value = 0.55 * ghost * Math.max(0, fade)
          u.uGlow.value = 0
          u.uCut.value = 0
          u.uSheen.value = 0
          u.uTime.value = clock
          mesh.renderOrder = 0
        }
      }
    }
    this.notes.end()
  }

  /** Cuts a note in two at the gate, with a ring of light and a shower of sparks. */
  private slice(
    index: number,
    y: number,
    height: number,
    color: THREE.Color,
    golden: boolean,
    hit: number,
    calm: boolean
  ) {
    this.sliced.add(index)
    const hue = golden ? 48 : color.getHSL({ h: 0, s: 0, l: 0 }).h * 360
    this.bursts.push({ x: 0, y, at: this.lastNow, color: color.clone(), size: golden ? 1.4 : 1 })
    if (calm) return
    this.shards.slice(0, y, 0.15, { width: Math.min(2, NOTE_HALF_WIDTH * 2), height, depth: 0.3 }, hue, golden)
    this.sparks.burst(0, y, 0.05, golden ? 46 : Math.round(16 + hit * 18), hue, golden ? 1.4 : 1)
  }

  private drawShards(frame: TrackFrame): void {
    this.shardMeshes.begin()
    for (const shard of this.shards.all) {
      const mesh = this.shardMeshes.take()
      mesh.position.set(shard.x, shard.y, shard.z)
      mesh.rotation.set(shard.roll * 0.4, shard.roll * 0.25, shard.roll)
      mesh.scale.set(shard.width, shard.height, shard.depth)
      const u = mesh.material.uniforms
      u.uColor.value.copy(shard.golden ? GOLD : hsl(shard.hue, 0.95, 0.62))
      u.uScale.value.set(shard.width, shard.height, shard.depth)
      u.uAlpha.value = Math.min(1, (shard.life / shard.lifespan) * 1.6)
      u.uGlow.value = 1
      u.uCut.value = 0.6
      u.uSheen.value = 0
      u.uTime.value = frame.clock
      mesh.renderOrder = 3
    }
    this.shardMeshes.end()
  }

  private drawRings(frame: TrackFrame): void {
    this.rings.begin()
    let kept = 0
    for (const burst of this.bursts) {
      const age = frame.now - burst.at
      if (age < 0 || age > 0.5) continue
      this.bursts[kept++] = burst
      const t = age / 0.5
      const ring = this.rings.take()
      const r = (0.35 + t * 1.3) * burst.size
      ring.position.set(burst.x, burst.y, 0.02)
      ring.scale.set(r * 1.2, r * 0.75, 1)
      shine(ring.material, burst.color, (1 - t) * 1.4)
    }
    this.bursts.length = kept
    this.rings.end()
  }

  private drawPortals(frame: TrackFrame, kick: number): void {
    const { take, now } = frame
    this.portals.begin()
    for (const start of lineStartsInWindow(take.chart, { from: now - 0.6, to: now + TRACK_AHEAD_SECONDS })) {
      const z = zAt(now, start)
      const portal = this.portals.take()
      portal.position.set(0, PORTAL_Y, z)
      // Out of the dark far off, and gone by the gate, before it would fill the screen.
      const fade = Math.min(1, Math.max(0, (z - FAR_Z) / 10)) * Math.min(1, Math.max(0, (-z - 3) / 6))
      const near = Math.exp(-Math.abs(z + 9) * 0.25)
      shine(portal.material, PORTAL_COLOR, (0.35 + 1.1 * near + 0.35 * kick) * fade)
    }
    this.portals.end()
  }

  private drawPillars(frame: TrackFrame, kick: number): void {
    const { now } = frame
    this.pillars.begin()
    for (let second = Math.ceil(now); second < now + TRACK_AHEAD_SECONDS; second++) {
      const z = zAt(now, second)
      // Out of the dark far off; gone before they loom over the gate and the HUD.
      const fade = Math.min(1, Math.max(0, (z - FAR_Z) / 10)) * Math.min(1, Math.max(0, -z / 8))
      for (const [x, color] of [
        [-PILLAR_X, LEFT_COLOR],
        [PILLAR_X, RIGHT_COLOR]
      ] as const) {
        const pillar = this.pillars.take()
        pillar.position.set(x, 0, z)
        shine(pillar.material, color, (0.45 + 0.9 * kick) * fade)
      }
    }
    this.pillars.end()
  }

  private drawBeads(frame: TrackFrame): void {
    const { take, now, clock } = frame
    this.beads.begin()
    for (const bead of beadsInWindow(take.chart, { from: now - 0.1, to: now + TRACK_AHEAD_SECONDS })) {
      const z = zAt(now, bead.atSeconds)
      if (z >= 0) {
        // It bursts at the gate.
        if (!this.beadsPopped.has(bead.atSeconds)) {
          this.beadsPopped.add(bead.atSeconds)
          const y = (PITCH_TOP + PITCH_BOTTOM) / 2
          this.bursts.push({ x: 0, y, at: now, color: GOLD.clone(), size: 1.2 })
          if (!frame.calm) this.sparks.burst(0, y, 0.1, 30, 48, 1.2)
        }
        continue
      }
      const mesh = this.beads.take()
      mesh.position.set(0, (PITCH_TOP + PITCH_BOTTOM) / 2, z)
      mesh.rotation.set(0.25 * Math.sin(clock * 1.3), clock * 0.9, 0.12 * Math.sin(clock * 1.7))
      const texture = this.textures.beads[bead.count - 1] ?? this.textures.beads[0]
      const fade = Math.min(1, Math.max(0, (z - FAR_Z) / 8))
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

  /** Each word rides on the note it starts on, lit gold as it reaches the gate. */
  private drawWords(frame: TrackFrame, noteHeight: number): void {
    const { take, now } = frame
    const reach = WORDS_AHEAD_SECONDS
    this.words.begin()
    let note = 0
    const all = wordsInWindow(take.chart, { from: now - 0.3, to: now + reach })
    for (const index of spacedWords(
      all.map((word) => word.startSeconds),
      now
    )) {
      const word = all[index]
      if (word === undefined) continue
      // The notes are sorted by start, as the words are.
      while (
        note + 1 < take.chart.notes.length &&
        (take.chart.notes[note + 1]?.startSeconds ?? 0) <= word.startSeconds + 0.05
      )
        note++
      const under = take.chart.notes[note]
      const place = under !== undefined && under.endSeconds > word.startSeconds - 0.3 ? take.lanes.place(under.midi) : 1
      const z = zAt(now, word.startSeconds)
      const sprite = this.words.take()
      const singing = now >= word.startSeconds && now < word.endSeconds
      const sung = now >= word.endSeconds
      const height = singing ? 0.5 : 0.42
      this.labelSprite(sprite, word.text, 800, height)
      sprite.position.set(0, yOfPlace(place) + noteHeight / 2 + height * 0.42, Math.min(z, 0.05) - 0.02)
      const ahead = Math.max(0, -z) / (reach * TRACK_SPEED)
      if (singing) sprite.material.color.copy(GOLD)
      else if (sung) sprite.material.color.setRGB(0.6, 0.6, 0.7)
      else sprite.material.color.setRGB(1, 1, 1)
      sprite.material.opacity = sung
        ? Math.max(0, 1 - (now - word.endSeconds) / 0.3) * 0.6
        : Math.min(1, (1 - ahead) * 2.5)
    }
    this.words.end()
  }

  private drawSabers(frame: TrackFrame, indexes: ReadonlyArray<number>, noteHeight: number): void {
    const { take, now, dt, clock } = frame
    const parts = take.parts
    const seen = new Set<MicId>()
    parts.forEach((part, slot) => {
      seen.add(part.mic)
      const saber = this.saberFor(part.mic)
      const span = saberSpan(slot, parts.length)
      const head = this.headOf(take, part)
      const live = head !== undefined && now - head.at <= SABER_SECONDS
      if (live) saber.y = Number.isFinite(saber.y) && saber.presence > 0.05 ? approach(saber.y, head.y, dt, 28) : head.y
      saber.presence = approach(saber.presence, live ? 1 : 0.18, dt, live ? 20 : 4)
      const note = live ? noteAt(take, indexes, head.at) : undefined
      const on =
        note !== undefined && head !== undefined && semitonesOff(head.midi, note.note.midi) <= ON_PITCH_SEMITONES
          ? 1
          : 0
      saber.on = approach(saber.on, on, dt, 14)
      const width = span.right - span.left
      const cx = (span.left + span.right) / 2
      const p = saber.presence
      saber.blade.position.set(cx, saber.y, 0.04)
      saber.blade.scale.set(width + 0.1, 1 + saber.on * 0.6, 1 + saber.on * 0.6)
      saber.blade.material.color.copy(saber.color).lerp(new THREE.Color(1, 1, 1), 0.55 + 0.3 * saber.on)
      saber.blade.material.opacity = p
      saber.glow.position.set(cx, saber.y, 0.03)
      saber.glow.scale.set(width + 0.9, 0.42 + 0.35 * saber.on + 0.04 * Math.sin(clock * 20), 1)
      shine(saber.glow.material, saber.color, p * (0.8 + 0.6 * saber.on))
      saber.flare.position.set(cx, saber.y, 0.08)
      const flare = (0.5 + saber.on * 1.2) * (1 + 0.08 * Math.sin(clock * 17))
      saber.flare.scale.set(flare * 1.5, flare, 1)
      saber.flare.material.opacity = p * (0.35 + 0.65 * saber.on)

      // Sparks fly off the cut while the note is being hit.
      if (note !== undefined && !frame.calm) {
        const key = `${part.mic}:${note.index}`
        const hit = part.scorer.noteHit(note.index)
        const before = this.hits.get(key) ?? 0
        if (hit > before) {
          const golden = isGolden(note.note)
          const hue = golden ? 48 : hueOfPlace(take.lanes.place(note.note.midi))
          const x = span.left + Math.random() * width
          this.sparks.burst(
            x,
            yOfPlace(take.lanes.place(note.note.midi)) + noteHeight / 2,
            0.05,
            golden ? 3 : 2,
            hue,
            0.6
          )
        }
        this.hits.set(key, hit)
      }
      this.drawTrail(take, part, saber, span, now)
    })
    for (const [mic, saber] of this.sabers) {
      const visible = seen.has(mic)
      saber.blade.visible = visible
      saber.glow.visible = visible
      saber.flare.visible = visible
      saber.trail.visible = visible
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

  /** The saber's trail: its pitch over the last moments, streaming back past the gate. */
  private drawTrail(
    take: TakeScoring,
    part: MicPart,
    saber: Saber,
    span: { left: number; right: number },
    now: number
  ): void {
    const position = saber.trail.geometry.getAttribute("position") as THREE.BufferAttribute
    const fade = saber.trail.geometry.getAttribute("aFade") as THREE.BufferAttribute
    const trace = part.trace
    const points: Array<{ z: number; y: number; age: number }> = []
    let last = Number.POSITIVE_INFINITY
    for (let i = trace.length - 1; i >= 0 && points.length < TRAIL_POINTS; i--) {
      const at = take.placedAt(part, trace.secondsAt(i))
      const midi = trace.midiAt(i)
      const age = now - at
      if (age > TRACK_PAST_SECONDS) break
      if (!Number.isFinite(midi) || last - at > TRAIL_GAP_SECONDS) {
        if (points.length > 0) break
        if (!Number.isFinite(midi)) continue
      }
      const near = part.scorer.noteNear(at) ?? midi
      points.push({ z: Math.max(0, zAt(now, at)), y: yOfPlace(take.lanes.placeSung(midi, near)), age })
      last = at
    }
    // Joined to the blade at the gate.
    if (points.length > 0 && saber.presence > 0.5) points.unshift({ z: 0, y: saber.y, age: 0 })
    let v = 0
    const put = (x: number, y: number, z: number, f: number) => {
      position.setXYZ(v, x, y, z)
      fade.setX(v, f)
      v++
    }
    for (let i = 0; i + 1 < points.length; i++) {
      const a = points[i]
      const b = points[i + 1]
      if (a === undefined || b === undefined) continue
      const fa = Math.max(0, 1 - a.age / TRACK_PAST_SECONDS) * saber.presence
      const fb = Math.max(0, 1 - b.age / TRACK_PAST_SECONDS) * saber.presence
      put(span.left, a.y, a.z, fa)
      put(span.right, a.y, a.z, fa)
      put(span.right, b.y, b.z, fb)
      put(span.left, a.y, a.z, fa)
      put(span.right, b.y, b.z, fb)
      put(span.left, b.y, b.z, fb)
    }
    saber.trail.geometry.setDrawRange(0, v)
    position.needsUpdate = true
    fade.needsUpdate = true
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
      size.setX(i, 0.05 + 0.09 * life)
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
      if (object instanceof THREE.Mesh || object instanceof THREE.Points || object instanceof THREE.LineSegments) {
        object.geometry.dispose()
        const material = object.material
        for (const m of Array.isArray(material) ? material : [material]) m.dispose()
      }
      if (object instanceof THREE.Sprite) object.material.dispose()
    })
    for (const label of this.labels.values()) label.texture.dispose()
    this.textures.glow.dispose()
    for (const texture of this.textures.beads) texture.dispose()
    this.gate.dispose()
  }

  /** Shows nothing (between takes). */
  clear(): void {
    if (this.contextLost) return
    this.renderer.clear()
  }
}

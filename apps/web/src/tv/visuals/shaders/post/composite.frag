// The finished picture: the trails and their bloom, bent by a drop's
// shockwave, split into color fringes on the hits, flashed and tone
// mapped; laid as light over the picture under it (the cover, as a
// blurred backdrop and a sharp card, or the music video; see
// `show/picture.ts`); then vignetted and grained. The lyrics panel's
// patch (`uProtect`) is kept darker and never flashes, so the words
// always read.

precision highp float;

in vec2 vUv;
layout(location = 0) out vec4 fragColor;

uniform sampler2D uImage;
uniform sampler2D uBloom;
uniform float uAspect;
uniform float uBloomStrength;
// How far the color fringes spread at the screen's edge, in texture coordinates.
uniform float uAberration;
// The shockwave: how far out its ring is (in screen heights) and how hard it bends.
uniform float uShockRadius;
uniform float uShock;
uniform float uFlash;
uniform vec3 uFlashColor;
uniform float uBlackout;
uniform float uVignette;
uniform float uGrain;
uniform float uTime;
// The lyrics panel, as x0, y0, x1, y1 in texture coordinates (y up); `uProtectOn` 0 without one.
uniform vec4 uProtect;
uniform float uProtectOn;

// The picture under the light (`show/picture.ts`). The cover is mipmapped,
// for its blur; each picture's width over its height.
uniform sampler2D uCover;
uniform float uCoverAspect;
uniform float uBackdrop;
uniform float uBlur;
uniform float uCard;
uniform float uCardScale;
uniform sampler2D uVideo;
uniform float uVideoAspect;
uniform float uVideoLevel;
uniform float uGrade;
uniform float uLights;
uniform float uZoom;
uniform vec2 uPan;
// How bright the picture is now: it lifts on the kick.
uniform float uPictureGain;
uniform vec3 uColorA;
uniform vec3 uColorC;
uniform vec3 uColorD;

// Where a screen point (`c`: screen heights from the middle) falls on a
// picture `aspect` wide, filling the screen, pushed in and drifted.
vec2 fill(vec2 c, float aspect) {
  vec2 p = c / uZoom + uPan;
  float over = max(uAspect / aspect, 1.0);
  return vec2(p.x / aspect, p.y) / over + 0.5;
}

// The cover, blurred: five reads round the point, from a small mip.
vec3 softCover(vec2 uv) {
  float lod = uBlur * 6.0;
  vec2 r = vec2(0.02 * uBlur);
  vec3 sum = textureLod(uCover, uv, lod).rgb * 2.0;
  sum += textureLod(uCover, uv + vec2(r.x, r.y), lod).rgb;
  sum += textureLod(uCover, uv + vec2(-r.x, r.y), lod).rgb;
  sum += textureLod(uCover, uv + vec2(r.x, -r.y), lod).rgb;
  sum += textureLod(uCover, uv + vec2(-r.x, -r.y), lod).rgb;
  return sum / 6.0;
}

// Recolored in the cover's colors: its darks deep, its lights the strong color, its brightest the second.
vec3 graded(vec3 color) {
  float lum = dot(color, vec3(0.2126, 0.7152, 0.0722));
  vec3 duo = mix(uColorC * 0.12, uColorA, smoothstep(0.0, 0.8, lum));
  duo = mix(duo, uColorD, smoothstep(0.75, 1.0, lum) * 0.6);
  return mix(color, duo, uGrade);
}

// The picture at a screen point: the backdrop, the video over it, the card over both.
vec3 pictureAt(vec2 uv) {
  vec2 c = (uv - 0.5) * vec2(uAspect, 1.0);
  vec3 picture = vec3(0.0);
  if (uBackdrop > 0.001) picture = softCover(fill(c, uCoverAspect)) * uBackdrop;
  if (uVideoLevel > 0.001) picture = mix(picture, texture(uVideo, fill(c, uVideoAspect)).rgb, uVideoLevel);
  picture = graded(picture) * uPictureGain;
  if (uCard > 0.001) {
    // A square, rounded, a little over half the screen's height.
    float side = 0.58 * uCardScale;
    vec2 q = c / side;
    vec2 edge = abs(q) - vec2(0.5 - 0.03);
    float d = length(max(edge, 0.0)) + min(max(edge.x, edge.y), 0.0) - 0.03;
    float inside = 1.0 - smoothstep(-0.003, 0.003, d);
    // Its shadow on the backdrop, and a rim of the cover's light.
    float shadow = exp(-max(d, 0.0) * 9.0) * (1.0 - inside);
    vec3 card = texture(uCover, q + 0.5).rgb;
    picture *= 1.0 - 0.6 * shadow * uCard;
    picture += uColorA * exp(-abs(d) * 160.0) * 0.5 * uCard;
    picture = mix(picture, card, inside * uCard);
  }
  return picture;
}

void main() {
  vec2 c = (vUv - 0.5) * vec2(uAspect, 1.0);
  float d = length(c);
  // The shockwave pushes the picture out where its ring passes.
  float ring = exp(-pow((d - uShockRadius) * 16.0, 2.0)) * uShock;
  vec2 uv = vUv - (c / max(d, 1e-4)) * ring * 0.035 / vec2(uAspect, 1.0);

  vec2 fringe = (uv - 0.5) * uAberration;
  vec3 color = vec3(
    texture(uImage, uv + fringe).r,
    texture(uImage, uv).g,
    texture(uImage, uv - fringe).b
  );
  color += texture(uBloom, uv).rgb * uBloomStrength;
  color += uFlashColor * ring * 0.25;

  vec2 inside = smoothstep(uProtect.xy - 0.03, uProtect.xy + 0.015, vUv)
    * (1.0 - smoothstep(uProtect.zw - 0.015, uProtect.zw + 0.03, vUv));
  float protect = inside.x * inside.y * uProtectOn;
  color += uFlashColor * uFlash * (1.0 - protect);

  // ACES (Narkowicz's fit): bright parts roll off instead of clipping.
  color = clamp((color * (2.51 * color + 0.03)) / (color * (2.43 * color + 0.59) + 0.14), 0.0, 1.0);
  // The light over the picture, as light adds on a screen: never past white.
  vec3 picture = clamp(pictureAt(uv), 0.0, 1.0);
  color = 1.0 - (1.0 - picture) * (1.0 - color * uLights);
  color *= mix(1.0, 0.55, protect);
  color *= 1.0 - uVignette * smoothstep(0.45, 1.15, length(c * vec2(1.0 / uAspect, 1.0)) * 1.6);
  color *= 1.0 - uBlackout;
  highp float seed = dot(gl_FragCoord.xy, vec2(12.9898, 78.233)) + uTime * 61.7;
  color += (fract(sin(seed) * 43758.5453) - 0.5) * uGrain;
  fragColor = vec4(color, 1.0);
}

// The finished picture: the trails and their bloom, bent by a drop's
// shockwave, split into color fringes on the hits, flashed, tone mapped,
// vignetted and grained. The lyrics panel's patch (`uProtect`) is kept
// darker and never flashes, so the words always read.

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
  color *= mix(1.0, 0.55, protect);
  color *= 1.0 - uVignette * smoothstep(0.45, 1.15, length(c * vec2(1.0 / uAspect, 1.0)) * 1.6);
  color *= 1.0 - uBlackout;
  highp float seed = dot(gl_FragCoord.xy, vec2(12.9898, 78.233)) + uTime * 61.7;
  color += (fract(sin(seed) * 43758.5453) - 0.5) * uGrain;
  fragColor = vec4(color, 1.0);
}

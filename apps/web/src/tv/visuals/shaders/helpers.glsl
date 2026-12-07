// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)
//
// Helpers every scene may use. In fragment shaders they come after
// fragment.glsl, so a plain `float` here is mediump there: arguments that
// may hold a clock or a texture coordinate are marked highp.

// Fractal noise, 0 to 1: four octaves of smooth noise, each about twice as
// fine as the last and turned, read in one go from `uFbm`. It repeats every
// 8 units.
float fbm(highp vec2 p) {
  return textureLod(uFbm, p / 8.0, 0.0).r;
}

// Two fractal noises at once, each 0 to 1: `fbm` and the same noise turned
// a quarter and moved (`uFbm`'s alpha), so they don't follow each other.
vec2 fbm2(highp vec2 p) {
  return textureLod(uFbm, p / 8.0, 0.0).ra;
}

// Light in the color `hue` (one at full strength), 0 to 1: near black,
// through its deep shade and the full color, to a pale, hot core. One hue
// throughout, so a scene shaded with it looks lit rather than painted.
vec3 glowIn(float x, vec3 hue) {
  vec3 color = mix(hue * 0.03, hue * 0.525, smoothstep(0.0, 0.45, x));
  color = mix(color, hue, smoothstep(0.35, 0.8, x));
  return mix(color, mix(hue, vec3(1.0), 0.3), smoothstep(0.8, 1.0, x));
}

// Light in the cover's strong color.
vec3 glow(float x) {
  return glowIn(x, uColorA);
}

float spectrum(highp float x) {
  return texture(uSpectrum, vec2(clamp(x, 0.0, 1.0), 0.5)).r;
}

// 0 to 1 from any number, the same every time. Worked in highp: in
// mediump the sine of a big number is noise of the wrong kind.
float hash11(highp float n) {
  highp float x = sin(n * 12.9898) * 43758.5453;
  return float(fract(x));
}

// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)
//
// Comes after common.glsl in every fragment shader. From here on a plain
// `float` is mediump, which small and integrated GPUs run faster than
// highp. See common.glsl for what has to stay highp.

precision mediump float;

in highp vec2 vUv;
layout(location = 0) out vec4 fragColor;

// Centered coordinates: y runs -0.5 to 0.5, x keeps the aspect.
highp vec2 centered() {
  return (gl_FragCoord.xy - 0.5 * uRes) / uRes.y;
}

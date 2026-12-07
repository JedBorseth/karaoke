// Bloom, on the way down: the picture at half the size, from five reads
// (the dual-filter blur), keeping only what is brighter than
// `uThreshold` on the first step (0 or less keeps everything).

precision highp float;

in vec2 vUv;
layout(location = 0) out vec4 fragColor;

uniform sampler2D uSource;
// One source pixel, in texture coordinates.
uniform vec2 uTexel;
uniform float uThreshold;

void main() {
  vec2 h = uTexel * 0.5;
  vec3 sum = texture(uSource, vUv).rgb * 4.0;
  sum += texture(uSource, vUv + vec2(-h.x, -h.y)).rgb;
  sum += texture(uSource, vUv + vec2(h.x, -h.y)).rgb;
  sum += texture(uSource, vUv + vec2(-h.x, h.y)).rgb;
  sum += texture(uSource, vUv + vec2(h.x, h.y)).rgb;
  vec3 color = sum / 8.0;
  if (uThreshold > 0.0) {
    float peak = max(color.r, max(color.g, color.b));
    // A soft knee, so the bloom eases in rather than switching on.
    float knee = clamp(peak - uThreshold + 0.25, 0.0, 0.5);
    float over = max(peak - uThreshold, knee * knee * 2.0);
    color *= over / max(peak, 1e-4);
  }
  fragColor = vec4(color, 1.0);
}

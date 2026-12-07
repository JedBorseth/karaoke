// A spark: a soft round dot, added onto the picture.

precision highp float;

in vec3 vColor;
in float vAlpha;
layout(location = 0) out vec4 fragColor;

void main() {
  float d = length(gl_PointCoord - 0.5);
  float glow = smoothstep(0.5, 0.0, d);
  fragColor = vec4(vColor * glow * glow * vAlpha, 1.0);
}

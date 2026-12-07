// Trails: the last picture, zoomed in a touch, turned a touch and dimmed,
// under the new one, so what moves leaves light behind it. The engine
// sets how long the trails last (`uKeep`) from how hard the song goes.

precision highp float;

in vec2 vUv;
layout(location = 0) out vec4 fragColor;

uniform sampler2D uScene;
uniform sampler2D uPrevious;
// How much of the last picture stays, 0 to below 1.
uniform float uKeep;
// How much it grows (above 1 zooms in) and turns (radians) each frame.
uniform float uZoom;
uniform float uTurn;
uniform float uAspect;

void main() {
  vec2 c = vUv - 0.5;
  c.x *= uAspect;
  float cs = cos(uTurn);
  float sn = sin(uTurn);
  c = mat2(cs, -sn, sn, cs) * c / uZoom;
  c.x /= uAspect;
  vec3 previous = texture(uPrevious, c + 0.5).rgb * uKeep;
  vec3 scene = texture(uScene, vUv).rgb;
  fragColor = vec4(max(scene, previous), 1.0);
}

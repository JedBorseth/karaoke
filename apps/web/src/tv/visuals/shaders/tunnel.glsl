// TUNNEL: flying down a tunnel of neon rings, toward a light at its end.
// The rings come at the speed of the song, broken into segments that turn
// with the bar; the kick flares them, the snare lights the rails along the
// walls, and the light ahead grows through a build and bursts on the drop.
// A chorus scene.

void main() {
  vec2 p = centered();
  // The way ahead sways with the bar.
  p += 0.05 * uEnergy * vec2(sin(uBar * TAU), 0.5 * cos(uBar * TAU));
  float r = max(length(p), 0.004);
  float a = atan(p.y, p.x);

  // How far down the tunnel this pixel looks, and the ring it sees.
  highp float depth = 0.32 / r + uDrive * 0.9;
  highp float ringId = floor(depth);
  float ringAt = float(fract(depth));
  // Each ring a thin line on screen however near: its distance in depth,
  // as far across the screen as that is here.
  float across = abs(ringAt - 0.5) * r * r / 0.32;
  float ring = exp(-pow(across / 0.004, 2.0)) + 0.25 * exp(-across / 0.02);

  // Segments round each ring, every other ring turned half a segment.
  float segments = 10.0 + 4.0 * floor(uSeed * 3.0);
  highp float round_ = a / TAU * segments + ringId * 0.5 + uBar * 0.5;
  float gap = abs(float(fract(round_)) - 0.5);
  float lit = smoothstep(0.04, 0.12, gap);
  // Some rings burn brighter than others.
  float bright = 0.35 + 0.65 * hash11(float(ringId) + floor(uSeed * 97.0));

  // Rails running down the walls, thin lines too.
  float rail = exp(-pow(abs(fract(a / TAU * segments) - 0.5) * 2.0 * r * TAU / segments / 0.003, 2.0)) * 0.7;

  // Far is dark; the nearest stretch fades so the rings fly past.
  float fog = smoothstep(0.02, 0.25, r) * (1.0 - 0.5 * smoothstep(0.5, 0.95, r));
  float level = ring * lit * bright * (0.6 + 1.2 * uKick + 2.0 * uImpact) + rail * (0.1 + 0.9 * uSnare);
  vec3 hue = mix(uColorA, uColorD, 0.5 + 0.5 * sin(float(ringId) * 0.7 + uBar * TAU));
  vec3 color = hue * level * fog * (0.5 + 0.7 * uEnergy);

  // The light at the end.
  float core = 0.012 / (r + 0.02);
  color += mix(uColorD, vec3(1.0), 0.35) * core * (0.2 + 1.4 * uTension + 1.2 * uImpact + 0.3 * uKick);
  fragColor = vec4(color, 1.0);
}

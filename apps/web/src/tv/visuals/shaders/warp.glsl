// WARP: stars streaking past as the song climbs. They stretch longer and
// come faster as a build tightens (`uTension`), while the light ahead
// swells, until the drop. A build scene.

void main() {
  vec2 p = centered();
  float r = length(p);
  float a = atan(p.y, p.x) / TAU + 0.5;
  vec3 color = vec3(0.0);
  for (int layer = 0; layer < 3; layer++) {
    float fl = float(layer);
    // Each star has a narrow slice of the circle to itself.
    float cells = 70.0 + fl * 45.0;
    float cell = floor(a * cells);
    float h = hash11(cell + fl * 131.0 + floor(uSeed * 1000.0));
    highp float run = h * 7.0 + uDrive * (0.12 + 0.08 * fl) * (0.6 + h);
    float pos = float(fract(run));
    // Out from the middle, faster the further they get.
    float at = pos * pos * 1.25;
    float length_ = 0.015 + (0.06 + 0.5 * uTension) * pos;
    float streak = smoothstep(at - length_, at, r) * (1.0 - smoothstep(at, at + 0.004, r));
    float across = abs(fract(a * cells) - 0.5);
    float thin = smoothstep(0.14, 0.0, across);
    color += mix(uColorA, uColorD, h) * streak * thin * pos * (0.8 + 2.2 * uTension + 0.6 * uKick);
  }
  // The light ahead.
  color += mix(uColorD, vec3(1.0), 0.4) * (0.012 / (r + 0.02)) * (0.25 + 2.4 * uTension + 0.6 * uImpact);
  fragColor = vec4(color, 1.0);
}

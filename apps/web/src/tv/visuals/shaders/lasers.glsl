// LASERS: a rig of beams fired up from the stage through haze. They sweep
// on their own, snap into a fan on each bar, thicken and burn on the
// snare, and the floor throbs with the kick. A chorus scene.

// A beam from `origin`, `angle` from straight up: bright on its line, a
// soft halo round it, fading as it goes.
float beam(vec2 p, vec2 origin, float angle, float width) {
  vec2 d = vec2(sin(angle), cos(angle));
  vec2 rel = p - origin;
  float along = dot(rel, d);
  if (along < 0.0) return 0.0;
  float across = abs(rel.x * d.y - rel.y * d.x);
  float w = width * (1.0 + along * 0.8);
  return (exp(-across * across / (w * w)) + 0.12 * exp(-across / (w * 10.0))) * exp(-along * 0.5);
}

void main() {
  vec2 p = centered();
  float halfWidth = 0.5 * uRes.x / uRes.y;
  // Kept highp: it grows all evening.
  highp float t = uDrive * 0.16 + uSeed * 9.0;
  // Into a fan at each bar's start, loosening through it.
  float fan = exp(-uBar * 3.0);
  vec3 color = vec3(0.0);
  for (int i = 0; i < 8; i++) {
    float fi = float(i);
    vec2 origin = vec2((fi / 7.0 - 0.5) * 1.6 * halfWidth, -0.56);
    float sweep = sin(float(t) * (0.6 + 0.11 * fi) + fi * 1.3) * (0.3 + 0.35 * uEnergy);
    float spread = (fi / 7.0 - 0.5) * 1.3;
    float angle = mix(sweep, spread, fan);
    float width = 0.003 + 0.005 * uSnare + 0.004 * uImpact;
    vec3 hue = mod(fi, 2.0) < 1.0 ? uColorA : uColorD;
    color += hue * beam(p, origin, angle, width) * (0.8 + 1.6 * uSnare + 1.5 * uImpact);
  }
  // The beams light the haze they pass through.
  float haze = fbm(p * 1.8 + vec2(0.0, -uDrive * 0.08) + uSeed * 4.0);
  color *= 0.45 + 0.9 * haze;
  // The floor, throbbing with the kick.
  color += mix(uColorA, uKeyColor, 0.3) * exp(-(p.y + 0.5) * 9.0) * (0.12 + 0.7 * uKick);
  fragColor = vec4(color * (0.45 + 0.75 * uEnergy), 1.0);
}

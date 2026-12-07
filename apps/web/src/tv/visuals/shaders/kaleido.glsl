// KALEIDOSCOPE: the song's cover, folded into a turning kaleidoscope that
// breathes with the kick, for the stretches where the band plays alone.
// Without a cover it folds the noise, lit in the cover's colors.

void main() {
  vec2 p = centered();
  float r = length(p);
  float segments = 6.0 + 2.0 * floor(uSeed * 3.0);
  float slice = TAU / segments;
  // Kept highp: it grows all evening.
  highp float turn = uDrive * 0.04;
  float a = mod(atan(p.y, p.x) + float(turn), slice);
  a = abs(a - 0.5 * slice);
  vec2 q = vec2(cos(a), sin(a)) * r;

  float zoom = 1.0 + 0.12 * uKick + 0.25 * uImpact;
  highp vec2 drift = 0.12 * vec2(sin(uDrive * 0.05), cos(uDrive * 0.037));
  highp vec2 uv = q * (1.25 / zoom) + vec2(0.25) + drift;
  // Mirror past the edges, so the cover never runs out.
  uv = abs(fract(uv * 0.5) * 2.0 - 1.0);

  vec3 picture = uHasCover > 0.5
    ? texture(uCover, vec2(uv)).rgb
    : glowIn(fbm(vec2(uv) * 5.0 + uDrive * 0.05), uColorA);
  // Lit like the rest of the show: dim in the quiet, bright on the hits.
  vec3 color = picture * (0.3 + 0.6 * uEnergy) * (0.85 + 0.5 * uKick + 0.6 * uImpact);
  // The seams between the slices glow.
  float seam = exp(-abs(a - 0.5 * slice) * r * 60.0);
  color += mix(uColorA, uColorD, 0.5) * seam * (0.15 + 0.6 * uSnare);
  // Dark in the middle, as through the tube.
  color *= smoothstep(0.0, 0.12, r) * 0.7 + 0.3;
  fragColor = vec4(color, 1.0);
}

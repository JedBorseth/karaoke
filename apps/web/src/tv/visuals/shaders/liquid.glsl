// LIQUID: light poured through dark water. The flow folds over on itself
// (noise bending noise, twice), and where it folds tight it runs in thin
// bright veins, in the cover's two colors. The bass pushes the flow, the
// kick lights the veins, and the harmony tints the deep. For verses,
// bridges and calm songs.

void main() {
  vec2 p = centered();
  // Kept highp: it grows all evening.
  highp float t = uDrive * 0.035 + uSeed * 17.0;
  vec2 q = fbm2(p * 1.2 + vec2(t * 0.3, -t * 0.2));
  vec2 r = fbm2(p * 1.5 + 3.0 * q + vec2(1.7 - t * 0.15, 9.2 + t * 0.12) + 0.35 * uBass);
  float f = fbm(p * 1.1 + 3.2 * r + uSeed * 5.0);

  // Broad glow where the flow gathers, veins where it folds.
  float folds = smoothstep(0.35, 0.95, f);
  highp float veinAt = f * 3.0 + t * 0.4;
  float vein = pow(1.0 - abs(2.0 * float(fract(veinAt)) - 1.0), 7.0);
  float level = 0.22 * folds + vein * (0.25 + 0.45 * uEnergy) * (0.7 + 0.9 * uKick + 0.5 * uImpact);

  vec3 hue = mix(uColorA, uColorD, smoothstep(0.25, 0.75, r.x));
  vec3 color = glowIn(clamp(level, 0.0, 1.0), hue);
  // The deep takes the harmony's color.
  color += uKeyColor * 0.07 * (1.0 - folds) * q.y;
  // Hot spots on the loudest hits, past white, for the bloom.
  color += hue * vein * vein * 1.2 * uImpact;
  fragColor = vec4(color, 1.0);
}

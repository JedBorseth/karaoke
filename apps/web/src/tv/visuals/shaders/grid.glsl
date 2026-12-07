// GRID: a neon floor racing toward the horizon under a striped sun, with
// mountains in silhouette and stars above. The sun bounces on the kick and
// swells on a drop, the floor's nearest lines flare with the kick and the
// whole grid with the snare. A chorus scene.

void main() {
  vec2 p = centered();
  float horizon = -0.03 + 0.012 * uKick;
  vec3 color = vec3(0.0);

  if (p.y > horizon) {
    // The sky: deep at the top, warm at the horizon, stars.
    float up = p.y - horizon;
    color += mix(uColorC * 0.35, uColorB * 0.06, smoothstep(0.0, 0.45, up));
    // A star in a few of the cells, a point in its middle.
    vec2 cell = floor(p * 70.0);
    float star = hash11(cell.x * 13.0 + cell.y * 71.0 + floor(uSeed * 50.0));
    float point = smoothstep(0.18, 0.0, length(fract(p * 70.0) - 0.5));
    color += vec3(0.5) * step(0.985, star) * point * smoothstep(0.05, 0.3, up) * (0.5 + 0.5 * uHat);

    // The sun, cut by stripes that scroll down it.
    vec2 s = p - vec2(0.0, horizon + 0.16);
    float radius = 0.19 + 0.012 * uKick + 0.03 * uImpact;
    float disc = smoothstep(radius, radius - 0.004, length(s));
    float height = (s.y + radius) / (2.0 * radius);
    highp float stripeAt = height * 11.0 + uDrive * 0.35;
    float stripes = step(float(fract(stripeAt)), 0.25 + height * 1.1);
    // Deep at its foot, hot at its crown; bright enough to bloom, not to burn out.
    vec3 sun = mix(uColorA * 0.75, mix(uColorD, vec3(1.0), 0.15), height) * (0.8 + 0.5 * uImpact);
    color = mix(color, sun, disc * stripes);
    color += mix(uColorA, uColorD, 0.5) * exp(-length(s) * 6.0) * (0.12 + 0.4 * uImpact + 0.15 * uTension);

    // Mountains in front of the sun.
    float ridge = 0.07 * fbm(vec2(p.x * 1.4 + uSeed * 9.0, 2.0)) + 0.05 * fbm(vec2(p.x * 4.0, 5.0 + uSeed));
    float mountain = smoothstep(ridge + 0.002, ridge, up);
    color = mix(color, uColorC * 0.05 + uColorA * 0.25 * smoothstep(ridge - 0.01, ridge, up), mountain);
  } else {
    // The floor: lines across and along, running toward us.
    float below = horizon - p.y;
    highp float z = 0.12 / below;
    highp vec2 g = vec2(p.x * z * 2.2, z * 1.6 + uDrive * 1.1);
    vec2 cell = abs(fract(g - 0.5) - 0.5) / max(fwidth(g), vec2(1e-4));
    float line = 1.0 - min(min(cell.x, cell.y), 1.0);
    float halo = exp(-min(cell.x, cell.y) * 0.25) * 0.35;
    float fog = exp(-float(z) * 0.22);
    // The nearest rows flare on the kick.
    float near = exp(-float(z) * 1.2);
    float level = (line + halo) * fog * (0.6 + 1.6 * uSnare + 3.0 * uKick * near + 1.5 * uImpact);
    color = mix(uColorD, uColorA, near) * level * (0.5 + 0.7 * uEnergy);
    // The sun's glow on the floor.
    color += uColorA * 0.25 * exp(-below * 14.0) * exp(-abs(p.x) * 3.0);
  }
  fragColor = vec4(color, 1.0);
}

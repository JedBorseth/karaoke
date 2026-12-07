// Sparks: up to `BURSTS` bursts of `PER_BURST` sparks each, thrown out from
// the middle of the screen, slowed by the air, falling a little and
// burning out. Nothing is kept between frames: each spark's path comes
// from its number and its burst's age, so a burst is drawn the same
// however the song is seeked.

precision highp float;

const int PER_BURST = 700;

// Each burst: seconds since it went off, how big (0 to 1), its seed, 1 if it is live.
uniform vec4 uBursts[4];
uniform vec2 uRes;
// Pixels a spark's size counts for, for the picture's height.
uniform float uPointScale;
uniform vec3 uColorA;
uniform vec3 uColorD;

out vec3 vColor;
out float vAlpha;

float hash(float n) {
  return fract(sin(n * 12.9898) * 43758.5453);
}

void main() {
  int b = gl_VertexID / PER_BURST;
  int i = gl_VertexID - b * PER_BURST;
  vec4 burst = uBursts[b];
  float age = burst.x;
  float n = float(i) + burst.z * 1000.0 + float(b) * 7.0;
  float angle = hash(n * 1.31) * 6.2831853;
  float speed = (0.25 + 1.3 * pow(hash(n * 2.17), 2.0)) * (0.5 + 0.7 * burst.y);
  // Air drag: the distance gone at `age` with speed falling by e every 1/k s.
  float k = 1.8;
  float gone = speed / k * (1.0 - exp(-k * age));
  vec2 at = vec2(cos(angle), sin(angle)) * gone;
  at.y -= 0.06 * age * age;
  float lifetime = 1.0 + 1.5 * hash(n * 3.7);
  float life = 1.0 - smoothstep(0.0, lifetime, age);
  vAlpha = life * burst.y * burst.w;
  vColor = mix(uColorA, uColorD, hash(n * 5.3)) * 2.2 + 0.5;
  gl_Position = burst.w > 0.5 ? vec4(at.x * 2.0 * uRes.y / uRes.x, at.y * 2.0, 0.0, 1.0) : vec4(2.0, 2.0, 0.0, 1.0);
  gl_PointSize = (1.5 + 4.5 * hash(n * 7.1)) * uPointScale * (0.4 + 0.6 * life);
}

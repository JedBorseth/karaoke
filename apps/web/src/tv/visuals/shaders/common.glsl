// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)
//
// Shared by every shader. The engine puts `#version 300 es` before this
// file, then `fragment.glsl` for fragment shaders, then `helpers.glsl`, then
// the scene itself. GLSL ES 3.00 (WebGL 2).
//
// The music app's TV feeds its scenes dozens of values from its own music
// analysis; this is the part of that contract the karaoke TV's scenes use.
// Until the TV listens to the backing track, `engine.ts` drives the music
// values with a slow, calm wander.
//
// Every uniform is highp: clocks like `uDrive` grow all evening, and in
// mediump a clock at 1000 seconds only counts half seconds. Anything that
// grows with time, or becomes a texture coordinate, is kept in a `highp`
// variable.

precision highp float;
precision mediump sampler2D;

// The picture being drawn, in pixels.
uniform vec2 uRes;
// A clock that runs faster when the music is busier.
uniform float uDrive;
// Different for each song, so a scene never looks the same twice.
uniform float uSeed;
// How loud this part of the song is, 0 to 1.
uniform float uEnergy;
// How hard the beat hits the picture, 0 to 1.
uniform float uHit;
// The bass, mids, treble and overall level, each 0 to 1.
uniform vec4 uBands;
// The hi-hat, 1 on each hit and falling away.
uniform float uHat;
// How clearly a lead melody stands out, its height, and the bass, each 0 to 1.
uniform float uLead;
uniform float uMelody;
uniform float uBass;
// The cover's strong color: full strength, a little deeper, and deep.
uniform vec3 uColorA;
uniform vec3 uColorB;
uniform vec3 uColorC;
// The cover's second color, at full strength (palette.ts).
uniform vec3 uColorD;

uniform sampler2D uSpectrum; // live bands, low to high, across x
// Fractal noise, worked out ahead (`noise.ts`): r is the value, g and b its
// slope across and up, a a second value. It repeats every 8 units; see `fbm`.
uniform sampler2D uFbm;

const float PI = 3.14159265;
const float TAU = 6.28318531;

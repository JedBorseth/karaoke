import type { MicId } from "../../audio/MicSettings.ts"

/** Each mic's color, on its saber (or comet), its trail and its score. */
export const micColors: Readonly<Record<MicId, string>> = { mic1: "#38bdf8", mic2: "#ff4fa3" }

/** Each line rating's color, as it pops in on the HUD (and off the flat stage's gate). */
export const ratingColors: Readonly<Record<string, string>> = {
  "Perfect!": "#ffd60a",
  Great: "#34d399",
  Good: "#7dd3fc",
  "Keep going": "#e5e5e5"
}

/** A score as the TV shows it: "8,450". */
export const formatScore = (score: number): string => Math.round(score).toLocaleString("en-US")

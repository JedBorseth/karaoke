import type { Song } from "@karaoke/api"

/** The artist credit line shown under a song's title. */
export const songByline = (song: Song): string => song.artists.map((artist) => artist.name).join(", ")

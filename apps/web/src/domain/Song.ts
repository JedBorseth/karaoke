import type { Song } from "@karaoke/api"

/** The artist credit line shown under a song's title. */
export const songByline = (song: Song): string => song.artists.map((artist) => artist.name).join(", ")

/**
 * A song's cover as a box's background (with `bg-cover`), not an `<img>`: a
 * cover that can't be fetched leaves a plain box, not a broken image.
 */
export const coverStyle = (artworkUrl: string) => ({ backgroundImage: `url(${JSON.stringify(artworkUrl)})` })

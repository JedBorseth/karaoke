import type { Song } from "@karaoke/api"

/**
 * The line under a song's title. The `Song` schema is still settling (one
 * `artist` today, a list of `artists` soon), so views read it through here.
 */
export const songByline = (song: Song): string => {
  const fields = song as unknown as {
    readonly artist?: unknown
    readonly artists?: ReadonlyArray<unknown>
  }
  if (Array.isArray(fields.artists)) {
    return fields.artists
      .map((artist) =>
        typeof artist === "string"
          ? artist
          : typeof artist === "object" && artist !== null && "name" in artist
            ? String(artist.name)
            : ""
      )
      .filter((name) => name !== "")
      .join(", ")
  }
  return typeof fields.artist === "string" ? fields.artist : ""
}

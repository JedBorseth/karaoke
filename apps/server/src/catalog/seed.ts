import { Song, SongId } from "@karaoke/api"

/**
 * Default seed catalog for empty search results, local memory mode
 * (`KARAOKE_CATALOG=memory`), and tests. Video IDs are real YouTube IDs.
 *
 * Each is the song's audio track (YouTube Music's "song", the album audio),
 * never its music video: the phone lists these before anything is typed,
 * and a music video's intro and outro make it longer than the timed lyrics
 * LRCLIB keeps, so it would play without them.
 */
export const SEED_SONGS: ReadonlyArray<Song> = [
  new Song({
    videoId: SongId.make("BSTsnWoslP4"),
    title: "Bohemian Rhapsody",
    artists: [{ name: "Queen", id: "UCEPMVbUzImPl4p8k4LkGevA" }],
    album: { name: "A Night At The Opera", id: "MPREb_eEpQf8QskKl" },
    durationSeconds: 355
  }),
  new Song({
    videoId: SongId.make("mM3Vmn4pdog"),
    title: "Don't Stop Believin' (2022 Remaster)",
    artists: [{ name: "Journey", id: "UCPKnuPciHDB8qw-wyBVQo9A" }],
    album: { name: "Escape (2022 Remaster)", id: "MPREb_LCHjpmI2ufT" },
    durationSeconds: 250
  }),
  new Song({
    videoId: SongId.make("YBdyc1WDlBQ"),
    title: "Livin' On A Prayer",
    artists: [{ name: "Bon Jovi", id: "UCCL-yoaPLR-7bxZM1xlcQcQ" }],
    album: { name: "Slippery When Wet", id: "MPREb_KgItJW84OxC" },
    durationSeconds: 250
  }),
  new Song({
    videoId: SongId.make("QAo_Ycocl1E"),
    title: "Africa",
    artists: [{ name: "Toto", id: "UCewH1MBbYlEZMWx3ZUNywyg" }],
    album: { name: "Toto IV", id: "MPREb_dL9I6V1S1Ta" },
    durationSeconds: 296
  }),
  new Song({
    videoId: SongId.make("J7p4bzqLvCw"),
    title: "Blinding Lights",
    artists: [{ name: "The Weeknd", id: "UClYV6hHlupm_S_ObS1W-DYw" }],
    album: { name: "Blinding Lights", id: "MPREb_4U7yfKKFZLv" },
    durationSeconds: 202
  })
]

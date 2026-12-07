// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { describe, expect, test } from "@effect/vitest"
import { type ArtistCredit, Song, SongId } from "@karaoke/api"
import { Option } from "effect"
import { YTNodes } from "youtubei.js"
import {
  asksForVersion,
  audioTrackFor,
  audioTrackQuery,
  cleanVideoTitle,
  filterSome,
  isManySongs,
  isNotFound,
  isSongForQuery,
  isVersion,
  musicVideoIds,
  rankSongsForQuery,
  searchNamesArtist,
  secondsFromClock,
  songFromListItem,
  songFromPlaylistPanelVideo,
  suggestionsFrom,
  toArtwork,
  toArtworkUrl,
  topCardSong,
  topSongCardFrom
} from "../src/catalog/index.ts"

const thumbnail = (url: string, size: number) => ({
  url,
  width: size,
  height: size
})

const makeSong = (
  videoId: string,
  title: string,
  artists: ReadonlyArray<ArtistCredit>,
  options?: {
    readonly album?: { readonly name: string; readonly id?: string }
    readonly durationSeconds?: number
    readonly artworkUrl?: string
  }
): Song =>
  new Song({
    videoId: SongId.make(videoId),
    title,
    artists,
    ...(options?.album ? { album: options.album } : {}),
    ...(options?.durationSeconds !== undefined ? { durationSeconds: options.durationSeconds } : {}),
    ...(options?.artworkUrl !== undefined ? { artworkUrl: options.artworkUrl } : {})
  })

const browseTo = (browseId: string, pageType: string) => ({
  browseEndpoint: {
    browseId,
    browseEndpointContextSupportedConfigs: {
      browseEndpointContextMusicConfig: { pageType }
    }
  }
})

const watch = (videoId: string, musicVideoType?: string) => ({
  watchEndpoint: {
    videoId,
    ...(musicVideoType
      ? {
          watchEndpointMusicSupportedConfigs: {
            watchEndpointMusicConfig: { musicVideoType }
          }
        }
      : {})
  }
})

const SEPARATOR = { text: " • " }

const artistRun = (name: string, id: string) => ({
  text: name,
  navigationEndpoint: browseTo(id, "MUSIC_PAGE_TYPE_ARTIST")
})

const column = (runs: ReadonlyArray<object>) => ({
  musicResponsiveListItemFlexColumnRenderer: { text: { runs } }
})

const card = (title: string, endpoint: object, subtitleRuns: ReadonlyArray<object>) =>
  new YTNodes.MusicCardShelf({
    title: { runs: [{ text: title, navigationEndpoint: endpoint }] },
    subtitle: { runs: subtitleRuns },
    onTap: endpoint,
    thumbnail: {
      musicThumbnailRenderer: {
        thumbnail: {
          thumbnails: [
            {
              url: "https://lh3.googleusercontent.com/a=w120-h120-l90-rj",
              width: 120,
              height: 120
            }
          ]
        }
      }
    }
  })

describe("toArtwork and toArtworkUrl", () => {
  test("sorts sizes smallest first and adds a large Google variant", () => {
    const artwork = toArtwork([
      thumbnail("https://lh3.googleusercontent.com/abc=w120-h120-l90-rj", 120),
      thumbnail("https://lh3.googleusercontent.com/abc=w60-h60-l90-rj", 60)
    ])

    expect(artwork.map(({ width }) => width)).toEqual([60, 120, 544])
    expect(artwork.at(-1)?.url).toBe("https://lh3.googleusercontent.com/abc=w544-h544-l90-rj")
    expect(
      toArtworkUrl([
        thumbnail("https://lh3.googleusercontent.com/abc=w120-h120-l90-rj", 120),
        thumbnail("https://lh3.googleusercontent.com/abc=w60-h60-l90-rj", 60)
      ])
    ).toBe("https://lh3.googleusercontent.com/abc=w544-h544-l90-rj")
  })

  test("leaves fixed-size video thumbnails alone", () => {
    const artwork = toArtwork([
      {
        url: "https://i.ytimg.com/vi/x/hqdefault.jpg",
        width: 480,
        height: 360
      }
    ])

    expect(artwork).toHaveLength(1)
  })

  test("makes protocol-relative URLs absolute", () => {
    const artwork = toArtwork([thumbnail("//yt3.ggpht.com/photo.jpg", 900)])
    expect(artwork[0]?.url).toBe("https://yt3.ggpht.com/photo.jpg")
  })

  test("treats missing thumbnails as no artwork", () => {
    expect(toArtwork(undefined)).toEqual([])
    expect(toArtworkUrl(undefined)).toBeUndefined()
  })
})

describe("filterSome", () => {
  test("keeps only the present results", () => {
    expect(filterSome([1, 2, 3, 4], (value) => (value % 2 === 0 ? Option.some(value * 10) : Option.none()))).toEqual([
      20, 40
    ])
  })
})

describe("secondsFromClock", () => {
  test("reads minutes and hours", () => {
    expect(secondsFromClock("3:57")).toEqual(Option.some(237))
    expect(secondsFromClock("1:02:03")).toEqual(Option.some(3723))
    expect(secondsFromClock("1.6B views")).toEqual(Option.none())
  })
})

describe("songFromListItem", () => {
  test("reads song metadata including album from flex columns and upgraded artwork", () => {
    const item = new YTNodes.MusicResponsiveListItem({
      playlistItemData: { videoId: "crush123456" },
      flexColumns: [
        column([{ text: "Instant Crush", navigationEndpoint: watch("crush123456", "MUSIC_VIDEO_TYPE_ATV") }]),
        column([artistRun("Daft Punk", "UCdp")]),
        column([{ text: "1.2B plays" }]),
        column([{ text: "Random Access Memories", navigationEndpoint: browseTo("MPREb_ram", "MUSIC_PAGE_TYPE_ALBUM") }])
      ],
      thumbnail: {
        musicThumbnailRenderer: {
          thumbnail: {
            thumbnails: [
              {
                url: "https://lh3.googleusercontent.com/ram=w120-h120-l90-rj",
                width: 120,
                height: 120
              }
            ]
          }
        }
      }
    })

    const song = Option.getOrThrow(songFromListItem(item))
    expect(song.videoId).toBe("crush123456")
    expect(song.title).toBe("Instant Crush")
    expect(song.artists).toEqual([{ name: "Daft Punk", id: "UCdp" }])
    expect(song.album).toEqual({ name: "Random Access Memories", id: "MPREb_ram" })
    expect(song.artworkUrl).toBe("https://lh3.googleusercontent.com/ram=w544-h544-l90-rj")
  })

  test("rejects rows with invalid video IDs", () => {
    const item = new YTNodes.MusicResponsiveListItem({
      playlistItemData: { videoId: "bad" },
      flexColumns: [column([{ text: "Too Short" }])]
    })

    expect(Option.isNone(songFromListItem(item))).toBe(true)
  })
})

describe("songFromPlaylistPanelVideo", () => {
  const panelVideo = (bylineRuns: ReadonlyArray<object>, shortByline: string) =>
    new YTNodes.PlaylistPanelVideo({
      title: { runs: [{ text: "Instant Crush" }] },
      videoId: "bkx54KWeP9A",
      lengthText: { runs: [{ text: "2:48" }] },
      shortBylineText: { runs: [{ text: shortByline }] },
      longBylineText: { runs: bylineRuns },
      thumbnail: { thumbnails: [] },
      navigationEndpoint: {}
    })

  const albumRun = {
    text: "Instant Crush",
    navigationEndpoint: browseTo("MPREb_C3ULAN2cvXy", "MUSIC_PAGE_TYPE_ALBUM")
  }

  test("keeps an artist with no artist page, named only in the byline", () => {
    const song = Option.getOrThrow(
      songFromPlaylistPanelVideo(
        panelVideo([{ text: "Ruben Dunn" }, SEPARATOR, albumRun, SEPARATOR, { text: "2022" }], "Ruben Dunn")
      )
    )

    expect(song.artists).toEqual([{ name: "Ruben Dunn" }])
    expect(song.album).toEqual({ id: "MPREb_C3ULAN2cvXy", name: "Instant Crush" })
    expect(song.durationSeconds).toBe(168)
  })

  test("links the artists that have a page", () => {
    const song = Option.getOrThrow(
      songFromPlaylistPanelVideo(
        panelVideo(
          [
            artistRun("Daft Punk", "UCdp"),
            { text: " & " },
            artistRun("Julian Casablancas", "UCjc"),
            SEPARATOR,
            albumRun
          ],
          "Daft Punk & Julian Casablancas"
        )
      )
    )

    expect(song.artists).toEqual([
      { id: "UCdp", name: "Daft Punk" },
      { id: "UCjc", name: "Julian Casablancas" }
    ])
  })
})

describe("topSongCardFrom and topCardSong", () => {
  test("reads a video card as a song with cleaned title and length", () => {
    const parsed = Option.getOrThrow(
      topSongCardFrom(
        card("Radiohead - Creep (Official Video)", watch("XFkzRNyygfk", "MUSIC_VIDEO_TYPE_OMV"), [
          { text: "Video" },
          SEPARATOR,
          artistRun("Radiohead", "UC2"),
          SEPARATOR,
          { text: "1.6B views" },
          SEPARATOR,
          { text: "3:57" }
        ])
      )
    )

    expect(parsed.isUpload).toBe(false)
    expect(parsed.isMusicVideo).toBe(true)
    expect(parsed.song.videoId).toBe("XFkzRNyygfk")
    expect(parsed.song.title).toBe("Creep")
    expect(parsed.song.artists).toEqual([{ id: "UC2", name: "Radiohead" }])
    expect(parsed.song.durationSeconds).toBe(237)
  })

  test("ignores artist and album cards", () => {
    const artistCard = card("Daft Punk", browseTo("UC1", "MUSIC_PAGE_TYPE_ARTIST"), [
      { text: "Artist" },
      SEPARATOR,
      { text: "66.1M monthly audience" }
    ])
    expect(Option.isNone(topSongCardFrom(artistCard))).toBe(true)
  })

  test("drops UGC uploads and karaoke cards from topCardSong", () => {
    const ugc = Option.getOrThrow(
      topSongCardFrom(
        card("Creep", watch("XFkzRNyygfk", "MUSIC_VIDEO_TYPE_UGC"), [
          { text: "Video" },
          SEPARATOR,
          { text: "Some Uploader" },
          SEPARATOR,
          { text: "3:57" }
        ])
      )
    )
    expect(Option.isNone(topCardSong("creep", ugc))).toBe(true)

    const karaoke = Option.getOrThrow(
      topSongCardFrom(
        card("Creep (Karaoke Version)", watch("k4r40k31234", "MUSIC_VIDEO_TYPE_ATV"), [
          { text: "Song" },
          SEPARATOR,
          { text: "Sing King" },
          SEPARATOR,
          { text: "3:57" }
        ])
      )
    )
    expect(Option.isNone(topCardSong("creep", karaoke))).toBe(true)
    expect(Option.isSome(topCardSong("creep karaoke", karaoke))).toBe(true)
  })
})

const taylorSwift: ArtistCredit = {
  id: "UCPC0L1d253x-KuMNwa05TpA",
  name: "Taylor Swift"
}

const searchedSong = (videoId: string, title: string, artists: ReadonlyArray<ArtistCredit>): Song =>
  makeSong(videoId, title, artists, {
    album: { id: "MPREb_mid", name: "Midnights" },
    durationSeconds: 201
  })

describe("audioTrackFor", () => {
  const karaoke = searchedSong("k4r40k31", "Anti-Hero (Karaoke Version)", [{ id: "UCkaraoke", name: "Sing King" }])
  const song = searchedSong("3YgtjHZyCIQ", "Anti-Hero", [taylorSwift])

  test("finds the song a music video is of, by title and artist", () => {
    const video = searchedSong("b1kbLwvqugk", "Anti-Hero (Official Music Video)", [taylorSwift])
    expect(audioTrackFor(video, [karaoke, song])).toEqual(Option.some(song))
  })

  test("reads past the artist in front of the title", () => {
    const video = searchedSong("v1d30123", "Taylor Swift - Anti-Hero [Official Video]", [taylorSwift])
    expect(audioTrackFor(video, [song])).toEqual(Option.some(song))
  })

  test("keeps a version that is part of the title apart", () => {
    const video = searchedSong("v1d30123", "Anti-Hero (feat. Bleachers)", [taylorSwift])
    expect(Option.isNone(audioTrackFor(video, [song]))).toBe(true)
  })

  test("leaves a song by someone else alone", () => {
    const cover = searchedSong("c0v3r123", "Anti-Hero", [{ id: "UCcover", name: "Some Band" }])
    const video = searchedSong("v1d30123", "Anti-Hero (Official Video)", [taylorSwift])
    expect(audioTrackFor(video, [cover])).toEqual(Option.none())
  })

  test("reads past a video bracket YouTube cut short", () => {
    const jid: ArtistCredit = { id: "UCjid", name: "JID" }
    const video = searchedSong("v1d30123", "Surround Sound [Official Music ... (feat. 21 Savage & Baby Tate)", [jid])
    const track = searchedSong("s0ng1234", "Surround Sound (feat. 21 Savage & Baby Tate)", [jid])
    expect(audioTrackFor(video, [track])).toEqual(Option.some(track))
  })

  test("matches an artist credited through another page by name", () => {
    const video = searchedSong("v1d30123", "Anti-Hero (Official Video)", [{ id: "UCvevo", name: "Taylor Swift" }])
    expect(audioTrackFor(video, [song])).toEqual(Option.some(song))
  })

  test("matches a video with no artist page on its title alone", () => {
    const video = searchedSong("v1d30123", "Anti-Hero (Lyrics)", [{ name: "Lyric Vibes" }])
    expect(audioTrackFor(video, [song])).toEqual(Option.some(song))
  })

  // The music video the phone used to list for "Bohemian Rhapsody": YouTube
  // titles it "(Digital Remaster)" and it runs 360 s; the album track runs 355 s.
  const queen: ArtistCredit = { id: "UCEPMVbUzImPl4p8k4LkGevA", name: "Queen" }
  const rhapsody = makeSong("BSTsnWoslP4", "Bohemian Rhapsody", [queen], {
    album: { id: "MPREb_eEpQf8QskKl", name: "A Night At The Opera" },
    durationSeconds: 355
  })
  const liveAid = makeSong("l1v3a1d0001", "Bohemian Rhapsody (Live Aid)", [queen], { durationSeconds: 150 })

  test("reads past a remaster label to the album track", () => {
    const video = makeSong("fJ9rUzIMcZQ", "Bohemian Rhapsody (Digital Remaster)", [queen], { durationSeconds: 360 })
    expect(audioTrackFor(video, [liveAid, rhapsody])).toEqual(Option.some(rhapsody))
    const tail = makeSong("v1d30123", "Bohemian Rhapsody - Remastered 2011", [queen], { durationSeconds: 360 })
    expect(audioTrackFor(tail, [rhapsody])).toEqual(Option.some(rhapsody))
  })

  test("prefers the track with the very same title to one that only matches without its remaster label", () => {
    const remaster = makeSong("r3m4st3r001", "Bohemian Rhapsody (2011 Remaster)", [queen], { durationSeconds: 354 })
    const video = makeSong("fJ9rUzIMcZQ", "Bohemian Rhapsody (2011 Remaster)", [queen], { durationSeconds: 360 })
    expect(audioTrackFor(video, [rhapsody, remaster])).toEqual(Option.some(remaster))
  })

  test("never swaps a live video for the studio track", () => {
    const video = makeSong("v1d30123", "Bohemian Rhapsody (Live Aid 1985)", [queen], { durationSeconds: 400 })
    expect(audioTrackFor(video, [rhapsody])).toEqual(Option.none())
    const liveRemaster = makeSong("v1d30124", "Bohemian Rhapsody (Live / Remastered)", [queen], {
      durationSeconds: 400
    })
    expect(audioTrackFor(liveRemaster, [rhapsody])).toEqual(Option.none())
  })
})

describe("cleanVideoTitle", () => {
  const by = (...names: ReadonlyArray<string>): ReadonlyArray<ArtistCredit> => names.map((name) => ({ name }))

  test.each([
    ["Reptilia (Official HD Video)", by("The Strokes"), "Reptilia"],
    ["Location (Official Video)", by("Khalid"), "Location"],
    ["Pixies - Where Is My Mind? (Official Lyric Video)", by("Pixies"), "Where Is My Mind?"],
    ["HOTEL UGLY - SHUT UP MY MOMS CALLING (Official Music Video)", by("Hotel Ugly"), "SHUT UP MY MOMS CALLING"],
    ["Radiohead - Weird Fishes -  by Tobias Stretch", by("Radiohead"), "Weird Fishes"],
    ["Geese - Taxes (Official Music Video)", by("Geese"), "Taxes"],
    ["Mk.gee - I Want (Official Audio)", by("Mk.gee"), "I Want"],
    ["Selfless (Official Audio)", by("The Strokes"), "Selfless"],
    ["1979 (Official Music Video)", by("The Smashing Pumpkins"), "1979"],
    ["Galaxy [Official Audio]", by("JID"), "Galaxy"],
    ["Midnight City (Visualizer)", by("M83"), "Midnight City"],
    ["Motion Sickness (Lyric Video)", by("Phoebe Bridgers"), "Motion Sickness"],
    ["Creep [HD]", by("Radiohead"), "Creep"],
    ["Stars (Audio) (feat. Yasiin Bey)", by("JID"), "Stars (feat. Yasiin Bey)"],
    [
      "Surround Sound [Official Music ... (feat. 21 Savage & Baby Tate)",
      by("JID"),
      "Surround Sound (feat. 21 Savage & Baby Tate)"
    ],
    ["AC/DC - Thunderstruck (Official Video)", by("AC/DC"), "Thunderstruck"],
    ["Daft Punk ft. Pharrell Williams - Get Lucky (Official Audio)", by("Daft Punk", "Pharrell Williams"), "Get Lucky"],
    ["Tyler, The Creator - EARFQUAKE (Official Video)", by("Tyler, The Creator"), "EARFQUAKE"],
    ["Bad Guy – Billie Eilish", by("Billie Eilish"), "Bad Guy"],
    ["Blinding Lights | Official Music Video", by("The Weeknd"), "Blinding Lights"]
  ])("cleans %p", (title, artists, expected) => {
    expect(cleanVideoTitle(title, artists)).toBe(expected)
  })

  test.each([
    ["Hold On - Remastered", by("Alabama Shakes")],
    ["Hold On - Remastered 2011", by("The Beatles")],
    ["Song 2 (feat. X)", by("Blur")],
    ["Live at Wembley", by("Queen")],
    ["Bohemian Rhapsody (Live Aid 1985)", by("Queen")],
    ["Get Lucky (Official Remix)", by("Daft Punk")],
    ["Paranoid Android (Live Audio)", by("Radiohead")],
    ["Wish You Were Here (4K Remaster)", by("Pink Floyd")],
    ["Blinding Lights (8D Audio)", by("8D Labs")],
    ["Video Killed the Radio Star", by("The Buggles")],
    ["Stand by Me", by("Ben E. King")],
    ["Where Is My Mind?", by("Pixies")],
    ["Pixies", by("Pixies")]
  ])("leaves %p alone", (title, artists) => {
    expect(cleanVideoTitle(title, artists)).toBe(title)
  })

  test("keeps a title that is all video words", () => {
    expect(cleanVideoTitle("(Official Video)", by("Someone"))).toBe("(Official Video)")
  })

  test("collapses doubled spaces", () => {
    expect(cleanVideoTitle("Weird  Fishes  (Official Video)", by("X"))).toBe("Weird Fishes")
  })
})

describe("audioTrackQuery", () => {
  test("searches the first artist and the title without brackets", () => {
    expect(
      audioTrackQuery(searchedSong("v1d30123", "Taylor Swift - Anti-Hero (Official Music Video)", [taylorSwift]))
    ).toBe("Taylor Swift Anti-Hero")
    expect(
      audioTrackQuery(searchedSong("v1d30123", "Surround Sound [Official Music ... (feat. X)", [{ name: "JID" }]))
    ).toBe("JID Surround Sound")
  })

  test("keeps a title that is all brackets", () => {
    expect(audioTrackQuery(searchedSong("v1d30123", "[untitled]", []))).toBe("[untitled]")
  })
})

describe("musicVideoIds", () => {
  const watchRun = (videoId: string, musicVideoType: string) => ({
    text: videoId,
    navigationEndpoint: watch(videoId, musicVideoType)
  })

  const row = (videoId: string, musicVideoType: string) =>
    new YTNodes.MusicResponsiveListItem({
      playlistItemData: { videoId },
      flexColumns: [column([watchRun(videoId, musicVideoType)]), column([{ text: "An Artist" }])]
    })

  const queued = (videoId: string, musicVideoType: string) =>
    new YTNodes.PlaylistPanelVideo({
      title: { runs: [{ text: videoId }] },
      videoId,
      lengthText: { runs: [{ text: "3:00" }] },
      shortBylineText: { runs: [] },
      longBylineText: { runs: [] },
      thumbnail: { thumbnails: [] },
      navigationEndpoint: watch(videoId, musicVideoType)
    })

  test("finds the official and uploaded videos among rows and a queue", () => {
    expect(
      musicVideoIds([
        row("song1234", "MUSIC_VIDEO_TYPE_ATV"),
        row("official1", "MUSIC_VIDEO_TYPE_OMV"),
        queued("queued123", "MUSIC_VIDEO_TYPE_ATV"),
        queued("upload123", "MUSIC_VIDEO_TYPE_UGC"),
        queued("podcast12", "MUSIC_VIDEO_TYPE_PODCAST_EPISODE")
      ])
    ).toEqual(new Set(["official1", "upload123"]))
  })
})

describe("karaoke version filter (isVersion, asksForVersion, isSongForQuery)", () => {
  test.each([
    "Bohemian Rhapsody (Karaoke Version)",
    "Bohemian Rhapsody (Backing Track)",
    "Bohemian Rhapsody (Backing Tracks)",
    "Bohemian Rhapsody (Minus One)",
    "Bohemian Rhapsody (Playback)",
    "Bohemian Rhapsody (No Vocals)",
    "Bohemian Rhapsody (Vocals Only)",
    "Bohemian Rhapsody (Acapella)",
    "Bohemian Rhapsody (A Cappella)",
    "Bohemian Rhapsody (Piano Version)",
    "Bohemian Rhapsody (Lyrics)",
    "Blinding Lights (Slowed + Reverb)",
    "Blinding Lights (Sped Up)",
    "Blinding Lights (8D Audio)",
    "Blinding Lights (Nightcore)",
    "Blinding Lights (Instrumental)",
    "Blinding Lights (Nero Remix)",
    "Blinding Lights (Cover)",
    "Blinding Lights (Tribute to The Weeknd)",
    "Blinding Lights (Originally Performed by The Weeknd)",
    "Blinding Lights (In the Style of The Weeknd)",
    "Blinding Lights (Made Famous by The Weeknd)"
  ])("flags %p as a version and drops it on a normal search", (title) => {
    const song = makeSong("ver123456", title, [{ name: "Karaoke Studio" }])
    expect(isVersion(song)).toBe(true)
    expect(isSongForQuery("bohemian rhapsody")(song)).toBe(false)
  })

  test("flags songs on karaoke or cover albums", () => {
    const coverAlbum = makeSong("cov123456", "Blinding Lights", [{ name: "Leo" }], {
      album: { name: "Leo Metal Covers Volume 28" }
    })
    const backingAlbum = makeSong("bak123456", "Bohemian Rhapsody", [{ name: "ProSource" }], {
      album: { name: "Classic Rock Backing Tracks" }
    })

    expect(isVersion(coverAlbum)).toBe(true)
    expect(isVersion(backingAlbum)).toBe(true)
    expect(isSongForQuery("blinding lights")(coverAlbum)).toBe(false)
    expect(isSongForQuery("bohemian rhapsody")(backingAlbum)).toBe(false)
  })

  test("keeps (Taylor's Version) and (Single Version) exceptions", () => {
    const taylorsAscii = makeSong("tv1234567", "Love Story (Taylor's Version)", [taylorSwift], {
      album: { name: "Fearless (Taylor's Version)" }
    })
    const taylorsCurly = makeSong("tv2234567", "Love Story (Taylor’s Version)", [taylorSwift], {
      album: { name: "Fearless (Taylor’s Version)" }
    })
    const singleVersion = makeSong("sv1234567", "Bohemian Rhapsody (Single Version)", [{ name: "Queen" }])

    expect(isVersion(taylorsAscii)).toBe(false)
    expect(isVersion(taylorsCurly)).toBe(false)
    expect(isVersion(singleVersion)).toBe(false)
    expect(isSongForQuery("love story")(taylorsAscii)).toBe(true)
    expect(isSongForQuery("love story")(taylorsCurly)).toBe(true)
    expect(isSongForQuery("bohemian rhapsody")(singleVersion)).toBe(true)
  })

  test("allows versions through when the query explicitly asks for them", () => {
    const piano = makeSong("pno123456", "Bohemian Rhapsody (Piano Version)", [{ name: "Pianist" }])
    const acapella = makeSong("acp123456", "Bohemian Rhapsody (A Cappella)", [{ name: "Choir" }])
    const backing = makeSong("bck123456", "Bohemian Rhapsody (Backing Track)", [{ name: "Band" }])

    expect(asksForVersion("bohemian rhapsody")).toBe(false)
    expect(asksForVersion("bohemian rhapsody piano version")).toBe(true)
    expect(asksForVersion("bohemian rhapsody a cappella")).toBe(true)
    expect(asksForVersion("bohemian rhapsody backing track")).toBe(true)
    expect(isSongForQuery("bohemian rhapsody piano version")(piano)).toBe(true)
    expect(isSongForQuery("bohemian rhapsody a cappella")(acapella)).toBe(true)
    expect(isSongForQuery("bohemian rhapsody backing track")(backing)).toBe(true)
  })

  test("drops full albums and tracks over 15 minutes unless asked for", () => {
    const fullAlbum = makeSong("alb123456", "A Night at the Opera (Full Album)", [{ name: "Queen" }], {
      durationSeconds: 2580
    })
    const longSong = makeSong("dope12345", "Dopesmoker", [{ name: "Sleep" }], { durationSeconds: 3810 })

    expect(isManySongs(fullAlbum)).toBe(true)
    expect(isManySongs(longSong)).toBe(true)
    expect(isSongForQuery("queen")(fullAlbum)).toBe(false)
    expect(isSongForQuery("queen full album")(fullAlbum)).toBe(true)
    expect(isSongForQuery("dopesmoker sleep")(longSong)).toBe(true)
  })
})

describe("rankSongsForQuery", () => {
  const daftPunk: ArtistCredit = { id: "UCdp", name: "Daft Punk" }
  const remix = searchedSong("remix123", "Life Is Sweet (Daft Punk Remix)", [
    { id: "UCcb", name: "The Chemical Brothers" }
  ])
  const theWeeknd: ArtistCredit = { id: "UCw", name: "The Weeknd" }
  const starboy = searchedSong("starboy1", "Starboy", [theWeeknd, daftPunk])
  const veridis = searchedSong("veridis1", "Veridis Quo", [daftPunk])
  const alive = searchedSong("alive123", "Alive", [daftPunk])

  test("drops remixes by default and puts the searched artist first, then features", () => {
    expect(rankSongsForQuery("daft punk", [remix, starboy, veridis, alive]).map(({ videoId }) => videoId)).toEqual([
      "veridis1",
      "alive123",
      "starboy1"
    ])
  })

  test("keeps YouTube's order when the search names no artist", () => {
    expect(rankSongsForQuery("alive", [starboy, veridis, alive]).map(({ videoId }) => videoId)).toEqual([
      "starboy1",
      "veridis1",
      "alive123"
    ])
  })

  test("keeps a remix where it is when the search asks for one", () => {
    expect(rankSongsForQuery("life is sweet remix", [remix, veridis]).map(({ videoId }) => videoId)).toEqual([
      "remix123",
      "veridis1"
    ])
  })

  test("knows an artist by name with a song, and past case and punctuation", () => {
    expect(searchNamesArtist("daft punk get lucky", daftPunk)).toBe(true)
    expect(searchNamesArtist("get lucky daft punk", daftPunk)).toBe(true)
    expect(searchNamesArtist("DAFTPUNK", daftPunk)).toBe(true)
    expect(searchNamesArtist("acdc", { name: "AC/DC" })).toBe(true)
    expect(searchNamesArtist("beyonce", { name: "Beyoncé" })).toBe(true)
    expect(searchNamesArtist("daft punk remix", theWeeknd)).toBe(false)
    expect(searchNamesArtist("daft punks", daftPunk)).toBe(false)
  })
})

describe("rankSongsForQuery with a top song", () => {
  const weeknd: ArtistCredit = { id: "UCweeknd", name: "The Weeknd" }
  const song = (videoId: string, title: string, artist: string, album: string): Song =>
    makeSong(videoId, title, [{ id: `UC${artist}`, name: artist }], {
      album: { id: `MPREb_${videoId}`, name: album },
      durationSeconds: 200
    })

  const original = makeSong("J7p4bzqLvCw", "Blinding Lights", [weeknd], {
    album: { id: "MPREb_J7p4bzqLvCw", name: "Blinding Lights" },
    durationSeconds: 200
  })

  const searched: ReadonlyArray<Song> = [
    original,
    song("MomOlmprVO8", "Blinded by the Lights (Nero Remix)", "The Streets", "Remixes & B-Sides Too"),
    song("a4bFefGrMwg", "Blinding Lights", "Leo", "Leo Metal Covers Volume 28"),
    song("_X9NOlZbiKA", "Blinding Lights", "EV", "Blinding Lights"),
    song("70pqakiB2OY", "Blinding Lights (Afro House)", "Sunrize", "Blinding Lights (Afro House)"),
    song("Rzk3x3HZbJI", "Blinded By The Light", "Manfred Mann's Earth Band", "Best Of Vol 1"),
    song("ATiXC08Omw0", "Blinding Lights (vocal)", "Party Tyme", "Pop Male Hits 2019, Vol. 1 (vocal)"),
    song("86nbCFXnDXk", "Blinding Lights (8D Audio)", "8D Labs", "Blinding Lights (8D Audio)"),
    song("Wlk8NoeMfGY", "Blinding Lights | Emotional Deep", "ELARIS", "Blinding Lights | Emotional Deep"),
    song("bck12345678", "Blinding Lights (Backing Track)", "Karaoke Band", "Pop Hits")
  ]

  const saveYourTears = makeSong("RmYCOm4ehKs", "Save Your Tears", [weeknd], {
    album: { id: "MPREb_RmYCOm4ehKs", name: "After Hours" },
    durationSeconds: 215
  })
  const albumCut = new Song({ ...original, videoId: SongId.make("otherCut1") })
  const top = {
    song: new Song({ ...original, videoId: SongId.make("4NRXx6U8ABQ") }),
    artistSongs: [albumCut, saveYourTears]
  }

  const ids = (songs: ReadonlyArray<Song>) => songs.map(({ videoId }) => videoId)

  test("hard-drops remixes/covers/8D/backing tracks and ranks artist, hits, other songs, then unmarked covers", () => {
    expect(ids(rankSongsForQuery("blinding lights", searched, Option.some(top)))).toEqual([
      "J7p4bzqLvCw",
      "RmYCOm4ehKs",
      "Rzk3x3HZbJI",
      "_X9NOlZbiKA",
      "70pqakiB2OY",
      "ATiXC08Omw0",
      "Wlk8NoeMfGY"
    ])
  })

  test("keeps covers in YouTube's order when the search asks for one", () => {
    expect(
      ids(rankSongsForQuery("blinding lights metal cover", searched, Option.some({ ...top, artistSongs: [] })))
    ).toEqual(ids(searched))
  })

  test("keeps (Taylor's Version) and drops Karaoke Version", () => {
    const theirs = makeSong("tv123456", "Love Story (Taylor’s Version)", [taylorSwift], {
      album: { id: "MPREb_tv", name: "Fearless (Taylor’s Version)" },
      durationSeconds: 235
    })
    const karaoke = song("kar12345", "Love Story (Karaoke Version)", "Sing King", "Karaoke Hits")
    expect(
      ids(rankSongsForQuery("love story", [karaoke, theirs], Option.some({ song: theirs, artistSongs: [] })))
    ).toEqual(["tv123456"])

    // Also keeps (Taylor's Version) un-demoted when no top card is present.
    const otherSong = song("oth12345", "Love Story", "Indila", "Mini World")
    expect(ids(rankSongsForQuery("love story", [karaoke, theirs, otherSong]))).toEqual(["tv123456", "oth12345"])
  })
})

describe("mashups in a song search", () => {
  const link = (name: string): ArtistCredit => ({ id: `UC${name}`, name })
  const queensRhapsody = searchedSong("fJ9rUzIMcZQ", "Bohemian Rhapsody", [link("Queen")])
  const lso = searchedSong("lso12345", "Bohemian Rhapsody", [link("London Symphony Orchestra")])
  const mashup = searchedSong("mash1234", "Bohemian Rhapsody x Walk It Talk It", [link("nimphia"), link("klyron")])
  const searched = [queensRhapsody, lso, mashup]
  const top = Option.some({ song: queensRhapsody, artistSongs: [] })

  test('puts another artist’s "A x B" mashup after even the covers', () => {
    expect(rankSongsForQuery("bohemian rhapsody", searched, top).map(({ videoId }) => videoId)).toEqual([
      "fJ9rUzIMcZQ",
      "lso12345",
      "mash1234"
    ])
  })

  test("keeps it in place when the search asks for it", () => {
    expect(rankSongsForQuery("bohemian rhapsody x walk it talk it", searched).map(({ videoId }) => videoId)).toEqual([
      "fJ9rUzIMcZQ",
      "lso12345",
      "mash1234"
    ])
  })
})

describe("suggestionsFrom", () => {
  test("reads the words YouTube Music suggests, each once", () => {
    const suggestion = (text: string) =>
      new YTNodes.SearchSuggestion({
        suggestion: { runs: [{ text }] },
        navigationEndpoint: { searchEndpoint: { query: text } }
      })
    expect(
      suggestionsFrom([
        suggestion("blinding lights the weeknd"),
        suggestion("blinding lights"),
        suggestion("Blinding Lights")
      ])
    ).toEqual(["blinding lights the weeknd", "blinding lights"])
  })
})

describe("isNotFound", () => {
  test.each([
    "Invalid video id",
    "Invalid album id",
    "Invalid artist id",
    "No contents found in the response",
    "Music queue was empty, the given id is probably invalid.",
    "This video is unavailable"
  ])('"%s" means there is nothing there', (message) => {
    expect(isNotFound(new Error(message))).toBe(true)
  })

  test("a failed request means YouTube Music did not answer", () => {
    expect(isNotFound(new Error("fetch failed"))).toBe(false)
    expect(isNotFound(new Error("Unexpected response"))).toBe(false)
  })
})

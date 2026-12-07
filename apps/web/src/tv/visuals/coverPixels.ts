import type { Pixels } from "./palette.ts"

/** The cover is read at this many pixels a side: plenty to find its colors. */
export const COVER_SAMPLE = 64

/** YouTube's video thumbnails are 4:3 with the 16:9 picture between black bars. */
export const LETTERBOXED_HOST = /(^|\.)ytimg\.com$/u

/**
 * The cover at `url`, shrunk to `COVER_SAMPLE` square RGBA pixels, read in
 * the browser. The artwork hosts the catalog uses (lh3.googleusercontent.com
 * and i.ytimg.com) allow any origin, so the canvas isn't tainted. Rejects
 * when the image can't be loaded or read.
 */
export const loadCoverPixels = (url: string, signal: AbortSignal): Promise<Pixels> =>
  new Promise((resolve, reject) => {
    const image = new Image()
    image.crossOrigin = "anonymous"
    image.decoding = "async"
    const abort = () => {
      image.src = ""
      reject(new Error("aborted"))
    }
    signal.addEventListener("abort", abort, { once: true })
    image.onerror = () => {
      signal.removeEventListener("abort", abort)
      reject(new Error(`Couldn't load the cover at ${url}`))
    }
    image.onload = () => {
      signal.removeEventListener("abort", abort)
      try {
        const canvas = document.createElement("canvas")
        canvas.width = COVER_SAMPLE
        canvas.height = COVER_SAMPLE
        const context = canvas.getContext("2d", { willReadFrequently: true })
        if (context === null) throw new Error("No 2D canvas")
        const { naturalWidth: width, naturalHeight: height } = image
        // Skip the black bars of a letterboxed video thumbnail.
        const bars = LETTERBOXED_HOST.test(new URL(url, document.baseURI).hostname) ? Math.round(height / 8) : 0
        context.drawImage(image, 0, bars, width, height - 2 * bars, 0, 0, COVER_SAMPLE, COVER_SAMPLE)
        resolve({ data: context.getImageData(0, 0, COVER_SAMPLE, COVER_SAMPLE).data, channels: 4 })
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    }
    image.src = url
  })

import type { Html } from "@effect/ui/html"
import { generate } from "lean-qr/nano"

/** Quiet zone around the code, in modules. Scanners need at least 4. */
const quietZone = 4

/** One SVG path with a 1×1 square per dark module. */
export const qrPath = (text: string): { readonly size: number; readonly d: string } => {
  const code = generate(text)
  let d = ""
  for (let y = 0; y < code.size; y++) {
    for (let x = 0; x < code.size; x++) {
      if (code.get(x, y)) d += `M${x + quietZone} ${y + quietZone}h1v1h-1z`
    }
  }
  return { size: code.size + quietZone * 2, d }
}

/** A QR code for `text`, drawn as crisp SVG that scales to its container. */
export const QrCode = <M>(h: Html.H<M>, options: { readonly text: string; readonly label: string }) => {
  const { d, size } = qrPath(options.text)
  return h.svg
    .attrs({
      viewBox: `0 0 ${size} ${size}`,
      role: "img",
      "aria-label": options.label,
      "shape-rendering": "crispEdges"
    })
    .class("block h-auto w-full")
    .children(
      h.rect.attrs({ width: String(size), height: String(size), fill: "#ffffff" }),
      h.path.attrs({ d, fill: "#000000" })
    )
}

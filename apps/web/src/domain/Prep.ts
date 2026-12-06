import type { PrepStatus } from "@karaoke/api"

export interface PrepLabel {
  readonly text: string
  /** `working`: on its way; `ready`: backing track ready; `off`: plays with its original vocals or key. */
  readonly tone: "working" | "ready" | "off"
}

/**
 * How far a queued song's backing track is, in a few words for the queue
 * on the phone and the TV. `undefined` when the server doesn't say.
 */
export const prepLabel = (prep: PrepStatus | undefined): PrepLabel | undefined => {
  if (prep === undefined) return undefined
  switch (prep._tag) {
    case "Downloading":
      return { text: "Downloading…", tone: "working" }
    case "Queued":
      return { text: "Preparing…", tone: "working" }
    case "Separating":
      return { text: `Preparing… ${Math.floor(prep.progress * 100)}%`, tone: "working" }
    case "Ready":
      return { text: "Ready", tone: "ready" }
    case "Failed":
    case "Unavailable":
      return { text: "Original vocals", tone: "off" }
    case "ChangingKey":
      return { text: `Changing key… ${Math.floor(prep.progress * 100)}%`, tone: "working" }
    case "KeyFailed":
      return { text: "Original key", tone: "off" }
  }
}

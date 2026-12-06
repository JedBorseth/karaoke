// Adapted from joshborseth/music (MIT, © 2026 Joshua Borseth)

import { Option } from "effect"
import { describe, expect, it } from "vitest"
import {
  FAILURES_BEFORE_PAUSE,
  type PlanSource,
  type PrefetchJob,
  pageJobs,
  queueJobs,
  RunBudget,
  takeNextJob
} from "../src/audio/prefetch.ts"

describe("prefetch planning", () => {
  it("page jobs download the first songs and resolve the next few", () => {
    expect(pageJobs(["a", "b", "c", "d", "e", "f"], 2, 3)).toEqual([
      { videoId: "a", kind: "Download", priority: 1.5 },
      { videoId: "b", kind: "Download", priority: 2.5 },
      { videoId: "c", kind: "Resolve", priority: 12 },
      { videoId: "d", kind: "Resolve", priority: 13 },
      { videoId: "e", kind: "Resolve", priority: 14 }
    ])
  })

  it("queue jobs download every song, front of the queue first, each once", () => {
    expect(queueJobs(["a", "b", "a", "c"])).toEqual([
      { videoId: "a", kind: "Download", priority: 0 },
      { videoId: "b", kind: "Download", priority: 1 },
      { videoId: "c", kind: "Download", priority: 2 }
    ])
  })

  it("takes the most urgent job across sources, skipping songs in progress", () => {
    const plans = new Map<PlanSource, Array<PrefetchJob>>([
      [
        "Queue:home",
        [
          { videoId: "now", kind: "Download", priority: 0 },
          { videoId: "next", kind: "Download", priority: 1 },
          { videoId: "later", kind: "Download", priority: 2 }
        ]
      ],
      ["Page:home", [{ videoId: "page", kind: "Download", priority: 1.5 }]]
    ])
    const order: Array<string> = []
    for (;;) {
      const maybeJob = takeNextJob(plans, new Set(["now"]))
      if (Option.isNone(maybeJob)) break
      order.push(maybeJob.value.videoId)
    }
    expect(order).toEqual(["next", "page", "later"])
    expect(plans.get("Queue:home")).toEqual([{ videoId: "now", kind: "Download", priority: 0 }])
  })
})

describe("RunBudget", () => {
  const HOUR = 60 * 60 * 1000

  it("allows a limited number of runs per day", () => {
    const budget = new RunBudget(2, HOUR)
    expect(budget.spend(0)).toBe("Spent")
    expect(budget.spend(1)).toBe("Spent")
    expect(budget.spend(2)).toBe("OverBudget")
    // A day after the first run, it no longer counts.
    expect(budget.spend(24 * HOUR)).toBe("Spent")
  })

  it("pauses after repeated failures, and a success resets the count", () => {
    const budget = new RunBudget(100, HOUR)
    for (let i = 1; i < FAILURES_BEFORE_PAUSE; i++) expect(budget.note(false, 0)).toBe(false)
    expect(budget.note(true, 0)).toBe(false)
    for (let i = 1; i < FAILURES_BEFORE_PAUSE; i++) expect(budget.note(false, 0)).toBe(false)
    expect(budget.note(false, 10)).toBe(true)
    expect(budget.spend(11)).toBe("Paused")
    expect(budget.spend(10 + HOUR)).toBe("Spent")
  })
})

/**
 * Counts hits per key in fixed one-window buckets, in memory. Small and
 * synchronous on purpose: the gate checks it on every guest request.
 */
export class WindowCounter {
  private readonly windows = new Map<string, { start: number; count: number }>()

  readonly limit: number
  readonly windowMs: number

  constructor(limit: number, windowMs: number) {
    this.limit = limit
    this.windowMs = windowMs
  }

  /** Hits so far in `key`'s current window. */
  count(key: string, now: number): number {
    const window = this.windows.get(key)
    return window === undefined || now - window.start >= this.windowMs ? 0 : window.count
  }

  /** Whether `key` has used its whole allowance in this window. */
  isFull(key: string, now: number): boolean {
    return this.count(key, now) >= this.limit
  }

  /** Milliseconds until `key`'s window resets. */
  retryAfterMs(key: string, now: number): number {
    const window = this.windows.get(key)
    return window === undefined ? 0 : Math.max(0, window.start + this.windowMs - now)
  }

  /** Counts one hit. */
  add(key: string, now: number): void {
    const window = this.windows.get(key)
    if (window === undefined || now - window.start >= this.windowMs) {
      if (this.windows.size >= 10_000) this.sweep(now)
      this.windows.set(key, { start: now, count: 1 })
    } else {
      window.count++
    }
  }

  /** Counts one hit if there is room, and says whether there was. */
  take(key: string, now: number): boolean {
    if (this.isFull(key, now)) return false
    this.add(key, now)
    return true
  }

  private sweep(now: number): void {
    for (const [key, window] of this.windows) {
      if (now - window.start >= this.windowMs) this.windows.delete(key)
    }
  }
}

/** Runs `work` at most once per `ttlMs`, and shares a run that is already going. For checks that are slow and rarely change. */
export function memoAsync<T>(work: () => Promise<T>, ttlMs: number, now: () => number = Date.now) {
  let value: T | undefined
  let at = -Infinity
  let running: Promise<T> | undefined
  return {
    get(): Promise<T> {
      if (running) return running
      if (value !== undefined && now() - at < ttlMs) return Promise.resolve(value)
      running = work()
        .then((result) => {
          value = result
          at = now()
          return result
        })
        .finally(() => {
          running = undefined
        })
      return running
    },
    /** Forgets the result, so the next `get` runs the check again. A run already going is left to finish. */
    clear(): void {
      value = undefined
      at = -Infinity
    }
  }
}

/** One registered value that the app sets at startup and code without ports reads. */
export interface Registry<T> {
  /** Registers the value, or clears it with null; the last registration wins. */
  set: (next: T | null) => void
  /** The registered value, or null when none is registered. */
  get: () => T | null
  /** Calls `listener` whenever a value is registered or cleared; returns how to stop. */
  subscribe: (listener: () => void) => () => void
}

/** Creates an empty {@link Registry}. */
export function createRegistry<T>(): Registry<T> {
  let value: T | null = null
  const listeners = new Set<() => void>()
  return {
    set: (next) => {
      value = next
      for (const listener of listeners) listener()
    },
    get: () => value,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

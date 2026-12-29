/**
 * Lets a project change run without opening an editor for what it creates. While a store is quiet, a tab or editor
 * for something the change created is not opened, selected or shown; the tabs and editor slices ask here. Anything
 * else goes through: a tab that was open, one the user opens for what already existed, and the empty editor.
 */
interface Quiet {
  /** Whether `name` came to exist in the project after the store went quiet. */
  created: (name: string) => boolean
  /** Names shown despite `created`, as the new name of a tab that was open. */
  allowed: Set<string>
}

const quiet = new WeakMap<object, Quiet>()

/** Whether `store` may open, select or show the tab or editor called `name` now. The empty name always may. */
export function mayShow(store: object, name: string): boolean {
  const state = quiet.get(store)
  if (!state || name === '' || state.allowed.has(name)) return true
  return !state.created(name)
}

/** Lets a quiet `store` show `name` too, as when an open tab is renamed to it. */
export function allowShown(store: object, name: string): void {
  quiet.get(store)?.allowed.add(name)
}

/**
 * Runs `task` with `store` quiet: until it ends, nothing `created` says the task created can be opened or shown.
 * A call made while the store is already quiet runs under the rule of the first.
 */
export async function withoutOpeningEditors<T>(
  store: object,
  created: (name: string) => boolean,
  task: () => T | Promise<T>,
): Promise<T> {
  if (quiet.has(store)) return task()
  quiet.set(store, { created, allowed: new Set() })
  try {
    return await task()
  } finally {
    quiet.delete(store)
  }
}

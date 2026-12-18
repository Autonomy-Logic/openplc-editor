/**
 * Lets a project change run without opening an editor for what it creates. While a store is quiet, only the tabs
 * that were open when it began may be opened, selected or shown; the tabs and editor slices ask here.
 */
const quiet = new WeakMap<object, Set<string>>()

/** Whether `store` may open, select or show the tab or editor called `name` now. */
export function mayShow(store: object, name: string): boolean {
  return quiet.get(store)?.has(name) ?? true
}

/** Lets a quiet `store` show `name` too, as when an open tab is renamed to it. */
export function allowShown(store: object, name: string): void {
  quiet.get(store)?.add(name)
}

/** Runs `task` with `store` quiet: nothing but the tabs in `open` can be opened or shown until it ends. */
export async function withoutOpeningEditors<T>(
  store: object,
  open: readonly string[],
  task: () => T | Promise<T>,
): Promise<T> {
  if (quiet.has(store)) return task()
  quiet.set(store, new Set(open))
  try {
    return await task()
  } finally {
    quiet.delete(store)
  }
}

import { createOpenPLCStore, type OpenPLCStore } from '../../store'

const isKeyOf = <T extends object>(value: T, key: PropertyKey): key is keyof T => key in value

const copyKey = <T, K extends keyof T>(target: T, source: T, key: K): void => {
  target[key] = source[key]
}

const isActionGroup = (key: string, value: unknown): boolean => key.endsWith('Actions') || typeof value === 'function'

/**
 * Replaces the data of `to` with the data of `from`, keeping `to`'s own actions. State is immutable
 * (Immer), so sharing references is safe: the next write on either store copies what it changes.
 * Dialog state is not copied: a pending confirmation holds a callback of the store that opened it.
 */
export function copyProjectState(from: OpenPLCStore, to: OpenPLCStore): void {
  const next = { ...from.getState() }
  const own = to.getState()
  for (const key of Object.keys(own)) {
    if (isKeyOf(own, key) && isActionGroup(key, own[key])) copyKey(next, own, key)
  }
  next.pendingDatatypeRename = null
  next.pendingDatatypeDelete = null
  next.pendingHmiRename = null
  to.setState(next, true)
  to.getState().modalActions.closeModal()
}

/** A detached store holding a copy of `live`'s project; nothing renders it. */
export function createShadowStore(live: OpenPLCStore): OpenPLCStore {
  const shadow = createOpenPLCStore()
  copyProjectState(live, shadow)
  return shadow
}

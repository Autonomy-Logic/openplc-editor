import type { OpenPLCStore } from '../store'

const isMessageDialogOpen = (store: OpenPLCStore): boolean =>
  store.getState().modals?.['debugger-message']?.open === true

/**
 * Opens the message dialog now, or as soon as the one on screen closes, so one dialog never replaces another that is
 * still waiting for its answer. `build` runs when the dialog is about to open and returns null to open nothing.
 * Returns a function that cancels a dialog still waiting.
 */
export function openMessageDialogWhenFree(store: OpenPLCStore, build: () => object | null): () => void {
  let unsubscribe: (() => void) | null = null
  let done = false

  const tryOpen = (): void => {
    if (done || isMessageDialogOpen(store)) return
    done = true
    unsubscribe?.()
    unsubscribe = null
    const data = build()
    if (data !== null) store.getState().modalActions.openModal('debugger-message', data)
  }

  tryOpen()
  if (!done) {
    unsubscribe = store.subscribe((state) => state.modals['debugger-message']?.open === true, tryOpen)
  }
  return () => {
    done = true
    unsubscribe?.()
    unsubscribe = null
  }
}

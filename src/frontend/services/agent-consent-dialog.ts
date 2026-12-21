import { type AgentConsent, setAgentConsent } from '../../middleware/shared/ports/agent-consent'
import type { OpenPLCStore } from '../store'
import { openMessageDialogWhenFree } from './message-dialog'

const CANCEL = 0
const CONFIRM = 1

/**
 * A confirmation in the editor's own message dialog: Cancel is the default, and closing the dialog declines. When the
 * request's signal aborts, a dialog still waiting is dropped, one on screen is closed, and the answer is false; a
 * click that arrives after that is ignored.
 */
export const agentConsentDialog =
  (store: OpenPLCStore): AgentConsent =>
  ({ title, message, confirmLabel, signal }) =>
    new Promise<boolean>((resolve) => {
      if (signal?.aborted) return resolve(false)
      let settled = false
      let cancelWaiting = (): void => undefined
      const finish = (allowed: boolean): void => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', onAbort)
        resolve(allowed)
      }
      const data = {
        type: 'warning',
        title,
        message,
        buttons: ['Cancel', confirmLabel],
        primaryButtonIndex: CANCEL,
        dismissButtonIndex: CANCEL,
        onResponse: (buttonIndex: number) => finish(!signal?.aborted && buttonIndex === CONFIRM),
      }
      function onAbort(): void {
        cancelWaiting()
        if (store.getState().modals['debugger-message']?.data === data) {
          store.getState().modalActions.onOpenChange('debugger-message', false)
        }
        finish(false)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      cancelWaiting = openMessageDialogWhenFree(store, () => (settled ? null : data))
    })

/** Lets the agent's shell ask the user of `store` to confirm an action. */
export function registerAgentConsentDialog(store: OpenPLCStore): void {
  setAgentConsent(agentConsentDialog(store))
}

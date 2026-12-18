import { type AgentConsent, setAgentConsent } from '../../middleware/shared/ports/agent-consent'
import type { OpenPLCStore } from '../store'
import { showDeviceDialog } from './device-link-resolution'

const CANCEL = 0
const CONFIRM = 1

/** A confirmation in the editor's own message dialog: Cancel is the default, and closing the dialog declines. */
export const agentConsentDialog =
  (store: OpenPLCStore): AgentConsent =>
  async ({ title, message, confirmLabel }) => {
    const answer = await showDeviceDialog(store, 'warning', title, message, ['Cancel', confirmLabel], {
      primaryButtonIndex: CANCEL,
      dismissButtonIndex: CANCEL,
    })
    return answer === CONFIRM
  }

/** Lets the agent's shell ask the user of `store` to confirm an action. */
export function registerAgentConsentDialog(store: OpenPLCStore): void {
  setAgentConsent(agentConsentDialog(store))
}

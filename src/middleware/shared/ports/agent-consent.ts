/**
 * How the agent's shell asks the user to confirm an action. The shell is built from the store alone, in places that
 * have no dialogs, so the app registers its confirmation dialog once at startup and the shell asks for it here.
 */
import { createRegistry } from '../utils/registry'
export interface AgentConsentRequest {
  title: string
  message: string
  /** The label of the button that allows the action. */
  confirmLabel: string
  /** Once aborted, the dialog closes if it is still open and the request resolves false. */
  signal?: AbortSignal
}

/** Resolves true only when the user allowed the action, and false once the request's signal aborts. */
export type AgentConsent = (request: AgentConsentRequest) => Promise<boolean>

const consentRegistry = createRegistry<AgentConsent>()

/** Registers the dialog, or clears it with null; the last registration wins. */
export const setAgentConsent: (next: AgentConsent | null) => void = consentRegistry.set

/** The registered dialog, or null where the user cannot be asked. */
export const getAgentConsent: () => AgentConsent | null = consentRegistry.get

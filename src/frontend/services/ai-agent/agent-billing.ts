import type { BillingErrorPayload } from '../../../middleware/shared/ports/types'

/**
 * The billing dialog's payload for an agent refusal that is about credits or the subscription; null for any other
 * code. The dialog composes its own text from the code.
 */
export function agentBillingError(code: string, message: string): BillingErrorPayload | null {
  switch (code) {
    case 'insufficient_credits':
      return { code: 'insufficient_acu', message }
    case 'subscription_inactive':
      return { code: 'subscription_inactive', message }
    case 'subscription_past_due':
      return { code: 'subscription_past_due', message, subscriptionStatus: 'past_due' }
    default:
      return null
  }
}

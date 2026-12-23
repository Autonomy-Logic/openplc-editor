import type { AIUsage } from '../../../../../middleware/shared/ports/types'

/** The period's credit usage of `GET /me/usage`, or null when the server sent no `credits` block. */
export function readUsageCredits(usage: AIUsage): { used: number; monthlyLimit: number } | null {
  if (!usage.credits) return null
  return { used: usage.credits.used, monthlyLimit: usage.credits.monthlyLimit }
}

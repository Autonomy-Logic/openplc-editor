import type { AIUsage } from '../../../../../../middleware/shared/ports/types'
import { readUsageCredits } from '../usage-credits'

const counter = { used: 0, limit: null, remaining: null }

const baseUsage: AIUsage = {
  source: {
    subscriptionId: 'sub-1',
    subscriptionStatus: 'active',
    planSlug: 'pro',
    planDisplayName: 'Pro',
    planLevelSlug: 'standard',
    tier: 2,
  },
  orchestrators: counter,
  devices: counter,
  privateProjects: counter,
  publicProjects: counter,
  organizations: { used: 0, allowed: true },
}

describe('readUsageCredits', () => {
  it('reads the credits block, never the legacy ACU block the server still sends', () => {
    const answer = {
      ...baseUsage,
      credits: { used: 1.25, monthlyLimit: 10, remaining: 8.75, rateLimitWindowHours: 6, rateLimitWindowPercent: 25 },
      acu: {
        used: 781.25,
        monthlyLimit: 6250,
        remaining: 5468.75,
        rateLimitWindowHours: 6,
        rateLimitWindowPercent: 25,
      },
    }

    expect(readUsageCredits(answer)).toEqual({ used: 1.25, monthlyLimit: 10 })
  })

  it('is null when the server sent no credits block', () => {
    expect(readUsageCredits(baseUsage)).toBeNull()
  })
})

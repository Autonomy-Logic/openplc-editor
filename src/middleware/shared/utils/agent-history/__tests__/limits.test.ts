// @vitest-environment node
import { UNLIMITED_AGENT_HISTORY } from '../../../ports/agent-history'
import { readAgentHistoryLimits } from '../limits'

describe('the agent history limits of the entitlements', () => {
  it('reads each limit, null being unlimited', () => {
    expect(readAgentHistoryLimits({ maxConversations: 20, maxMegabytes: 20, retentionDays: 90 })).toEqual({
      maxConversations: 20,
      maxMegabytes: 20,
      retentionDays: 90,
    })
    expect(readAgentHistoryLimits({ maxConversations: 100, maxMegabytes: 200, retentionDays: null })).toEqual({
      maxConversations: 100,
      maxMegabytes: 200,
      retentionDays: null,
    })
  })

  it('reads a missing or unreadable value as unlimited', () => {
    expect(readAgentHistoryLimits(undefined)).toEqual(UNLIMITED_AGENT_HISTORY)
    expect(readAgentHistoryLimits('20')).toEqual(UNLIMITED_AGENT_HISTORY)
    expect(readAgentHistoryLimits({ maxConversations: '20', maxMegabytes: -1, retentionDays: Number.NaN })).toEqual(
      UNLIMITED_AGENT_HISTORY,
    )
  })
})

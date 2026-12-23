import { type AgentHistoryLimits, UNLIMITED_AGENT_HISTORY } from '../../ports/agent-history'

function limit(source: object, key: string): number | null {
  const value: unknown = Reflect.get(source, key)
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/**
 * The `agentHistory` limits of `/me/entitlements`, as received. A missing or unreadable value is unlimited: a server
 * that predates the limits keeps no history to trim.
 */
export function readAgentHistoryLimits(value: unknown): AgentHistoryLimits {
  if (typeof value !== 'object' || value === null) return UNLIMITED_AGENT_HISTORY
  return {
    maxConversations: limit(value, 'maxConversations'),
    maxMegabytes: limit(value, 'maxMegabytes'),
    retentionDays: limit(value, 'retentionDays'),
  }
}

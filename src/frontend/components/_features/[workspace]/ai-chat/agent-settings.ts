import { useCallback, useEffect, useState } from 'react'

import type { AgentTurnTier } from '../../../../../middleware/shared/ports/agent-turn-runner'

/** The tiers in the order the selector shows them, with their labels. */
export const AGENT_TIER_OPTIONS: ReadonlyArray<{ tier: AgentTurnTier; label: string }> = [
  { tier: 'basic', label: 'Basic' },
  { tier: 'medium', label: 'Medium' },
  { tier: 'advanced', label: 'Advanced' },
]

export interface AgentSettings {
  tier: AgentTurnTier
  /** Whether the agent may search and read the web. */
  web: boolean
}

export const DEFAULT_AGENT_SETTINGS: AgentSettings = { tier: 'medium', web: true }

const STORAGE_KEY = 'ai-agent-settings-v1'
/** The key of the settings used before an account is known. */
const NO_ACCOUNT = '-'

function readAll(): Record<string, unknown> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : null
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? { ...parsed } : {}
  } catch {
    return {}
  }
}

function parseSettings(value: unknown): AgentSettings {
  if (typeof value !== 'object' || value === null) return DEFAULT_AGENT_SETTINGS
  const tierValue: unknown = Reflect.get(value, 'tier')
  const web: unknown = Reflect.get(value, 'web')
  const tier = AGENT_TIER_OPTIONS.find((option) => option.tier === tierValue)?.tier
  return {
    tier: tier ?? DEFAULT_AGENT_SETTINGS.tier,
    web: typeof web === 'boolean' ? web : DEFAULT_AGENT_SETTINGS.web,
  }
}

/** The agent settings remembered for the account `userId` (null before one is known). */
export function readAgentSettings(userId: string | null): AgentSettings {
  return parseSettings(readAll()[userId ?? NO_ACCOUNT])
}

/** Remembers the agent settings of the account `userId`; a storage failure keeps them for this session only. */
export function writeAgentSettings(userId: string | null, settings: AgentSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...readAll(), [userId ?? NO_ACCOUNT]: settings }))
  } catch {
    // Kept in memory only.
  }
}

/** The agent settings of the account `userId`, remembered per account. */
export function useAgentSettings(userId: string | null): [AgentSettings, (change: Partial<AgentSettings>) => void] {
  const [settings, setSettings] = useState(() => readAgentSettings(userId))
  useEffect(() => setSettings(readAgentSettings(userId)), [userId])
  const change = useCallback(
    (next: Partial<AgentSettings>) =>
      setSettings((previous) => {
        const merged = { ...previous, ...next }
        writeAgentSettings(userId, merged)
        return merged
      }),
    [userId],
  )
  return [settings, change]
}

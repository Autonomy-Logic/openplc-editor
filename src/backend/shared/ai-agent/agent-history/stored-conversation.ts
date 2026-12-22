/** File formats of the client agent history, read back with type guards: a damaged file reads as missing. */
import type {
  AgentConversation,
  AgentHistoryCommand,
  AgentHistoryMessage,
} from '../../../../middleware/shared/ports/agent-history'
import type { AgentTurnTier } from '../../../../middleware/shared/ports/agent-turn-runner'

/**
 * `<id>.json`: the visible chat, and the session id and SHA-256 of the transcript stored beside it. The transcript is
 * written first, so a transcript whose hash differs is one this chat file does not name.
 */
export interface StoredConversation {
  version: 1
  conversation: AgentConversation
  transcriptSessionId?: string
  transcriptSha256?: string
}

export interface HistoryIndexEntry {
  /** The project's normalised location. */
  location: string
  name: string
  lastSeen: number
  /** When the location was first found gone; cleared when it is back. */
  missingSince?: number
}

/** `index.json` of one user: the projects with stored history, by project hash. */
export interface HistoryIndex {
  version: 1
  projects: Record<string, HistoryIndexEntry>
}

const TIERS: readonly AgentTurnTier[] = ['basic', 'medium', 'advanced']

type Fields = Record<string, unknown>

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function parseJson(text: string): unknown {
  try {
    const value: unknown = JSON.parse(text)
    return value
  } catch {
    return null
  }
}

function command(raw: unknown): AgentHistoryCommand | null {
  if (!isRecord(raw) || typeof raw.command !== 'string') return null
  return typeof raw.description === 'string'
    ? { command: raw.command, description: raw.description }
    : { command: raw.command }
}

function message(raw: unknown): AgentHistoryMessage | null {
  if (!isRecord(raw)) return null
  const { id, role, content, timestamp, commands } = raw
  if (typeof id !== 'string' || (role !== 'user' && role !== 'assistant')) return null
  if (typeof content !== 'string' || !isTime(timestamp)) return null
  const parsed: AgentHistoryMessage = { id, role, content, timestamp }
  if (Array.isArray(commands)) {
    parsed.commands = commands.flatMap((entry: unknown) => {
      const read = command(entry)
      return read ? [read] : []
    })
  }
  return parsed
}

function conversation(raw: unknown): AgentConversation | null {
  if (!isRecord(raw)) return null
  const { id, title, createdAt, updatedAt, tier, messages } = raw
  if (typeof id !== 'string' || typeof title !== 'string') return null
  if (!isTime(createdAt) || !isTime(updatedAt) || !Array.isArray(messages)) return null
  const read: AgentHistoryMessage[] = []
  for (const entry of messages) {
    const parsed = message(entry)
    if (!parsed) return null
    read.push(parsed)
  }
  return {
    id,
    title,
    createdAt,
    updatedAt,
    tier: TIERS.find((known) => known === tier) ?? null,
    messages: read,
  }
}

export function parseStoredConversation(text: string): StoredConversation | null {
  const raw = parseJson(text)
  if (!isRecord(raw) || raw.version !== 1) return null
  const read = conversation(raw.conversation)
  if (!read) return null
  const { transcriptSessionId, transcriptSha256 } = raw
  if (typeof transcriptSessionId !== 'string') return { version: 1, conversation: read }
  return typeof transcriptSha256 === 'string' && /^[0-9a-f]{64}$/.test(transcriptSha256)
    ? { version: 1, conversation: read, transcriptSessionId, transcriptSha256 }
    : { version: 1, conversation: read, transcriptSessionId }
}

/** An unreadable or missing index is an empty one. */
export function parseHistoryIndex(text: string | null): HistoryIndex {
  const raw = text === null ? null : parseJson(text)
  const projects: Record<string, HistoryIndexEntry> = {}
  if (isRecord(raw) && raw.version === 1 && isRecord(raw.projects)) {
    for (const [hash, entry] of Object.entries(raw.projects)) {
      if (!/^[0-9a-f]{64}$/.test(hash) || !isRecord(entry)) continue
      const { location, name, lastSeen, missingSince } = entry
      if (typeof location !== 'string' || typeof name !== 'string' || !isTime(lastSeen)) continue
      projects[hash] = isTime(missingSince) ? { location, name, lastSeen, missingSince } : { location, name, lastSeen }
    }
  }
  return { version: 1, projects }
}

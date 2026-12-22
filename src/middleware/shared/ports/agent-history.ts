/**
 * The agent conversation history of one user and one project. Autonomy Edge keeps it for an Edge project (`cloud`);
 * the editor keeps it for a local one (`client`), with the agent transcript the runner hands back after each turn.
 * The chat panel uses the same store interface in both cases.
 */
import type { AgentTurnTier } from './agent-turn-runner'

/** A shell command the agent ran during a turn, as the chat listed it. */
export interface AgentHistoryCommand {
  command: string
  description?: string
}

/** One message of the chat as the user saw it. */
export interface AgentHistoryMessage {
  id: string
  role: 'user' | 'assistant'
  /** The text shown, Markdown; the agent's steps included. */
  content: string
  /** Milliseconds since the epoch. */
  timestamp: number
  /** The shell commands of an answer, in order. */
  commands?: AgentHistoryCommand[]
}

export interface AgentConversationSummary {
  id: string
  title: string
  /** Milliseconds since the epoch. */
  updatedAt: number
}

/** A stored conversation: the visible chat, without the agent transcript. */
export interface AgentConversation extends AgentConversationSummary {
  createdAt: number
  /** The tier of the last turn; null when unknown. */
  tier: AgentTurnTier | null
  messages: AgentHistoryMessage[]
}

/** The agent transcript the runner hands back for `client` storage: base64 of the gzip-compressed JSONL. */
export interface AgentHistoryTranscript {
  sessionId: string
  data: string
}

/** Who keeps a project's conversations, and under which Edge project when Edge does. */
export type AgentHistoryLocation = { storage: 'cloud'; projectId: string } | { storage: 'client' }

/** The plan's history limits from `/me/entitlements`, totals per user over all projects; null is unlimited. */
export interface AgentHistoryLimits {
  maxConversations: number | null
  maxMegabytes: number | null
  retentionDays: number | null
}

export const UNLIMITED_AGENT_HISTORY: AgentHistoryLimits = {
  maxConversations: null,
  maxMegabytes: null,
  retentionDays: null,
}

export interface AgentHistoryStore {
  readonly location: AgentHistoryLocation
  /**
   * The project's conversations, newest first. A client store first applies the plan's limits, which count every
   * project of the user in that storage; they spare the newest conversation and `keep`, the one on screen.
   */
  list(keep?: string): Promise<AgentConversationSummary[]>
  /** One conversation's visible chat; null when it is not stored or cannot be read. */
  get(id: string): Promise<AgentConversation | null>
  /** The stored transcript of a client conversation; null for a cloud store or when there is none. */
  transcript(id: string): Promise<AgentHistoryTranscript | null>
  /**
   * Stores the visible chat and, when given, the transcript, then applies the plan's limits over every project of the
   * user: the oldest conversations go, in any project, and the one just saved is kept. The limits never refuse a save.
   * A cloud store does nothing: Edge stores each turn and applies the same limits itself.
   */
  save(conversation: AgentConversation, transcript?: AgentHistoryTranscript): Promise<void>
  rename(id: string, title: string): Promise<void>
  remove(id: string): Promise<void>
  /** Removes every conversation of the project. */
  clear(): Promise<void>
}

/** Which history a store holds. */
export interface AgentHistoryScope {
  /** The signed-in account; null when none is known. */
  userId: string | null
  /** `project.meta.path`: an Edge project id or a local project's location. */
  projectPath: string
  /** The project's name. */
  projectName: string
  limits: AgentHistoryLimits
}

export interface AgentHistoryPort {
  /** Where the conversations of the project at `projectPath` are kept. */
  locate(projectPath: string): AgentHistoryLocation
  /** The store of one user's conversations of one project. */
  open(scope: AgentHistoryScope): AgentHistoryStore
}

// ---------------------------------------------------------------- mechanisms

/** A file of the client history, as listed. */
export interface AgentHistoryFileInfo {
  /** Relative to the history root, `/`-separated. */
  path: string
  bytes: number
  /** When it was last written, in milliseconds since the epoch. */
  modifiedAt: number
}

/**
 * Byte storage under the client history root, addressed by relative `/`-separated paths: the desktop's files under its
 * settings folder, or IndexedDB records on the web. Data is passed through as given.
 */
export interface AgentHistoryFiles {
  /** Null when there is no such file. */
  read(path: string): Promise<Uint8Array | null>
  write(path: string, data: Uint8Array): Promise<void>
  /** Removes one file; a missing one is not an error. */
  remove(path: string): Promise<void>
  /** Removes every file under the folder `path`. */
  removeTree(path: string): Promise<void>
  /** Every file under the folder `path`, at any depth. */
  list(path: string): Promise<AgentHistoryFileInfo[]>
}

/** Edge's conversation endpoints, for cloud stores. */
export interface AgentHistoryCloud {
  list(options: { projectId: string; kind: 'agent' }): Promise<Array<{ id: string; title: string; updatedAt: string }>>
  get(id: string): Promise<{
    id: string
    title: string
    updatedAt: string
    messages: Array<{ id: string; role: 'user' | 'assistant'; content: unknown; createdAt: string }>
  }>
  rename(id: string, title: string): Promise<unknown>
  remove(id: string): Promise<void>
  /** Removes every agent conversation of the user in the project. */
  clear(options: { projectId: string; kind: 'agent' }): Promise<void>
}

export interface AgentHistoryMechanisms {
  /**
   * Whether the project at `projectPath` (an Edge-style id) is an Edge project that keeps its agent history on Edge.
   * False in the web editor's local-project mode and for partner sessions, which have no Edge project.
   */
  isEdgeProject: (projectPath: string) => boolean
  /** Edge's endpoints; without them an Edge project has no history store. */
  cloud?: AgentHistoryCloud
  files: AgentHistoryFiles
  /**
   * The string a local project is known by on this platform: its folder on the desktop. The store keys the project
   * by its SHA-256, so it must not change while the project stays where it is.
   */
  localProjectLocation: (projectPath: string, projectName: string) => string
  /**
   * Whether a local project's location still exists: null when that cannot be told now, such as on a drive that is
   * not mounted. Absent where it can never be known.
   */
  locationExists?: (location: string) => Promise<boolean | null>
  now?: () => number
}

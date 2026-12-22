/**
 * A runner that takes a chat turn to the shell agent and streams back what it does. The chat panel asks for it here;
 * the app registers one where such an agent can be reached.
 */

/** What a turn used, as its runner measured it. */
export interface AgentTurnUsage {
  /** Credits charged for the turn. */
  credits: number
  /** Input and output tokens of every model call of the turn, cached input included. */
  tokens: number
}

/** The model tiers the user picks from, shown as Basic, Medium and Advanced. */
export type AgentTurnTier = 'basic' | 'medium' | 'advanced'

export type AgentTurnEvent =
  /** A block of the agent's answer. */
  | { type: 'text'; text: string }
  /** A shell command the agent ran in the editor; `description` says what it is for, in plain words. */
  | { type: 'command'; command: string; description?: string }
  /** Something the agent did outside the shell, such as a web search, in plain words. */
  | { type: 'activity'; description: string }
  /** `code` names the reason when the runner knows it, such as `insufficient_credits` or `signed_out`. */
  | { type: 'error'; message: string; code?: string }
  /** The turn waits for a free agent; `position` 1 is the next to start. Sent again when it changes. */
  | { type: 'queued'; position: number }
  /** The agent started on the turn; `conversationId` names the stored conversation it belongs to. */
  | { type: 'started'; conversationId?: string }
  /**
   * The turn ended; `note` says how. `balance` is the account's credit balance after it, when the runner knows it.
   * `transcript` is the agent's transcript after the turn when the editor keeps the conversation itself.
   */
  | { type: 'done'; note?: string; usage?: AgentTurnUsage; balance?: number; transcript?: AgentTurnTranscript }

/** An agent transcript the editor keeps: base64 of the gzip-compressed JSONL, and its session id. */
export interface AgentTurnTranscript {
  sessionId: string
  data: string
}

/** A file the model reads itself, as base64: an image or a PDF. `name` tells the model which file it is. */
export interface AgentAttachment {
  name: string
  mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | 'application/pdf'
  data: string
}

export interface AgentTurnOptions {
  /**
   * Aborted to stop the turn. The runner then still ends with a `done` event, which carries the usage of the stopped
   * turn when the agent reported it.
   */
  signal: AbortSignal
  /** True when the turn opens a new conversation: the agent starts without the earlier ones. */
  fresh: boolean
  /** The files attached to this turn that the model reads itself. */
  attachments?: readonly AgentAttachment[]
  /** The model tier; the runner's default when absent. */
  tier?: AgentTurnTier
  /** True when the agent may search and read the web. */
  web?: boolean
  /** The stored conversation the turn continues, when it is not `fresh`. */
  conversationId?: string
  /**
   * The stored transcript of `conversationId` when the editor keeps the conversation itself; read only when the runner
   * opens a new session to continue it.
   */
  transcript?: () => Promise<AgentTurnTranscript | null>
}

/** What a runner reports when its session opens, ahead of any turn. */
export interface AgentSessionInfo {
  /** The account's credit balance. */
  balance: number
}

export type AgentTurnRunner = ((prompt: string, options: AgentTurnOptions) => AsyncIterable<AgentTurnEvent>) & {
  /** Opens the runner's session ahead of the first turn; null when it cannot be opened now. */
  open?: () => Promise<AgentSessionInfo | null>
}

let runner: AgentTurnRunner | null = null
const listeners = new Set<() => void>()

/** Registers the runner, or clears it with null; the last registration wins. */
export function setAgentTurnRunner(next: AgentTurnRunner | null): void {
  runner = next
  for (const listener of listeners) listener()
}

/** The registered runner, or null where no shell agent can be reached. */
export function getAgentTurnRunner(): AgentTurnRunner | null {
  return runner
}

/** Calls `listener` whenever a runner is registered or cleared; returns how to stop. */
export function subscribeAgentTurnRunner(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

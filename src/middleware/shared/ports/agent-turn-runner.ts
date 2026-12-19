/**
 * A runner that takes a chat turn to the shell agent and streams back what it does. The chat panel asks for it here;
 * the app registers one where such an agent can be reached.
 */

/** What a turn used, as its runner measured it. */
export interface AgentTurnUsage {
  costUsd: number
  /** Input and output tokens of every model call of the turn, cached input included. */
  tokens: number
}

export type AgentTurnEvent =
  /** A block of the agent's answer. */
  | { type: 'text'; text: string }
  /** A shell command the agent ran in the editor; `description` says what it is for, in plain words. */
  | { type: 'command'; command: string; description?: string }
  /** Something the agent did outside the shell, such as a web search, in plain words. */
  | { type: 'activity'; description: string }
  | { type: 'error'; message: string }
  /** The turn ended; `note` says how. */
  | { type: 'done'; note?: string; usage?: AgentTurnUsage }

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
}

export type AgentTurnRunner = (prompt: string, options: AgentTurnOptions) => AsyncIterable<AgentTurnEvent>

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

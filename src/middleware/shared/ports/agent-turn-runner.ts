/**
 * A runner that takes a chat turn to the shell agent and streams back what it does. The chat panel asks for it here;
 * the app registers one where such an agent can be reached.
 */
export type AgentTurnEvent =
  /** A block of the agent's answer. */
  | { type: 'text'; text: string }
  /** A shell command the agent ran in the editor. */
  | { type: 'command'; command: string }
  | { type: 'error'; message: string }
  /** The turn ended; `note` says how, for example its cost. */
  | { type: 'done'; note?: string }

export interface AgentTurnOptions {
  signal: AbortSignal
  /** True when the turn opens a new conversation. */
  fresh: boolean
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

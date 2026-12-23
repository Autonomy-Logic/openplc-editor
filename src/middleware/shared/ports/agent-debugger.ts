/**
 * How the agent's shell drives the editor's debugger. The shell is built from the store alone, in places that have no
 * ports, so the workspace registers the controls of its own debug session while it is on screen and the shell asks
 * for them here. The session's state (variables, forced values) is read from the store.
 */
import { createRegistry } from '../utils/registry'
import type { DebugVariableResult } from './types'

export type AgentDebugOutcome = { ok: true } | { ok: false; reason: string }

export interface AgentDebugTarget {
  /** The board the project is set to. */
  board: string
  /** True for the simulator the editor runs itself. */
  simulator: boolean
  /** Whether the PLC program runs: the simulator's own state, or the last state the device reported. */
  plcState: 'RUNNING' | 'STOPPED' | 'UNKNOWN'
  /** False where the target has no run and stop of its own. */
  plcStateControl: boolean
}

export interface AgentDebugger {
  target: () => AgentDebugTarget
  /**
   * Builds, connects and starts the debug session, as the editor's own buttons do; resolves once it is up or failed.
   * Once `signal` aborts it starts nothing further, and a session it brought up afterwards is closed again.
   */
  open: (signal?: AbortSignal) => Promise<AgentDebugOutcome>
  /** Ends the debug session; on the simulator, stops the simulator too. */
  close: () => Promise<AgentDebugOutcome>
  /** Runs or stops the PLC program on a target with run and stop control. */
  setPlcState: (state: 'RUNNING' | 'STOPPED') => Promise<AgentDebugOutcome>
  /** Reads variables by debug index, in request order. */
  readVariables: (indexes: number[]) => Promise<DebugVariableResult>
  /** Forces a variable and marks it forced in the session; `value` is little-endian wire bytes. */
  force: (variable: { key: string; index: number; type: string }, value: Uint8Array, high: boolean) => Promise<boolean>
  /** Releases a forced variable and clears its mark. */
  release: (variable: { key: string; index: number }) => Promise<boolean>
}

const controlsRegistry = createRegistry<AgentDebugger>()

/** Registers the controls, or clears them with null; the last registration wins. */
export const setAgentDebugger: (next: AgentDebugger | null) => void = controlsRegistry.set

/** The registered controls, or null where no workspace is on screen. */
export const getAgentDebugger: () => AgentDebugger | null = controlsRegistry.get

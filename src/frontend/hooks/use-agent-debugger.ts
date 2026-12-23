/**
 * Registers the controls the agent's shell drives the debugger with (`openplc debug`), for as long as the workspace's
 * activity bar is on screen. Every control goes through the session the activity bar's own buttons use, so the agent
 * and the user see and drive one debug session.
 */

import { useEffect, useRef } from 'react'

import {
  type AgentDebugger,
  type AgentDebugOutcome,
  type AgentDebugTarget,
  setAgentDebugger,
} from '../../middleware/shared/ports/agent-debugger'
import { useDebugger, useSimulator } from '../../middleware/shared/providers'
import { engineeringActionRefusal } from '../../middleware/shared/utils/runtime-users/roles'
import { resolveTargetCapabilities } from '../../middleware/shared/utils/target-capabilities'
import { forceDebugVariable, releaseDebugVariable } from '../services/debug-force-variable'
import { type OpenPLCStore, useOpenPLCStoreApi } from '../store'
import { getErrorMessage } from '../utils/get-error-message'
import type { UseSimulatorDebugRunReturn } from './use-simulator-debug-run'
import type { UseDebugSessionReturn } from './useDebugSession'

/** How long a device session may take to come up: the user may be answering its dialogs. */
export const AGENT_DEBUG_OPEN_TIMEOUT_MS = 10 * 60 * 1000

const MAX_ERROR_LINES = 15
const MAX_ERROR_CHARS = 2000

export interface UseAgentDebuggerArgs {
  debugSession: UseDebugSessionReturn
  simulatorRun: UseSimulatorDebugRunReturn
  /** The activity bar's build: saves, compiles for the board and, on the simulator, launches the result. */
  build: () => Promise<boolean>
  /** The activity bar's Debugger button, for a session that is not open. */
  startDeviceSession: () => Promise<void>
  /** True while the activity bar is compiling or starting a session. */
  isBusy: () => boolean
  /** Set while the agent drives a build or a session start. */
  agentDrivenRef: { current: boolean }
  /** Set for the next simulator build to attach the debugger to the run it launches. */
  pendingSimulatorDebugRef: { current: boolean }
  /** The launch of the simulator run the last build started, when it started one. */
  simulatorLaunchRef: { current: Promise<boolean> | null }
}

const fail = (reason: string): AgentDebugOutcome => ({ ok: false, reason })

const OK: AgentDebugOutcome = { ok: true }

/** The error lines the console got since `seen` was taken, newest last and bounded. */
function errorsSince(store: OpenPLCStore, seen: ReadonlySet<string>): string {
  const lines = store
    .getState()
    .logs.filter((log) => !seen.has(log.id) && log.level === 'error')
    .map((log) => log.message.trim())
    .filter((line) => line !== '')
    .slice(-MAX_ERROR_LINES)
  return lines.join('\n').slice(-MAX_ERROR_CHARS)
}

/** Read through a call, as the build assigns the launch while it is awaited. */
const launchOf = (ref: { current: Promise<boolean> | null }): Promise<boolean> | null => ref.current

const withErrors = (reason: string, errors: string): string => (errors === '' ? reason : `${reason}\n${errors}`)

const CANCELLED = 'the request was cancelled; no debug session was left open'

function waitUntil(done: () => boolean, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const started = Date.now()
    const check = (): void => {
      if (done()) return resolve(true)
      if (Date.now() - started >= timeoutMs) return resolve(false)
      setTimeout(check, 100)
    }
    check()
  })
}

export function useAgentDebugger(args: UseAgentDebuggerArgs): void {
  const store = useOpenPLCStoreApi()
  const debuggerPort = useDebugger()
  const simulator = useSimulator()

  const argsRef = useRef(args)
  argsRef.current = args

  useEffect(() => {
    const target = (): AgentDebugTarget => {
      const state = store.getState()
      const board = state.deviceDefinitions.configuration.deviceBoard
      const caps = resolveTargetCapabilities(state.deviceAvailableOptions.availableBoards.get(board))
      const isSimulator = caps.isInProcessSimulator && state.runtimeConnection.selectedDevice === null
      const reported = state.runtimeConnection.plcStatus
      return {
        board,
        simulator: isSimulator,
        plcState: isSimulator
          ? simulator.isRunning()
            ? 'RUNNING'
            : 'STOPPED'
          : reported === 'RUNNING' || reported === 'STOPPED'
            ? reported
            : 'UNKNOWN',
        plcStateControl: !isSimulator && caps.plcStateControl,
      }
    }

    const isOpen = (): boolean => store.getState().workspace.isDebuggerVisible

    const open = async (signal?: AbortSignal): Promise<AgentDebugOutcome> => {
      const { build, startDeviceSession, isBusy, simulatorRun, agentDrivenRef } = argsRef.current
      if (signal?.aborted) return fail(CANCELLED)
      if (isOpen()) return OK
      const refusal = engineeringActionRefusal(store.getState().runtimeConnection.accountRole, 'debugger')
      if (refusal !== null) return fail(refusal)
      if (isBusy()) return fail('the editor is already building or starting a session; try again when it has finished')

      const seen = new Set(store.getState().logs.map((log) => log.id))
      agentDrivenRef.current = true
      try {
        if (target().simulator) {
          const { pendingSimulatorDebugRef, simulatorLaunchRef } = argsRef.current
          if (simulator.isRunning()) await simulatorRun.stop()
          if (signal?.aborted) return fail(CANCELLED)
          pendingSimulatorDebugRef.current = true
          simulatorLaunchRef.current = null
          const built = await build()
          pendingSimulatorDebugRef.current = false
          if (!built) return fail(withErrors('the project was not built for the simulator', errorsSince(store, seen)))
          const launched = await (launchOf(simulatorLaunchRef) ?? Promise.resolve(false))
          if (signal?.aborted) {
            if (isOpen() || simulator.isRunning()) await simulatorRun.stop()
            return fail(CANCELLED)
          }
          if (!launched || !isOpen()) {
            return fail(withErrors('the simulator did not start with a debug session', errorsSince(store, seen)))
          }
          return OK
        }

        await startDeviceSession()
        const settled = await waitUntil(() => isOpen() || !argsRef.current.isBusy(), AGENT_DEBUG_OPEN_TIMEOUT_MS)
        if (signal?.aborted) {
          if (isOpen()) await argsRef.current.debugSession.stopSession()
          return fail(CANCELLED)
        }
        if (isOpen()) return OK
        return fail(
          withErrors(
            settled
              ? 'the debug session did not start: the connection failed or the user cancelled it'
              : 'the debug session is still waiting, probably for the user to answer a dialog',
            errorsSince(store, seen),
          ),
        )
      } catch (error) {
        return fail(`the debug session did not start: ${getErrorMessage(error)}`)
      } finally {
        agentDrivenRef.current = false
      }
    }

    const close = async (): Promise<AgentDebugOutcome> => {
      const { simulatorRun, debugSession } = argsRef.current
      try {
        if (target().simulator) {
          if (isOpen() || simulator.isRunning()) await simulatorRun.stop()
        } else if (isOpen()) {
          await debugSession.stopSession()
        }
      } catch (error) {
        return fail(`the debug session did not close: ${getErrorMessage(error)}`)
      }
      return isOpen() ? fail('the debug session did not close') : OK
    }

    const setPlcState = async (wanted: 'RUNNING' | 'STOPPED'): Promise<AgentDebugOutcome> => {
      const state = store.getState()
      if (!target().plcStateControl) return fail('this target has no start and stop from the editor')
      const refusal = engineeringActionRefusal(state.runtimeConnection.accountRole, 'start-stop')
      if (refusal !== null) return fail(refusal)
      if (state.deviceConnection.status !== 'connected') return fail('the target is not connected')
      if (state.runtimeConnection.plcStatus === 'TRANSITIONING') return fail('the PLC is changing state; try again')
      const switchRefusal = 'the mode switch on the device is in STOP; the PLC cannot be started from the editor'
      if (wanted === 'RUNNING' && state.runtimeConnection.switchPosition === 'stop') return fail(switchRefusal)
      try {
        const result = await debuggerPort.setPlcState?.(wanted)
        if (!result || result.unsupported) return fail('the firmware on this target has no start and stop control')
        if (result.refusedBySwitch) return fail(switchRefusal)
        if (!result.success) return fail(result.error ?? 'the target refused the request')
        if (result.state !== undefined) {
          const reported = result.state === 1 ? 'RUNNING' : result.state === 2 ? 'ERROR' : 'STOPPED'
          store.getState().deviceActions.setPlcRuntimeStatus(reported)
        }
        return OK
      } catch (error) {
        return fail(getErrorMessage(error))
      }
    }

    const controls: AgentDebugger = {
      target,
      open,
      close,
      setPlcState,
      readVariables: (indexes) => debuggerPort.getVariablesList(indexes),
      force: (variable, value, high) =>
        forceDebugVariable(store, debuggerPort, variable.key, variable.index, value, high, variable.type),
      release: (variable) => releaseDebugVariable(store, debuggerPort, variable.key, variable.index),
    }
    setAgentDebugger(controls)
    return () => setAgentDebugger(null)
  }, [store, debuggerPort, simulator])
}

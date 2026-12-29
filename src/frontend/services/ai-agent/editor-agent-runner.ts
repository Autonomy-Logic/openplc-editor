import type { AgentHistoryLocation } from '../../../middleware/shared/ports/agent-history'
import type { AgentSessionTransport } from '../../../middleware/shared/ports/agent-session-transport'
import {
  type AgentTurnRunner,
  getAgentTurnRunner,
  setAgentTurnRunner,
} from '../../../middleware/shared/ports/agent-turn-runner'
import type { OpenPLCStore } from '../../store'
import { onAgentSessionEnd } from '../../store/slices/ai-shell'
import { newUuid } from '../../utils/new-uuid'
import { buildAgentPrompt } from '../ai-shell/agent-prompt'
import { agentShellSession } from '../ai-shell/session'
import { type AgentSessionRunner, createAgentSessionRunner } from './agent-session'

/** Where a project's agent conversations are kept, by its `project.meta.path`. */
export type AgentHistoryLocator = (projectPath: string) => AgentHistoryLocation

/** Without a history port the editor keeps nothing itself, and Edge is never asked to. */
const NO_HISTORY: AgentHistoryLocator = () => ({ storage: 'client' })

/** The signed-in account of each store, as the chat panel last saw it. */
const accounts = new WeakMap<OpenPLCStore, string | null>()

/**
 * The session runner bound to `store`'s project, account and agent shell. Its session closes when the project's
 * agent session ends (the project closed or another opened).
 */
export function createEditorAgentRunner(
  store: OpenPLCStore,
  transport: AgentSessionTransport,
  editorVersion: string,
  locate: AgentHistoryLocator = NO_HISTORY,
): AgentSessionRunner {
  const created = createAgentSessionRunner({
    transport,
    editorVersion,
    location: () => locate(store.getState().project.meta.path),
    project: () => store.getState().project.meta.path,
    account: () => accounts.get(store) ?? null,
    exec: (command) => agentShellSession(store).run(command),
    prompt: ({ web }) => {
      const { skills } = agentShellSession(store).shell
      return { systemPrompt: buildAgentPrompt(store, skills, { web }), skillsVersion: skills.version }
    },
    newId: newUuid,
  })
  const stopListening = onAgentSessionEnd(store, created.endSession)
  return {
    ...created,
    dispose: () => {
      stopListening()
      created.dispose()
    },
  }
}

const registered = new WeakMap<OpenPLCStore, { session: AgentSessionRunner; account: string | null }>()
const edgeRunners = new WeakSet<AgentTurnRunner>()

/** True when `runner` is the Autonomy Edge session runner of some store, not another runner such as a local one. */
export function isEdgeAgentRunner(runner: AgentTurnRunner | null): boolean {
  return runner !== null && edgeRunners.has(runner)
}

/**
 * Registers the Edge runner for `store` when the account may use the agent, and clears it when it may not. A runner
 * registered by something else, such as a local development one, is left in place.
 */
export function applyAgentEntitlement(
  store: OpenPLCStore,
  transport: AgentSessionTransport,
  allowed: boolean,
  editorVersion: string,
  locate: AgentHistoryLocator = NO_HISTORY,
): void {
  const current = getAgentTurnRunner()
  const own = registered.get(store)?.session
  if (!allowed) {
    clearAgentRunner(store)
    return
  }
  if (current !== null && current !== own?.runner) return
  if (own && current === own.runner) return
  const created = own ?? createEditorAgentRunner(store, transport, editorVersion, locate)
  registered.set(store, { session: created, account: accounts.get(store) ?? null })
  edgeRunners.add(created.runner)
  setAgentTurnRunner(created.runner)
}

/** Unregisters and closes the Edge runner of `store`, if it has one. */
function clearAgentRunner(store: OpenPLCStore): void {
  const own = registered.get(store)?.session
  if (own && getAgentTurnRunner() === own.runner) setAgentTurnRunner(null)
  own?.dispose()
  registered.delete(store)
}

/**
 * Records the signed-in account of `store`. When the Edge runner was registered for another account it is closed and
 * unregistered; an account learned where none was known keeps it. True when the caller must start over: end the
 * conversation on screen and read the new account's entitlements.
 */
export function setAgentAccount(store: OpenPLCStore, account: string | null): boolean {
  const before = accounts.get(store) ?? null
  accounts.set(store, account)
  if (before === account) return false
  const own = registered.get(store)
  if (own && own.account === null && before === null) {
    registered.set(store, { ...own, account })
    return false
  }
  if (own) clearAgentRunner(store)
  return before !== null || own !== undefined
}

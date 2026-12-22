import type { AgentHistoryLocation } from '../../../middleware/shared/ports/agent-history'
import type { AgentSessionTransport } from '../../../middleware/shared/ports/agent-session-transport'
import {
  type AgentTurnRunner,
  getAgentTurnRunner,
  setAgentTurnRunner,
} from '../../../middleware/shared/ports/agent-turn-runner'
import type { OpenPLCStore } from '../../store'
import { newUuid } from '../../utils/new-uuid'
import { buildAgentPrompt } from '../ai-shell/agent-prompt'
import { agentShellSession } from '../ai-shell/session'
import { type AgentSessionRunner, createAgentSessionRunner } from './agent-session'

/** Where a project's agent conversations are kept, by its `project.meta.path`. */
export type AgentHistoryLocator = (projectPath: string) => AgentHistoryLocation

/** Without a history port the editor keeps nothing itself, and Edge is never asked to. */
const NO_HISTORY: AgentHistoryLocator = () => ({ storage: 'client' })

/** The session runner bound to `store`'s project and agent shell. */
export function createEditorAgentRunner(
  store: OpenPLCStore,
  transport: AgentSessionTransport,
  editorVersion: string,
  locate: AgentHistoryLocator = NO_HISTORY,
): AgentSessionRunner {
  return createAgentSessionRunner({
    transport,
    editorVersion,
    location: () => locate(store.getState().project.meta.path),
    exec: (command) => agentShellSession(store).run(command),
    prompt: ({ web }) => {
      const { skills } = agentShellSession(store).shell
      return { systemPrompt: buildAgentPrompt(store, skills, { web }), skillsVersion: skills.version }
    },
    newId: newUuid,
  })
}

const registered = new WeakMap<OpenPLCStore, AgentSessionRunner>()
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
  const own = registered.get(store)
  if (!allowed) {
    if (own && current === own.runner) setAgentTurnRunner(null)
    own?.dispose()
    registered.delete(store)
    return
  }
  if (current !== null && current !== own?.runner) return
  if (own && current === own.runner) return
  const created = own ?? createEditorAgentRunner(store, transport, editorVersion, locate)
  registered.set(store, created)
  edgeRunners.add(created.runner)
  setAgentTurnRunner(created.runner)
}

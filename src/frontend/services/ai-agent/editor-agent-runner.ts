import type { AgentSessionTransport } from '../../../middleware/shared/ports/agent-session-transport'
import {
  type AgentTurnRunner,
  getAgentTurnRunner,
  setAgentTurnRunner,
} from '../../../middleware/shared/ports/agent-turn-runner'
import { isRemoteProjectPath } from '../../../middleware/shared/ports/types'
import type { OpenPLCStore } from '../../store'
import { newUuid } from '../../utils/new-uuid'
import { buildAgentPrompt } from '../ai-shell/agent-prompt'
import { agentShellSession } from '../ai-shell/session'
import { type AgentSessionRunner, createAgentSessionRunner } from './agent-session'

/** The session runner bound to `store`'s project and agent shell. */
export function createEditorAgentRunner(
  store: OpenPLCStore,
  transport: AgentSessionTransport,
  editorVersion: string,
): AgentSessionRunner {
  return createAgentSessionRunner({
    transport,
    editorVersion,
    projectId: () => {
      const path = store.getState().project.meta.path
      return isRemoteProjectPath(path) ? path : undefined
    },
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
  const created = own ?? createEditorAgentRunner(store, transport, editorVersion)
  registered.set(store, created)
  edgeRunners.add(created.runner)
  setAgentTurnRunner(created.runner)
}

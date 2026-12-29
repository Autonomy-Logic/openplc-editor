/**
 * Desktop mechanisms of the agent history: files under the settings folder through the main process, and Edge's
 * conversation endpoints for Edge projects. The shared port decides where each project's history lives.
 */
import { createAgentHistoryPort } from '../../../backend/shared/ai-agent/agent-history/agent-history-port'
import type { AgentHistoryCloud, AgentHistoryFiles, AgentHistoryPort } from '../../shared/ports/agent-history'

type Outcome<T> = { ok: true; value: T } | { ok: false; error: string }

async function call<T>(name: string, run: (() => Promise<Outcome<T>>) | undefined): Promise<T> {
  if (!run) throw new Error(`The agent history is unavailable in this build of the editor (${name} is missing).`)
  const outcome = await run()
  if (!outcome.ok) throw new Error(outcome.error)
  return outcome.value
}

function editorAgentHistoryFiles(): AgentHistoryFiles {
  const { bridge } = window
  return {
    read: (path) => call('agent-history:read', bridge.agentHistoryRead && (() => bridge.agentHistoryRead(path))),
    write: (path, data) =>
      call('agent-history:write', bridge.agentHistoryWrite && (() => bridge.agentHistoryWrite(path, data))),
    remove: (path) =>
      call('agent-history:remove', bridge.agentHistoryRemove && (() => bridge.agentHistoryRemove(path))),
    removeTree: (path) =>
      call('agent-history:remove-tree', bridge.agentHistoryRemoveTree && (() => bridge.agentHistoryRemoveTree(path))),
    list: (path) => call('agent-history:list', bridge.agentHistoryList && (() => bridge.agentHistoryList(path))),
  }
}

export function createEditorAgentHistoryAdapter(cloud: AgentHistoryCloud | undefined): AgentHistoryPort {
  const { bridge } = window
  return createAgentHistoryPort({
    isEdgeProject: () => true,
    cloud,
    files: editorAgentHistoryFiles(),
    localProjectLocation: (projectPath) => projectPath,
    locationExists: (location) =>
      call(
        'agent-history:location-exists',
        bridge.agentHistoryLocationExists && (() => bridge.agentHistoryLocationExists(location)),
      ),
  })
}

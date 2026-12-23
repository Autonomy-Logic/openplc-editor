/** The agent history port on top of a platform's mechanisms: cloud stores for Edge projects, client stores else. */
import type {
  AgentHistoryLocation,
  AgentHistoryMechanisms,
  AgentHistoryPort,
} from '../../../../middleware/shared/ports/agent-history'
import { isRemoteProjectPath } from '../../../../middleware/shared/ports/types'
import { createClientAgentHistoryStore } from './client-history-store'
import { createCloudAgentHistoryStore } from './cloud-history-store'

const EDGE_ID = /^[A-Za-z0-9_-]{1,64}$/

export function createAgentHistoryPort(mechanisms: AgentHistoryMechanisms): AgentHistoryPort {
  const locate = (projectPath: string): AgentHistoryLocation =>
    mechanisms.cloud !== undefined &&
    isRemoteProjectPath(projectPath) &&
    EDGE_ID.test(projectPath) &&
    mechanisms.isEdgeProject(projectPath)
      ? { storage: 'cloud', projectId: projectPath }
      : { storage: 'client' }

  return {
    locate,
    open(scope) {
      const location = locate(scope.projectPath)
      if (location.storage === 'cloud' && mechanisms.cloud) {
        return createCloudAgentHistoryStore(mechanisms.cloud, location.projectId)
      }
      return createClientAgentHistoryStore(mechanisms, scope)
    },
  }
}

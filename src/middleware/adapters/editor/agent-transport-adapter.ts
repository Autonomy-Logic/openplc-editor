/**
 * Desktop mechanisms of the agent session: the ticket comes through the main process, which holds the account's
 * token; the socket opens from the renderer with socket.io.
 */
import { openAgentSocket } from '../../../backend/shared/ai-agent/agent-socket'
import type { AgentSessionTransport, AgentTicketResponse } from '../../shared/ports/agent-session-transport'

export function createEditorAgentTransport(): AgentSessionTransport {
  return {
    editorKind: 'desktop',
    async requestTicket(): Promise<AgentTicketResponse> {
      const { bridge } = window
      if (typeof bridge.edgeAiAgentTicket !== 'function') {
        throw new Error('The assistant is unavailable in this build of the editor (edge-ai:agent-ticket is missing).')
      }
      const result = await bridge.edgeAiAgentTicket()
      if (!result.ok) throw new Error(result.failure.message)
      return result.data
    },
    openSocket: openAgentSocket,
  }
}

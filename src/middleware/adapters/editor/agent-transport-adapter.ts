/**
 * Desktop mechanisms of the agent session: the ticket comes through the main process, which holds the account's
 * token; the socket opens from the renderer with socket.io.
 */
import { io } from 'socket.io-client'

import type {
  AgentSessionTransport,
  AgentSocketHandlers,
  AgentSocketOptions,
  AgentTicketResponse,
} from '../../shared/ports/agent-session-transport'
import { AGENT_SOCKET_EVENT } from '../../shared/utils/agent-protocol/agent-protocol'

/** Opens one socket.io connection that never reconnects by itself: every connection needs a new ticket. */
export function openAgentSocket(options: AgentSocketOptions, handlers: AgentSocketHandlers) {
  const socket = io(options.url, {
    path: options.path,
    auth: { ticket: options.ticket },
    transports: ['websocket'],
    reconnection: false,
    forceNew: true,
  })
  let opened = false
  socket.on('connect', () => {
    opened = true
    handlers.onOpen()
  })
  socket.on('connect_error', (error: Error) => handlers.onError(error.message))
  socket.on(AGENT_SOCKET_EVENT, (payload: unknown) => handlers.onMessage(payload))
  socket.on('disconnect', (reason: string) => {
    if (opened) handlers.onClose(reason)
  })
  return {
    send: (message: object) => {
      socket.emit(AGENT_SOCKET_EVENT, message)
    },
    close: () => {
      socket.removeAllListeners()
      socket.disconnect()
    },
  }
}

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

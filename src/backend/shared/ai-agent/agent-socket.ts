/**
 * The agent session socket: one socket.io connection to the agent gateway, opened with a ticket in the query string of
 * the WebSocket handshake. It never reconnects by itself, because every connection needs a new single-use ticket.
 */
import { io } from 'socket.io-client'

import type {
  AgentSocket,
  AgentSocketHandlers,
  AgentSocketOptions,
} from '../../../middleware/shared/ports/agent-session-transport'
import { AGENT_SOCKET_EVENT } from '../../../middleware/shared/utils/agent-protocol/agent-protocol'

export function openAgentSocket(options: AgentSocketOptions, handlers: AgentSocketHandlers): AgentSocket {
  const socket = io(options.url, {
    path: options.path,
    query: { ticket: options.ticket },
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
    send: (message) => {
      socket.emit(AGENT_SOCKET_EVENT, message)
    },
    close: () => {
      socket.removeAllListeners()
      socket.disconnect()
    },
  }
}

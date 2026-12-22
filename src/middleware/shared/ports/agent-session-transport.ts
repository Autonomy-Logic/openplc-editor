/**
 * The platform mechanisms behind the agent session: asking Autonomy Edge for a session ticket and opening the
 * socket the ticket admits. The session logic on top of them is shared.
 */

/** Edge's answer to the ticket request, as received: the HTTP status and the parsed JSON body (null when none). */
export interface AgentTicketResponse {
  status: number
  body: unknown
  /** Origin of the agent socket, such as `https://api.example.com`. */
  socketUrl: string
}

export interface AgentSocketOptions {
  /** The origin from the ticket response. */
  url: string
  /** The socket.io path. */
  path: string
  ticket: string
}

export interface AgentSocketHandlers {
  /** The connection opened. */
  onOpen: () => void
  /** One message arrived on the protocol event, as received. */
  onMessage: (payload: unknown) => void
  /**
   * The connection was refused or could not be made. A refused ticket fails the handshake itself, so `message` is the
   * transport's, such as `websocket error`; it is `unauthorized` when the account check at connect fails.
   */
  onError: (message: string) => void
  /** An open connection closed. */
  onClose: (reason: string) => void
}

/** One socket.io connection; it never reconnects by itself. */
export interface AgentSocket {
  /** Sends one protocol message on the protocol event. */
  send: (message: object) => void
  close: () => void
}

export interface AgentSessionTransport {
  /** Which editor opens the session. */
  editorKind: 'web' | 'desktop'
  /** `POST /ai/agent/tickets` with the account's session. Rejects only when Edge could not be reached. */
  requestTicket: () => Promise<AgentTicketResponse>
  /** Opens a socket; handlers are called until `close` or `onClose`. */
  openSocket: (options: AgentSocketOptions, handlers: AgentSocketHandlers) => AgentSocket
}

import type { AgentTicketResponse } from '../../../middleware/shared/ports/agent-session-transport'
import {
  AGENT_PROTOCOL_VERSION,
  AGENT_SOCKET_PATH,
} from '../../../middleware/shared/utils/agent-protocol/agent-protocol'

/** A refusal the chat shows: `code` names the reason, `message` is for the user. */
export interface AgentFailure {
  code: string
  message: string
}

export type AgentTicket = { ok: true; ticket: string; path: string; url: string } | { ok: false; failure: AgentFailure }

export const SIGNED_OUT: AgentFailure = {
  code: 'signed_out',
  message: 'Sign in to Autonomy Edge to use the assistant.',
}

export const UNREACHABLE: AgentFailure = {
  code: 'unreachable',
  message: 'Autonomy Edge could not be reached. Check your connection and try again.',
}

const OUTDATED: AgentFailure = {
  code: 'unsupported_protocol',
  message: 'This editor is out of date. Update it to use the assistant.',
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Edge answers either the ticket itself or `{ statusCode, data: ticket }`. */
function ticketBody(body: unknown): Record<string, unknown> | null {
  if (!isRecord(body)) return null
  if (typeof body.ticket === 'string') return body
  return isRecord(body.data) ? body.data : null
}

function failureForStatus(status: number): AgentFailure {
  switch (status) {
    case 401:
      return SIGNED_OUT
    case 403:
      return { code: 'assistant_unavailable', message: 'The assistant is not available for this account.' }
    case 429:
      return {
        code: 'rate_limit_exceeded',
        message: 'Too many attempts to reach the assistant. Wait a minute and try again.',
      }
    case 503:
      return { code: 'assistant_unavailable', message: 'The assistant is unavailable right now. Try again later.' }
    default:
      return {
        code: 'assistant_unavailable',
        message: `The assistant could not be reached (Autonomy Edge answered ${status}).`,
      }
  }
}

/** Reads Edge's answer to `POST /ai/agent/tickets`. */
export function readAgentTicket(response: AgentTicketResponse): AgentTicket {
  if (response.status < 200 || response.status >= 300) return { ok: false, failure: failureForStatus(response.status) }
  const body = ticketBody(response.body)
  const ticket = body?.ticket
  if (!body || typeof ticket !== 'string' || ticket.length === 0) {
    return {
      ok: false,
      failure: { code: 'assistant_unavailable', message: 'Autonomy Edge sent an unreadable answer.' },
    }
  }
  if (body.protocol !== AGENT_PROTOCOL_VERSION) return { ok: false, failure: OUTDATED }
  const path =
    typeof body.socketPath === 'string' && body.socketPath.startsWith('/') ? body.socketPath : AGENT_SOCKET_PATH
  return { ok: true, ticket, path, url: response.socketUrl }
}

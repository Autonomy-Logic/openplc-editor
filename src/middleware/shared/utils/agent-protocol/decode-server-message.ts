/**
 * Decoder for the messages the agent runner sends to the editor (protocol version 1). Every field the editor reads is
 * type-checked; unknown message types and values of the wrong type are refused. Additions are tolerated: unknown
 * fields are ignored, unknown tiers are dropped from `models` and unknown error codes become {@link UNKNOWN_ERROR_CODE}.
 */
import {
  AGENT_LIMITS,
  AGENT_TIERS,
  type AgentErrorCode,
  type AgentTranscript,
  type DecodeResult,
  type ServerToEditorMessage,
  type SessionErrorMessage,
  type SessionReadyMessage,
  type TurnDoneMessage,
  type TurnEventMessage,
} from './agent-protocol'

const AGENT_ERROR_CODES: readonly AgentErrorCode[] = [
  'insufficient_credits',
  'subscription_inactive',
  'subscription_past_due',
  'rate_limit_exceeded',
  'unsupported_protocol',
  'turn_in_progress',
  'invalid_message',
  'session_not_started',
  'conversation_not_found',
  'assistant_unavailable',
  'agent_failed',
  'project_forbidden',
  'transcript_rejected',
  'too_many_sessions',
  'queue_full',
]

/** The code an error code this editor does not know is read as. */
export const UNKNOWN_ERROR_CODE: AgentErrorCode = 'agent_failed'

type Fields = Record<string, unknown>

class ServerDecodeError extends Error {}

function fail(reason: string): never {
  throw new ServerDecodeError(reason)
}

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function record(value: unknown, where: string): Fields {
  if (!isRecord(value)) fail(`${where} must be an object`)
  return value
}

function text(value: Fields, key: string): string {
  const field = value[key]
  if (typeof field !== 'string') fail(`${key} must be a string`)
  return field
}

function optionalText(value: Fields, key: string): string | undefined {
  return value[key] === undefined ? undefined : text(value, key)
}

function nonEmpty(value: Fields, key: string): string {
  const field = text(value, key)
  if (field.length === 0) fail(`${key} must not be empty`)
  return field
}

function finite(value: Fields, key: string): number {
  const field = value[key]
  if (typeof field !== 'number' || !Number.isFinite(field)) fail(`${key} must be a number`)
  return field
}

function errorCode(value: Fields, key: string): AgentErrorCode {
  const field = text(value, key)
  return AGENT_ERROR_CODES.find((code) => code === field) ?? UNKNOWN_ERROR_CODE
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/

function decodeTranscript(raw: unknown): AgentTranscript {
  const transcript = record(raw, 'transcript')
  const sessionId = text(transcript, 'sessionId')
  if (!ID_PATTERN.test(sessionId)) fail('transcript.sessionId is not an id')
  const data = nonEmpty(transcript, 'data')
  if (data.length % 4 !== 0 || !BASE64_PATTERN.test(data)) fail('transcript.data is not base64')
  if (data.length > Math.ceil(AGENT_LIMITS.maxTranscriptBytes / 3) * 4) fail('transcript.data is too large')
  return { sessionId, data }
}

function decodeSessionReady(raw: Fields): SessionReadyMessage {
  const models = raw.models
  if (!Array.isArray(models)) fail('models must be an array')
  const message: SessionReadyMessage = {
    type: 'session.ready',
    balance: finite(raw, 'balance'),
    models: models.flatMap((model: unknown) => AGENT_TIERS.filter((tier) => tier === model)),
  }
  if (raw.conversationId !== undefined) message.conversationId = nonEmpty(raw, 'conversationId')
  return message
}

function decodeSessionError(raw: Fields): SessionErrorMessage {
  const error = record(raw.error, 'error')
  return { type: 'session.error', error: { message: text(error, 'message'), code: errorCode(error, 'code') } }
}

function decodeEvent(raw: Fields): TurnEventMessage {
  const turn = nonEmpty(raw, 'turn')
  const present = ['text', 'command', 'activity', 'error'].filter((key) => raw[key] !== undefined)
  if (present.length !== 1) fail('event must carry exactly one of text, command, activity and error')
  if (raw.text !== undefined) return { type: 'event', turn, text: text(raw, 'text') }
  if (raw.command !== undefined) {
    const command = record(raw.command, 'command')
    const description = optionalText(command, 'description')
    return {
      type: 'event',
      turn,
      command: { command: text(command, 'command'), ...(description !== undefined ? { description } : {}) },
    }
  }
  if (raw.activity !== undefined) {
    const activity = record(raw.activity, 'activity')
    return { type: 'event', turn, activity: { description: text(activity, 'description') } }
  }
  const error = record(raw.error, 'error')
  const message = text(error, 'message')
  return {
    type: 'event',
    turn,
    error: error.code === undefined ? { message } : { message, code: errorCode(error, 'code') },
  }
}

function decodeTurnDone(raw: Fields): TurnDoneMessage {
  const usage = record(raw.usage, 'usage')
  const note = optionalText(raw, 'note')
  return {
    type: 'turn.done',
    turn: nonEmpty(raw, 'turn'),
    ...(note !== undefined ? { note } : {}),
    usage: { credits: finite(usage, 'credits'), tokens: finite(usage, 'tokens') },
    balance: finite(raw, 'balance'),
    ...(raw.transcript !== undefined ? { transcript: decodeTranscript(raw.transcript) } : {}),
  }
}

function decode(raw: unknown): ServerToEditorMessage {
  const message = record(raw, 'message')
  switch (message.type) {
    case 'session.ready':
      return decodeSessionReady(message)
    case 'session.error':
      return decodeSessionError(message)
    case 'turn.queued':
      return { type: 'turn.queued', turn: nonEmpty(message, 'turn'), position: finite(message, 'position') }
    case 'turn.started':
      return {
        type: 'turn.started',
        turn: nonEmpty(message, 'turn'),
        conversationId: nonEmpty(message, 'conversationId'),
      }
    case 'rpc.exec':
      return {
        type: 'rpc.exec',
        id: nonEmpty(message, 'id'),
        turn: nonEmpty(message, 'turn'),
        command: text(message, 'command'),
      }
    case 'event':
      return decodeEvent(message)
    case 'turn.done':
      return decodeTurnDone(message)
    default:
      return fail('unknown message type')
  }
}

/** Validates a message from the agent runner. */
export function decodeServerMessage(raw: unknown): DecodeResult<ServerToEditorMessage> {
  try {
    return { ok: true, message: decode(raw) }
  } catch (error) {
    if (error instanceof ServerDecodeError) return { ok: false, error: error.message }
    throw error
  }
}

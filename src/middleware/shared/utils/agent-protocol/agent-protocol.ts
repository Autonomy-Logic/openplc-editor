/**
 * Agent session wire protocol, version 1, between the editor and the agent
 * runner. Every message travels as the payload of the socket.io event
 * {@link AGENT_SOCKET_EVENT}, both ways. This file has no imports so the
 * editors can copy it verbatim.
 */

export const AGENT_PROTOCOL_VERSION = 1

/** The socket.io event that carries every protocol message. */
export const AGENT_SOCKET_EVENT = 'agent'

/** The socket.io path of the agent gateway. */
export const AGENT_SOCKET_PATH = '/agent-socket'

/** Model tiers shown to the user as Basic, Medium and Advanced. */
export const AGENT_TIERS = ['basic', 'medium', 'advanced'] as const
export type AgentTier = (typeof AGENT_TIERS)[number]
export const DEFAULT_AGENT_TIER: AgentTier = 'medium'

export const AGENT_ATTACHMENT_MEDIA_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
] as const
export type AgentAttachmentMediaType = (typeof AGENT_ATTACHMENT_MEDIA_TYPES)[number]

export const AGENT_EDITOR_KINDS = ['web', 'desktop'] as const
export type AgentEditorKind = (typeof AGENT_EDITOR_KINDS)[number]

/** Who keeps the history: the Edge backend (`cloud`) or the editor (`client`). */
export const AGENT_STORAGE_MODES = ['cloud', 'client'] as const
export type AgentStorage = (typeof AGENT_STORAGE_MODES)[number]

/** Limits the server enforces on inbound messages. */
export const AGENT_LIMITS = {
  maxAttachments: 5,
  maxAttachmentBytes: 10 * 1024 * 1024,
  maxAttachmentNameLength: 255,
  maxPromptLength: 200_000,
  maxSystemPromptLength: 200_000,
  maxIdLength: 64,
  maxVersionLength: 64,
  /** Each of stdout and stderr of an rpc.result; the agent sees at most 30,000 characters of each. */
  maxRpcOutputLength: 2_000_000,
  /** Gzip-compressed transcript, decoded from base64. */
  maxTranscriptBytes: 8 * 1024 * 1024,
  /** The same transcript once decompressed. */
  maxTranscriptDecompressedBytes: 64 * 1024 * 1024,
} as const

/** A file the model reads itself, base64 encoded. */
export interface AgentAttachment {
  name: string
  mediaType: AgentAttachmentMediaType
  data: string
}

/** An agent transcript held by the editor: base64 of the gzip-compressed JSONL. */
export interface AgentTranscript {
  sessionId: string
  data: string
}

// ---------------------------------------------------------------- editor to server

export interface SessionStartMessage {
  type: 'session.start'
  protocol: number
  editor: { kind: AgentEditorKind; version: string }
  storage: AgentStorage
  /** Edge project id; required for `cloud`, absent for `client`. */
  projectId?: string
  /** Continues an agent conversation. */
  conversationId?: string
  /** `client` only, with `conversationId`: the transcript the editor stored. */
  transcript?: AgentTranscript
}

export interface TurnStartMessage {
  type: 'turn.start'
  /** Editor-chosen id of the turn, echoed on every message about it. */
  turn: string
  prompt: string
  systemPrompt: string
  skillsVersion: string
  model: AgentTier
  /** Web search and page reading. */
  web: boolean
  /** Starts a new conversation instead of continuing the current one. */
  fresh: boolean
  attachments: AgentAttachment[]
}

export interface TurnCancelMessage {
  type: 'turn.cancel'
  turn: string
}

export interface RpcResultMessage {
  type: 'rpc.result'
  id: string
  stdout: string
  stderr: string
  exitCode: number
}

export type EditorToServerMessage = SessionStartMessage | TurnStartMessage | TurnCancelMessage | RpcResultMessage

// ---------------------------------------------------------------- server to editor

export type AgentErrorCode =
  | 'insufficient_credits'
  | 'subscription_inactive'
  | 'subscription_past_due'
  | 'rate_limit_exceeded'
  | 'unsupported_protocol'
  | 'turn_in_progress'
  | 'invalid_message'
  | 'session_not_started'
  | 'conversation_not_found'
  | 'assistant_unavailable'
  | 'agent_failed'
  | 'project_forbidden'
  | 'transcript_rejected'
  | 'too_many_sessions'
  | 'queue_full'

export interface SessionReadyMessage {
  type: 'session.ready'
  conversationId?: string
  /** Credits available to the user. */
  balance: number
  models: AgentTier[]
}

/** A problem with the session itself, not with a turn. The server may close the socket after it. */
export interface SessionErrorMessage {
  type: 'session.error'
  error: { message: string; code: AgentErrorCode }
}

export interface TurnQueuedMessage {
  type: 'turn.queued'
  turn: string
  /** 1 for the next turn to start; sent again when it changes. */
  position: number
}

export interface TurnStartedMessage {
  type: 'turn.started'
  turn: string
  conversationId: string
}

export interface RpcExecMessage {
  type: 'rpc.exec'
  id: string
  /** The turn the command belongs to. */
  turn: string
  command: string
}

/** Exactly one of `text`, `command`, `activity` and `error` is set. */
export interface TurnEventMessage {
  type: 'event'
  turn: string
  text?: string
  command?: { command: string; description?: string }
  activity?: { description: string }
  error?: { message: string; code?: AgentErrorCode }
}

export interface TurnDoneMessage {
  type: 'turn.done'
  turn: string
  note?: string
  usage: { credits: number; tokens: number }
  balance: number
  /** `client` storage: the transcript after the turn, to store with the chat. */
  transcript?: AgentTranscript
}

export type ServerToEditorMessage =
  | SessionReadyMessage
  | SessionErrorMessage
  | TurnQueuedMessage
  | TurnStartedMessage
  | RpcExecMessage
  | TurnEventMessage
  | TurnDoneMessage

// ---------------------------------------------------------------- validation

export type DecodeResult<T> = { ok: true; message: T } | { ok: false; error: string }

type Fields = Record<string, unknown>

class DecodeError extends Error {}

function fail(reason: string): never {
  throw new DecodeError(reason)
}

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function onlyKeys(value: Fields, allowed: readonly string[], where: string) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(`${where}: unknown field "${key}"`)
  }
}

function str(value: Fields, key: string, max: number, opts: { min?: number } = {}): string {
  const field = value[key]
  if (typeof field !== 'string') fail(`${key} must be a string`)
  if (field.length < (opts.min ?? 0)) fail(`${key} is too short`)
  if (field.length > max) fail(`${key} is longer than ${max} characters`)
  return field
}

function bool(value: Fields, key: string): boolean {
  const field = value[key]
  if (typeof field !== 'boolean') fail(`${key} must be a boolean`)
  return field
}

function oneOf<T extends string>(value: Fields, key: string, options: readonly T[]): T {
  const field = value[key]
  const match = options.find((option) => option === field)
  if (match === undefined) fail(`${key} must be one of ${options.join(', ')}`)
  return match
}

const ID_PATTERN = /^[A-Za-z0-9_-]+$/

function id(value: Fields, key: string): string {
  const field = str(value, key, AGENT_LIMITS.maxIdLength, { min: 1 })
  if (!ID_PATTERN.test(field)) fail(`${key} has characters outside A-Z, a-z, 0-9, _ and -`)
  return field
}

function optionalId(value: Fields, key: string): string | undefined {
  return value[key] === undefined ? undefined : id(value, key)
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/

/** Decoded size in bytes of a base64 string. */
export function base64DecodedBytes(data: string): number {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  return Math.floor((data.length * 3) / 4) - padding
}

function base64(value: Fields, key: string, maxBytes: number, where: string): string {
  const maxChars = Math.ceil(maxBytes / 3) * 4
  const data = str(value, key, maxChars, { min: 1 })
  if (data.length % 4 !== 0 || !BASE64_PATTERN.test(data)) {
    fail(`${where} is not base64`)
  }
  if (base64DecodedBytes(data) > maxBytes) {
    fail(`${where} is larger than ${maxBytes} bytes`)
  }
  return data
}

function transcript(raw: unknown): AgentTranscript {
  if (!isRecord(raw)) fail('transcript must be an object')
  onlyKeys(raw, ['sessionId', 'data'], 'transcript')
  return {
    sessionId: id(raw, 'sessionId'),
    data: base64(raw, 'data', AGENT_LIMITS.maxTranscriptBytes, 'transcript.data'),
  }
}

function attachment(raw: unknown, index: number): AgentAttachment {
  if (!isRecord(raw)) fail(`attachments[${index}] must be an object`)
  onlyKeys(raw, ['name', 'mediaType', 'data'], `attachments[${index}]`)
  const name = str(raw, 'name', AGENT_LIMITS.maxAttachmentNameLength, {
    min: 1,
  })
  const mediaType = oneOf(raw, 'mediaType', AGENT_ATTACHMENT_MEDIA_TYPES)
  const data = base64(raw, 'data', AGENT_LIMITS.maxAttachmentBytes, `attachments[${index}].data`)
  return { name, mediaType, data }
}

function decodeSessionStart(raw: Fields): SessionStartMessage {
  onlyKeys(raw, ['type', 'protocol', 'editor', 'storage', 'projectId', 'conversationId', 'transcript'], 'session.start')
  const protocol = raw.protocol
  if (typeof protocol !== 'number' || !Number.isInteger(protocol)) fail('protocol must be an integer')
  const editorRaw = raw.editor
  if (!isRecord(editorRaw)) fail('editor must be an object')
  onlyKeys(editorRaw, ['kind', 'version'], 'editor')
  const message: SessionStartMessage = {
    type: 'session.start',
    protocol,
    editor: {
      kind: oneOf(editorRaw, 'kind', AGENT_EDITOR_KINDS),
      version: str(editorRaw, 'version', AGENT_LIMITS.maxVersionLength, {
        min: 1,
      }),
    },
    storage: oneOf(raw, 'storage', AGENT_STORAGE_MODES),
  }
  const projectId = optionalId(raw, 'projectId')
  const conversationId = optionalId(raw, 'conversationId')
  const held = raw.transcript === undefined ? undefined : transcript(raw.transcript)
  if (message.storage === 'cloud') {
    if (projectId === undefined) fail('cloud storage needs projectId')
    if (held !== undefined) fail('cloud storage takes no transcript')
  } else if (projectId !== undefined) {
    fail('client storage takes no projectId')
  }
  if (held !== undefined && conversationId === undefined) {
    fail('transcript needs conversationId')
  }
  if (projectId !== undefined) message.projectId = projectId
  if (conversationId !== undefined) message.conversationId = conversationId
  if (held !== undefined) message.transcript = held
  return message
}

function decodeTurnStart(raw: Fields): TurnStartMessage {
  onlyKeys(
    raw,
    ['type', 'turn', 'prompt', 'systemPrompt', 'skillsVersion', 'model', 'web', 'fresh', 'attachments'],
    'turn.start',
  )
  const attachmentsRaw = raw.attachments
  if (!Array.isArray(attachmentsRaw)) fail('attachments must be an array')
  if (attachmentsRaw.length > AGENT_LIMITS.maxAttachments) {
    fail(`at most ${AGENT_LIMITS.maxAttachments} attachments`)
  }
  return {
    type: 'turn.start',
    turn: id(raw, 'turn'),
    prompt: str(raw, 'prompt', AGENT_LIMITS.maxPromptLength, { min: 1 }),
    systemPrompt: str(raw, 'systemPrompt', AGENT_LIMITS.maxSystemPromptLength),
    skillsVersion: str(raw, 'skillsVersion', AGENT_LIMITS.maxVersionLength),
    model: oneOf(raw, 'model', AGENT_TIERS),
    web: bool(raw, 'web'),
    fresh: bool(raw, 'fresh'),
    attachments: attachmentsRaw.map(attachment),
  }
}

function decodeTurnCancel(raw: Fields): TurnCancelMessage {
  onlyKeys(raw, ['type', 'turn'], 'turn.cancel')
  return { type: 'turn.cancel', turn: id(raw, 'turn') }
}

function decodeRpcResult(raw: Fields): RpcResultMessage {
  onlyKeys(raw, ['type', 'id', 'stdout', 'stderr', 'exitCode'], 'rpc.result')
  const exitCode = raw.exitCode
  if (typeof exitCode !== 'number' || !Number.isInteger(exitCode)) fail('exitCode must be an integer')
  return {
    type: 'rpc.result',
    id: id(raw, 'id'),
    stdout: str(raw, 'stdout', AGENT_LIMITS.maxRpcOutputLength),
    stderr: str(raw, 'stderr', AGENT_LIMITS.maxRpcOutputLength),
    exitCode,
  }
}

/** Validates an inbound message. Unknown types, unknown fields and out-of-range values are refused. */
export function decodeEditorMessage(raw: unknown): DecodeResult<EditorToServerMessage> {
  try {
    if (!isRecord(raw)) fail('message must be an object')
    switch (raw.type) {
      case 'session.start':
        return { ok: true, message: decodeSessionStart(raw) }
      case 'turn.start':
        return { ok: true, message: decodeTurnStart(raw) }
      case 'turn.cancel':
        return { ok: true, message: decodeTurnCancel(raw) }
      case 'rpc.result':
        return { ok: true, message: decodeRpcResult(raw) }
      default:
        return { ok: false, error: 'unknown message type' }
    }
  } catch (error) {
    if (error instanceof DecodeError) return { ok: false, error: error.message }
    throw error
  }
}

/**
 * The agent session with Autonomy Edge: one socket per chat session, opened with a single-use ticket. Sends the chat's
 * turns, answers the agent's shell commands from the editor and turns the runner's messages into the chat's events.
 */
import type { AgentHistoryLocation } from '../../../middleware/shared/ports/agent-history'
import type { AgentSessionTransport, AgentSocket } from '../../../middleware/shared/ports/agent-session-transport'
import type {
  AgentTurnEvent,
  AgentTurnOptions,
  AgentTurnRunner,
  AgentTurnTranscript,
} from '../../../middleware/shared/ports/agent-turn-runner'
import {
  AGENT_LIMITS,
  AGENT_PROTOCOL_VERSION,
  type AgentErrorCode,
  base64DecodedBytes,
  DEFAULT_AGENT_TIER,
  type ServerToEditorMessage,
} from '../../../middleware/shared/utils/agent-protocol/agent-protocol'
import { decodeServerMessage } from '../../../middleware/shared/utils/agent-protocol/decode-server-message'
import { type AgentFailure, type AgentTicket, readAgentTicket, UNREACHABLE } from './agent-ticket'

export interface AgentShellResult {
  stdout: string
  stderr: string
  exitCode: number
}

export interface AgentSessionDeps {
  transport: AgentSessionTransport
  /** The editor's version, sent when the session starts. */
  editorVersion: string
  /** Who keeps the open project's conversations: Edge, under its project id, or the editor. */
  location: () => AgentHistoryLocation
  /** The open project, such as its path; a session belongs to the project it was opened for. */
  project: () => string
  /** The signed-in account's id, null when none is known; a session belongs to the account it was opened for. */
  account: () => string | null
  /** Runs one agent shell command in the editor. */
  exec: (command: string) => Promise<AgentShellResult>
  /** The editor's part of the system prompt and the version of the skills it lists. */
  prompt: (options: { web: boolean }) => { systemPrompt: string; skillsVersion: string }
  /** A new id of `A-Z a-z 0-9 _ -`, at most 64 characters. */
  newId: () => string
  /** How long a stopped turn waits for the runner's own end. */
  stopReportMs?: number
  /** How long opening a session may take. */
  connectTimeoutMs?: number
}

const STOP_REPORT_MS = 8000
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/
const CONNECT_TIMEOUT_MS = 20_000

const STOPPED_COMMAND: AgentShellResult = {
  stdout: '',
  stderr: 'openplc: the turn was stopped; the command did not run\n',
  exitCode: 124,
}

const NO_TURN_COMMAND: AgentShellResult = {
  stdout: '',
  stderr: 'openplc: the turn of this command is not running; the command did not run\n',
  exitCode: 124,
}

const SESSION_CHANGED: AgentFailure = {
  code: 'connection_lost',
  message: 'The project or the account changed, so the assistant session was closed. Send your message again.',
}

/** The event code of a turn whose conversation the editor cannot store under the id the runner gave it. */
export const UNSTORABLE_CONVERSATION = 'invalid_conversation_id'

const UNSTORABLE: AgentFailure = {
  code: UNSTORABLE_CONVERSATION,
  message:
    'The assistant named this conversation with an id the editor cannot store, so it is not kept in the history.',
}

const CONNECTION_LOST: AgentFailure = {
  code: 'connection_lost',
  message: 'The connection to the assistant was lost. Send your message again to continue the conversation.',
}

const CANNOT_CONNECT: AgentFailure = {
  code: 'unreachable',
  message: 'Could not connect to the assistant. Check your connection and try again.',
}

const REFUSED: AgentFailure = {
  code: 'assistant_unavailable',
  message: 'The assistant refused the session. Try again.',
}

/** How many times a failed handshake is tried again, each time with a new ticket. */
const HANDSHAKE_RETRIES = 1

const UNREADABLE: AgentFailure = {
  code: 'invalid_message',
  message: 'The assistant sent a message this editor cannot read. Update the editor if this keeps happening.',
}

const CODE_MESSAGES: Partial<Record<AgentErrorCode, string>> = {
  insufficient_credits: 'You are out of credits. Buy more credits or upgrade your plan to keep using the assistant.',
  subscription_inactive: 'Your subscription is no longer active. Reactivate it to keep using the assistant.',
  subscription_past_due:
    'Your subscription payment is past due. Update your payment details to keep using the assistant.',
  rate_limit_exceeded: 'You have reached the AI usage limit for now. Wait until it resets, or upgrade your plan.',
  unsupported_protocol: 'This editor is out of date. Update it to use the assistant.',
  project_forbidden: 'Your account cannot use the assistant on this project.',
  transcript_rejected:
    'The stored conversation could not be continued, so the assistant starts without it. Your messages are still here.',
  queue_full: 'The assistant is too busy to take your message right now. Try again in a few minutes.',
  too_many_sessions:
    'The assistant is open in too many windows or editors for your account. Close it in one of them and try again.',
}

/** Refusals of `session.start` after which the session still opens, without the conversation it asked for. */
const NOTICE_CODES: readonly AgentErrorCode[] = ['conversation_not_found', 'transcript_rejected']

/** The message the chat shows for an error from the runner. */
export function agentErrorMessage(message: string, code?: AgentErrorCode): string {
  return (code !== undefined ? CODE_MESSAGES[code] : undefined) ?? message
}

/** Cuts a shell output part to the protocol's limit. */
function clip(text: string): string {
  return text.length > AGENT_LIMITS.maxRpcOutputLength ? text.slice(0, AGENT_LIMITS.maxRpcOutputLength) : text
}

/** The events of one turn, in order; ends with the first `done`. */
class TurnEvents {
  private readonly items: AgentTurnEvent[] = []
  private wake: (() => void) | undefined
  private ended = false
  /** Set once the turn was asked to stop; its shell commands no longer run. */
  stopping = false

  push(event: AgentTurnEvent): void {
    if (this.ended) return
    this.items.push(event)
    if (event.type === 'done') this.ended = true
    const resume = this.wake
    this.wake = undefined
    resume?.()
  }

  fail(failure: AgentFailure): void {
    this.push({ type: 'error', message: failure.message, code: failure.code })
    this.push({ type: 'done' })
  }

  async next(): Promise<AgentTurnEvent> {
    for (;;) {
      const event = this.items.shift()
      if (event) return event
      await new Promise<void>((resolve) => (this.wake = resolve))
    }
  }
}

type Ready = { ok: true; balance: number; notice?: AgentFailure } | { ok: false; failure: AgentFailure }

/** One socket and the turns sent on it, for one project and one account. */
class Connection {
  socket: AgentSocket | null = null
  closed = false
  /** The stored conversation the session continues; null until the runner names one. */
  conversationId: string | null
  readonly turns = new Map<string, TurnEvents>()
  readonly ready: Promise<Ready>
  private settle: (ready: Ready) => void = () => undefined
  private settled = false

  constructor(
    conversationId: string | undefined,
    /** The project and account the session was opened for. */
    readonly owner: string,
  ) {
    this.conversationId = conversationId ?? null
    this.ready = new Promise<Ready>((resolve) => (this.settle = resolve))
  }

  resolve(ready: Ready): void {
    if (this.settled) return
    this.settled = true
    this.settle(ready)
  }

  get isReady(): boolean {
    return this.settled
  }

  send(message: object): void {
    if (!this.closed) this.socket?.send(message)
  }
}

export interface AgentSessionRunner {
  runner: AgentTurnRunner
  /** Closes the open session, if any; its open turns end. The next turn opens a new one. */
  endSession: () => void
  /** Closes the session for good; turns still open end. */
  dispose: () => void
}

/** Builds the runner the chat panel registers where the account may use the agent. */
export function createAgentSessionRunner(deps: AgentSessionDeps): AgentSessionRunner {
  const stopReportMs = deps.stopReportMs ?? STOP_REPORT_MS
  const connectTimeoutMs = deps.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
  let current: Connection | null = null
  let disposed = false
  /** A refusal that came before `session.ready` and still let the session open, shown with its first turn. */
  const notices = new WeakMap<Connection, AgentFailure>()

  /** The project, where its conversations are kept, and the account a session opened now would belong to. */
  const ownerNow = (location: AgentHistoryLocation): string =>
    JSON.stringify([deps.project(), location, deps.account()])
  const belongsHere = (connection: Connection): boolean => ownerNow(deps.location()) === connection.owner

  const endConnection = (connection: Connection, failure: AgentFailure): void => {
    if (connection.closed) return
    connection.closed = true
    if (current === connection) current = null
    connection.resolve({ ok: false, failure })
    connection.socket?.close()
    for (const events of connection.turns.values()) events.fail(failure)
    connection.turns.clear()
  }

  /** Runs a command only for a turn of this connection that is registered and not stopping. */
  const answerCommand = async (connection: Connection, id: string, turn: string, command: string): Promise<void> => {
    const events = connection.turns.get(turn)
    let result: AgentShellResult
    if (connection !== current || !belongsHere(connection)) {
      endConnection(connection, SESSION_CHANGED)
      return
    }
    if (events === undefined) {
      result = NO_TURN_COMMAND
    } else if (events.stopping) {
      result = STOPPED_COMMAND
    } else {
      try {
        result = await deps.exec(command)
      } catch (error) {
        result = {
          stdout: '',
          stderr: `openplc: ${error instanceof Error ? error.message : String(error)}\n`,
          exitCode: 1,
        }
      }
    }
    connection.send({
      type: 'rpc.result',
      id,
      stdout: clip(result.stdout),
      stderr: clip(result.stderr),
      exitCode: Number.isInteger(result.exitCode) ? result.exitCode : 1,
    })
  }

  const onMessage = (connection: Connection, message: ServerToEditorMessage): void => {
    switch (message.type) {
      case 'session.ready':
        if (message.conversationId !== undefined && !SESSION_ID.test(message.conversationId)) {
          connection.conversationId = null
          notices.set(connection, UNSTORABLE)
        } else {
          connection.conversationId = message.conversationId ?? null
        }
        connection.resolve({ ok: true, balance: message.balance })
        return
      case 'session.error': {
        const failure = {
          code: message.error.code,
          message: agentErrorMessage(message.error.message, message.error.code),
        }
        if (!connection.isReady) {
          if (NOTICE_CODES.includes(message.error.code)) {
            notices.set(connection, failure)
            return
          }
          endConnection(connection, failure)
          return
        }
        for (const events of connection.turns.values()) events.fail(failure)
        connection.turns.clear()
        return
      }
      case 'rpc.exec':
        void answerCommand(connection, message.id, message.turn, message.command)
        return
      case 'turn.queued':
        connection.turns.get(message.turn)?.push({ type: 'queued', position: message.position })
        return
      case 'turn.started': {
        const events = connection.turns.get(message.turn)
        if (!SESSION_ID.test(message.conversationId)) {
          connection.conversationId = null
          events?.push({ type: 'error', message: UNSTORABLE.message, code: UNSTORABLE.code })
          events?.push({ type: 'started' })
          return
        }
        connection.conversationId = message.conversationId
        events?.push({ type: 'started', conversationId: message.conversationId })
        return
      }
      case 'event': {
        const events = connection.turns.get(message.turn)
        if (!events) return
        if (message.text !== undefined) events.push({ type: 'text', text: message.text })
        else if (message.command !== undefined) {
          const { command, description } = message.command
          events.push(
            description !== undefined ? { type: 'command', command, description } : { type: 'command', command },
          )
        } else if (message.activity !== undefined) {
          events.push({ type: 'activity', description: message.activity.description })
        } else if (message.error !== undefined) {
          const { code } = message.error
          const text = agentErrorMessage(message.error.message, code)
          events.push(code !== undefined ? { type: 'error', message: text, code } : { type: 'error', message: text })
        }
        return
      }
      case 'turn.done': {
        const events = connection.turns.get(message.turn)
        connection.turns.delete(message.turn)
        events?.push({
          type: 'done',
          ...(message.note !== undefined ? { note: message.note } : {}),
          usage: { credits: message.usage.credits, tokens: message.usage.tokens },
          balance: message.balance,
          ...(message.transcript !== undefined
            ? { transcript: { sessionId: message.transcript.sessionId, data: message.transcript.data } }
            : {}),
        })
        return
      }
      default: {
        const exhaustive: never = message
        return exhaustive
      }
    }
  }

  /** The stored transcript a client conversation continues from; none when it cannot be read or is too large. */
  const heldTranscript = async (
    load: (() => Promise<AgentTurnTranscript | null>) | undefined,
  ): Promise<AgentTurnTranscript | undefined> => {
    const held = await load?.().catch(() => null)
    if (!held || !SESSION_ID.test(held.sessionId) || held.data.length === 0) return undefined
    if (held.data.length % 4 !== 0 || !BASE64.test(held.data)) return undefined
    return base64DecodedBytes(held.data) > AGENT_LIMITS.maxTranscriptBytes ? undefined : held
  }

  const connect = (
    conversationId: string | undefined,
    transcript?: () => Promise<AgentTurnTranscript | null>,
  ): Connection => {
    const location = deps.location()
    const connection = new Connection(conversationId, ownerNow(location))
    current = connection
    const timer = setTimeout(
      () => endConnection(connection, { code: 'unreachable', message: 'The assistant did not answer. Try again.' }),
      connectTimeoutMs,
    )
    void connection.ready.then(() => clearTimeout(timer))
    /** Opens the socket with a new ticket; a failed handshake is tried again `retries` more times. */
    const attempt = async (retries: number): Promise<void> => {
      let ticket: AgentTicket
      try {
        ticket = readAgentTicket(await deps.transport.requestTicket())
      } catch {
        endConnection(connection, UNREACHABLE)
        return
      }
      if (!ticket.ok) {
        endConnection(connection, ticket.failure)
        return
      }
      if (connection.closed) return
      if (!belongsHere(connection)) {
        endConnection(connection, SESSION_CHANGED)
        return
      }
      const held =
        location.storage === 'client' && conversationId !== undefined ? await heldTranscript(transcript) : undefined
      if (connection.closed) return
      let socket: AgentSocket | null = null
      let failed = false
      const live = (): boolean => !failed && !connection.closed
      socket = deps.transport.openSocket(
        { url: ticket.url, path: ticket.path, ticket: ticket.ticket },
        {
          onOpen: () => {
            if (!live()) return
            connection.send({
              type: 'session.start',
              protocol: AGENT_PROTOCOL_VERSION,
              editor: {
                kind: deps.transport.editorKind,
                version: deps.editorVersion.slice(0, AGENT_LIMITS.maxVersionLength),
              },
              storage: location.storage,
              ...(location.storage === 'cloud' ? { projectId: location.projectId } : {}),
              ...(conversationId !== undefined ? { conversationId } : {}),
              ...(held !== undefined ? { transcript: held } : {}),
            })
          },
          onMessage: (payload) => {
            if (!live()) return
            const decoded = decodeServerMessage(payload)
            if (!decoded.ok) {
              endConnection(connection, UNREADABLE)
              return
            }
            onMessage(connection, decoded.message)
          },
          onError: (message) => {
            if (!live()) return
            failed = true
            socket?.close()
            if (connection.socket === socket) connection.socket = null
            if (retries > 0) {
              void attempt(retries - 1)
              return
            }
            endConnection(connection, message === 'unauthorized' ? REFUSED : CANNOT_CONNECT)
          },
          onClose: () => {
            if (live()) endConnection(connection, CONNECTION_LOST)
          },
        },
      )
      if (failed) socket.close()
      else connection.socket = socket
      if (connection.closed) socket.close()
    }
    void attempt(HANDSHAKE_RETRIES)
    return connection
  }

  /** The connection a turn uses: the open one when it continues the same conversation, else a new one. */
  const connectionFor = (options: Pick<AgentTurnOptions, 'fresh' | 'conversationId' | 'transcript'>): Connection => {
    const open = current
    if (open && !open.closed) {
      const wanted = options.fresh ? undefined : options.conversationId
      if (!belongsHere(open)) endConnection(open, SESSION_CHANGED)
      else if (wanted === undefined || wanted === open.conversationId) return open
      else endConnection(open, CONNECTION_LOST)
    }
    return options.fresh ? connect(undefined) : connect(options.conversationId, options.transcript)
  }

  async function* run(prompt: string, options: AgentTurnOptions): AsyncGenerator<AgentTurnEvent, void, unknown> {
    const { signal } = options
    if (disposed) {
      yield { type: 'error', message: 'The assistant is unavailable.', code: 'assistant_unavailable' }
      yield { type: 'done' }
      return
    }
    if (signal.aborted) {
      yield { type: 'done', note: 'Stopped.' }
      return
    }
    const connection = connectionFor(options)
    const aborted = new Promise<'aborted'>((resolve) =>
      signal.addEventListener('abort', () => resolve('aborted'), { once: true }),
    )
    const ready = await Promise.race([connection.ready, aborted])
    if (ready === 'aborted') {
      yield { type: 'done', note: 'Stopped.' }
      return
    }
    if (ready.ok && !connection.closed && !belongsHere(connection)) {
      endConnection(connection, SESSION_CHANGED)
      yield { type: 'error', message: SESSION_CHANGED.message, code: SESSION_CHANGED.code }
      yield { type: 'done' }
      return
    }
    if (!ready.ok || connection.closed) {
      const failure = ready.ok ? CONNECTION_LOST : ready.failure
      yield { type: 'error', message: failure.message, code: failure.code }
      yield { type: 'done' }
      return
    }
    const notice = notices.get(connection)
    if (notice) {
      notices.delete(connection)
      yield { type: 'error', message: notice.message, code: notice.code }
    }

    const turn = deps.newId()
    const events = new TurnEvents()
    connection.turns.set(turn, events)
    let giveUp: ReturnType<typeof setTimeout> | undefined
    const stop = (): void => {
      events.stopping = true
      if (connection.closed) {
        events.push({ type: 'done', note: 'Stopped.' })
        return
      }
      connection.send({ type: 'turn.cancel', turn })
      giveUp = setTimeout(() => events.push({ type: 'done', note: 'Stopped.' }), stopReportMs)
    }
    try {
      const web = options.web ?? false
      const { systemPrompt, skillsVersion } = deps.prompt({ web })
      connection.send({
        type: 'turn.start',
        turn,
        prompt,
        systemPrompt,
        skillsVersion,
        model: options.tier ?? DEFAULT_AGENT_TIER,
        web,
        fresh: options.fresh,
        attachments: (options.attachments ?? []).map(({ name, mediaType, data }) => ({ name, mediaType, data })),
      })
    } catch (error) {
      connection.turns.delete(turn)
      yield { type: 'error', message: error instanceof Error ? error.message : String(error) }
      yield { type: 'done' }
      return
    }
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
    try {
      for (;;) {
        const event = await events.next()
        yield event
        if (event.type === 'done') return
      }
    } finally {
      signal.removeEventListener('abort', stop)
      if (giveUp !== undefined) clearTimeout(giveUp)
      connection.turns.delete(turn)
    }
  }

  const open = async (): Promise<{ balance: number } | null> => {
    if (disposed) return null
    if (current && !current.closed && !belongsHere(current)) endConnection(current, SESSION_CHANGED)
    const connection = current && !current.closed ? current : connect(undefined)
    const ready = await connection.ready
    return ready.ok ? { balance: ready.balance } : null
  }

  const runner: AgentTurnRunner = Object.assign(run, { open })

  return {
    runner,
    endSession: () => {
      if (current) endConnection(current, SESSION_CHANGED)
    },
    dispose: () => {
      disposed = true
      if (current) endConnection(current, { code: 'assistant_unavailable', message: 'The assistant is unavailable.' })
    },
  }
}

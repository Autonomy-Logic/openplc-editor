// @vitest-environment node
import type {
  AgentSessionTransport,
  AgentSocketHandlers,
  AgentSocketOptions,
  AgentTicketResponse,
} from '@root/middleware/shared/ports/agent-session-transport'
import type { AgentHistoryLocation } from '@root/middleware/shared/ports/agent-history'
import type { AgentTurnEvent, AgentTurnOptions } from '@root/middleware/shared/ports/agent-turn-runner'

import { type AgentShellResult, createAgentSessionRunner, UNSTORABLE_CONVERSATION } from '../agent-session'

interface FakeSocket {
  options: AgentSocketOptions
  handlers: AgentSocketHandlers
  sent: Array<Record<string, unknown>>
  closed: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** A stand-in for Edge: hands out tickets and records every socket the session opens. */
class FakeEdge {
  sockets: FakeSocket[] = []
  tickets = 0
  ticketAnswer: () => Promise<AgentTicketResponse> = () =>
    Promise.resolve({
      status: 201,
      body: { data: { ticket: `ticket-${++this.tickets}`, expiresIn: 60, socketPath: '/agent-socket', protocol: 1 } },
      socketUrl: 'http://edge.test',
    })
  /** Refuses the connection with this message instead of opening it. */
  refuse: string | null = null
  /** Refusals of the next sockets, in order, before `refuse` applies. */
  refusals: Array<string | null> = []

  readonly transport: AgentSessionTransport = {
    editorKind: 'web',
    requestTicket: () => this.ticketAnswer(),
    openSocket: (options, handlers) => {
      const socket: FakeSocket = { options, handlers, sent: [], closed: false }
      this.sockets.push(socket)
      const refusal = this.refusals.length > 0 ? (this.refusals.shift() ?? null) : this.refuse
      setTimeout(() => (refusal === null ? handlers.onOpen() : handlers.onError(refusal)), 0)
      return {
        send: (message) => {
          if (isRecord(message)) socket.sent.push({ ...message })
        },
        close: () => {
          socket.closed = true
        },
      }
    },
  }

  get last(): FakeSocket {
    const socket = this.sockets[this.sockets.length - 1]
    if (!socket) throw new Error('no socket')
    return socket
  }

  sent(type: string, socket = this.last): Array<Record<string, unknown>> {
    return socket.sent.filter((message) => message.type === type)
  }

  emit(message: object, socket = this.last): void {
    socket.handlers.onMessage(message)
  }

  ready(conversationId?: string, socket = this.last): void {
    this.emit({ type: 'session.ready', ...(conversationId ? { conversationId } : {}), balance: 10, models: [] }, socket)
  }

  turnId(socket = this.last): string {
    const start = this.sent('turn.start', socket)[0]
    const turn = start?.turn
    if (typeof turn !== 'string') throw new Error('no turn.start')
    return turn
  }
}

const settle = async (rounds = 5): Promise<void> => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

/** Runs a turn in the background and collects its events. */
function collect(iterable: AsyncIterable<AgentTurnEvent>) {
  const events: AgentTurnEvent[] = []
  const done = (async () => {
    for await (const event of iterable) events.push(event)
  })()
  return { events, done }
}

describe('the agent session runner', () => {
  let edge: FakeEdge
  let commands: string[]
  let execResult: () => Promise<AgentShellResult>
  let ids: number
  let location: AgentHistoryLocation
  let project: string
  let account: string | null

  const make = () =>
    createAgentSessionRunner({
      transport: edge.transport,
      editorVersion: '4.4.2',
      location: () => location,
      project: () => project,
      account: () => account,
      exec: (command) => {
        commands.push(command)
        return execResult()
      },
      prompt: ({ web }) => ({ systemPrompt: `prompt web=${String(web)}`, skillsVersion: '7' }),
      newId: () => `turn-${++ids}`,
      stopReportMs: 30,
      connectTimeoutMs: 1000,
    })

  const turnOptions = (overrides: Partial<AgentTurnOptions> = {}): AgentTurnOptions => ({
    signal: new AbortController().signal,
    fresh: false,
    ...overrides,
  })

  beforeEach(() => {
    edge = new FakeEdge()
    commands = []
    ids = 0
    location = { storage: 'cloud', projectId: 'proj_1' }
    project = 'proj_1'
    account = 'user_a'
    execResult = () => Promise.resolve({ stdout: 'BUILD OK', stderr: '', exitCode: 0 })
  })

  it('opens the socket with a ticket, starts the session and sends the turn', async () => {
    const { runner } = make()
    const turn = collect(runner('Compile it', turnOptions({ tier: 'advanced', web: true, fresh: true })))
    await settle()
    expect(edge.last.options).toEqual({ url: 'http://edge.test', path: '/agent-socket', ticket: 'ticket-1' })
    expect(edge.sent('session.start')).toEqual([
      {
        type: 'session.start',
        protocol: 1,
        editor: { kind: 'web', version: '4.4.2' },
        storage: 'cloud',
        projectId: 'proj_1',
      },
    ])
    expect(edge.sent('turn.start')).toEqual([])
    edge.ready()
    await settle()
    expect(edge.sent('turn.start')).toEqual([
      {
        type: 'turn.start',
        turn: 'turn-1',
        prompt: 'Compile it',
        systemPrompt: 'prompt web=true',
        skillsVersion: '7',
        model: 'advanced',
        web: true,
        fresh: true,
        attachments: [],
      },
    ])
    edge.emit({ type: 'turn.done', turn: 'turn-1', usage: { credits: 0, tokens: 0 }, balance: 10 })
    await turn.done
  })

  it('turns every runner message of the turn into the chat event', async () => {
    const { runner } = make()
    const turn = collect(runner('Hi', turnOptions()))
    await settle()
    edge.ready()
    await settle()
    expect(edge.sent('turn.start')[0]?.model).toBe('medium')
    const id = edge.turnId()
    edge.emit({ type: 'turn.queued', turn: id, position: 3 })
    edge.emit({ type: 'turn.queued', turn: id, position: 1 })
    edge.emit({ type: 'turn.started', turn: id, conversationId: 'conv-1' })
    edge.emit({ type: 'event', turn: id, text: 'Looking.' })
    edge.emit({ type: 'event', turn: id, command: { command: 'ls', description: 'Listing files' } })
    edge.emit({ type: 'event', turn: id, command: { command: 'pwd' } })
    edge.emit({ type: 'event', turn: id, activity: { description: 'Searching the web' } })
    edge.emit({ type: 'event', turn: id, error: { message: 'Something failed' } })
    edge.emit({ type: 'event', turn: 'other-turn', text: 'not mine' })
    edge.emit({ type: 'turn.done', turn: id, note: 'Done.', usage: { credits: 0.0123, tokens: 456 }, balance: 9.98 })
    await turn.done
    expect(turn.events).toEqual([
      { type: 'queued', position: 3 },
      { type: 'queued', position: 1 },
      { type: 'started', conversationId: 'conv-1' },
      { type: 'text', text: 'Looking.' },
      { type: 'command', command: 'ls', description: 'Listing files' },
      { type: 'command', command: 'pwd' },
      { type: 'activity', description: 'Searching the web' },
      { type: 'error', message: 'Something failed' },
      { type: 'done', note: 'Done.', usage: { credits: 0.0123, tokens: 456 }, balance: 9.98 },
    ])
  })

  it('answers the agent shell commands from the editor', async () => {
    const { runner } = make()
    const turn = collect(runner('Hi', turnOptions()))
    await settle()
    edge.ready()
    await settle()
    edge.emit({ type: 'rpc.exec', id: 'r1', turn: edge.turnId(), command: 'openplc build' })
    await settle()
    execResult = () => Promise.reject(new Error('shell gone'))
    edge.emit({ type: 'rpc.exec', id: 'r2', turn: edge.turnId(), command: 'ls' })
    await settle()
    execResult = () => Promise.resolve({ stdout: 'x'.repeat(2_000_010), stderr: '', exitCode: 2.5 })
    edge.emit({ type: 'rpc.exec', id: 'r3', turn: edge.turnId(), command: 'cat big' })
    await settle()
    expect(commands).toEqual(['openplc build', 'ls', 'cat big'])
    const results = edge.sent('rpc.result')
    expect(results[0]).toEqual({ type: 'rpc.result', id: 'r1', stdout: 'BUILD OK', stderr: '', exitCode: 0 })
    expect(results[1]).toEqual({
      type: 'rpc.result',
      id: 'r2',
      stdout: '',
      stderr: 'openplc: shell gone\n',
      exitCode: 1,
    })
    expect(String(results[2]?.stdout)).toHaveLength(2_000_000)
    expect(results[2]?.exitCode).toBe(1)
    edge.emit({ type: 'turn.done', turn: edge.turnId(), usage: { credits: 0, tokens: 0 }, balance: 1 })
    await turn.done
  })

  describe('cancel', () => {
    it('ends at once a turn stopped before it was sent', async () => {
      const { runner } = make()
      const controller = new AbortController()
      controller.abort()
      const turn = collect(runner('Hi', turnOptions({ signal: controller.signal })))
      await turn.done
      expect(turn.events).toEqual([{ type: 'done', note: 'Stopped.' }])
      expect(edge.sockets).toHaveLength(0)
    })

    it('ends a turn stopped while the session opens, without sending it', async () => {
      const { runner } = make()
      const controller = new AbortController()
      const turn = collect(runner('Hi', turnOptions({ signal: controller.signal })))
      await settle()
      controller.abort()
      await turn.done
      expect(turn.events).toEqual([{ type: 'done', note: 'Stopped.' }])
      edge.ready()
      await settle()
      expect(edge.sent('turn.start')).toEqual([])
    })

    it('cancels a queued turn and shows how the runner ended it', async () => {
      const { runner } = make()
      const controller = new AbortController()
      const turn = collect(runner('Hi', turnOptions({ signal: controller.signal })))
      await settle()
      edge.ready()
      await settle()
      const id = edge.turnId()
      edge.emit({ type: 'turn.queued', turn: id, position: 1 })
      controller.abort()
      expect(edge.sent('turn.cancel')).toEqual([{ type: 'turn.cancel', turn: id }])
      edge.emit({
        type: 'turn.done',
        turn: id,
        note: 'Cancelled before it started.',
        usage: { credits: 0, tokens: 0 },
        balance: 10,
      })
      await turn.done
      expect(turn.events.at(-1)).toEqual({
        type: 'done',
        note: 'Cancelled before it started.',
        usage: { credits: 0, tokens: 0 },
        balance: 10,
      })
    })

    it('ends a running turn by itself when the runner does not report the stop in time', async () => {
      const { runner } = make()
      const controller = new AbortController()
      const turn = collect(runner('Hi', turnOptions({ signal: controller.signal })))
      await settle()
      edge.ready()
      await settle()
      edge.emit({ type: 'turn.started', turn: edge.turnId(), conversationId: 'c1' })
      controller.abort()
      await turn.done
      expect(turn.events.at(-1)).toEqual({ type: 'done', note: 'Stopped.' })
    })

    it('refuses the commands of a stopped turn', async () => {
      const { runner } = make()
      const controller = new AbortController()
      const turn = collect(runner('Hi', turnOptions({ signal: controller.signal })))
      await settle()
      edge.ready()
      await settle()
      const id = edge.turnId()
      controller.abort()
      edge.emit({ type: 'rpc.exec', id: 'r1', turn: id, command: 'rm -rf /project' })
      await settle()
      expect(commands).toEqual([])
      expect(edge.sent('rpc.result')[0]?.exitCode).toBe(124)
      edge.emit({ type: 'turn.done', turn: id, note: 'Stopped.', usage: { credits: 0.1, tokens: 5 }, balance: 9.9 })
      await turn.done
    })
  })

  it('ends the turn when the socket drops, then reconnects with a new ticket and continues the conversation', async () => {
    const { runner } = make()
    const first = collect(runner('Hi', turnOptions()))
    await settle()
    edge.ready()
    await settle()
    edge.emit({ type: 'turn.started', turn: edge.turnId(), conversationId: 'conv-9' })
    edge.last.handlers.onClose('transport close')
    await first.done
    expect(first.events.slice(-2)).toEqual([
      {
        type: 'error',
        message: 'The connection to the assistant was lost. Send your message again to continue the conversation.',
        code: 'connection_lost',
      },
      { type: 'done' },
    ])

    const second = collect(runner('Again', turnOptions({ conversationId: 'conv-9' })))
    await settle()
    expect(edge.sockets).toHaveLength(2)
    expect(edge.last.options.ticket).toBe('ticket-2')
    expect(edge.sent('session.start')[0]?.conversationId).toBe('conv-9')
    edge.ready('conv-9')
    await settle()
    expect(edge.sent('turn.start')[0]?.fresh).toBe(false)
    edge.emit({ type: 'turn.done', turn: edge.turnId(), usage: { credits: 0, tokens: 0 }, balance: 1 })
    await second.done
  })

  it('keeps one socket for the turns of one conversation, and opens another to continue a picked one', async () => {
    const { runner } = make()
    const first = collect(runner('One', turnOptions({ fresh: true })))
    await settle()
    edge.ready()
    await settle()
    edge.emit({ type: 'turn.started', turn: edge.turnId(), conversationId: 'conv-1' })
    edge.emit({ type: 'turn.done', turn: edge.turnId(), usage: { credits: 0, tokens: 0 }, balance: 1 })
    await first.done

    const second = collect(runner('Two', turnOptions({ conversationId: 'conv-1' })))
    await settle()
    expect(edge.sockets).toHaveLength(1)
    const secondTurn = edge.sent('turn.start').at(-1)?.turn
    edge.emit({ type: 'turn.done', turn: secondTurn, usage: { credits: 0, tokens: 0 }, balance: 1 })
    await second.done

    const third = collect(runner('Three', turnOptions({ conversationId: 'conv-old' })))
    await settle()
    expect(edge.sockets).toHaveLength(2)
    expect(edge.sockets[0]?.closed).toBe(true)
    expect(edge.sent('session.start')[0]?.conversationId).toBe('conv-old')
    edge.ready('conv-old')
    await settle()
    edge.emit({ type: 'turn.done', turn: edge.turnId(), usage: { credits: 0, tokens: 0 }, balance: 1 })
    await third.done
  })

  it('says so when the earlier conversation is gone, and goes on with a new one', async () => {
    const { runner } = make()
    const turn = collect(runner('Hi', turnOptions({ conversationId: 'conv-gone' })))
    await settle()
    edge.emit({
      type: 'session.error',
      error: { message: 'The conversation was not found.', code: 'conversation_not_found' },
    })
    edge.ready()
    await settle()
    edge.emit({ type: 'turn.done', turn: edge.turnId(), usage: { credits: 0, tokens: 0 }, balance: 1 })
    await turn.done
    expect(turn.events[0]).toEqual({
      type: 'error',
      message: 'The conversation was not found.',
      code: 'conversation_not_found',
    })
  })

  describe('a conversation the editor keeps itself', () => {
    const TRANSCRIPT = { sessionId: 'sess-1', data: 'H4sIAAAAAAAAAw==' }

    beforeEach(() => {
      location = { storage: 'client' }
    })

    it('starts the session with client storage and no project id', async () => {
      const { runner } = make()
      const turn = collect(runner('Hi', turnOptions({ fresh: true, transcript: () => Promise.resolve(TRANSCRIPT) })))
      await settle()
      expect(edge.sent('session.start')).toEqual([
        { type: 'session.start', protocol: 1, editor: { kind: 'web', version: '4.4.2' }, storage: 'client' },
      ])
      edge.ready()
      await settle()
      edge.emit({ type: 'turn.done', turn: edge.turnId(), usage: { credits: 0, tokens: 0 }, balance: 1 })
      await turn.done
    })

    it('sends the stored transcript to continue a conversation, and hands back the new one', async () => {
      const { runner } = make()
      let reads = 0
      const read = () => {
        reads++
        return Promise.resolve(TRANSCRIPT)
      }
      const turn = collect(runner('Again', turnOptions({ conversationId: 'conv-7', transcript: read })))
      await settle()
      expect(edge.sent('session.start')).toEqual([
        {
          type: 'session.start',
          protocol: 1,
          editor: { kind: 'web', version: '4.4.2' },
          storage: 'client',
          conversationId: 'conv-7',
          transcript: TRANSCRIPT,
        },
      ])
      edge.ready('conv-7')
      await settle()
      const after = { sessionId: 'sess-2', data: 'H4sIAAAAAAAAA0s=' }
      edge.emit({ type: 'turn.started', turn: edge.turnId(), conversationId: 'conv-7' })
      edge.emit({
        type: 'turn.done',
        turn: edge.turnId(),
        usage: { credits: 0.1, tokens: 9 },
        balance: 1,
        transcript: after,
      })
      await turn.done
      expect(turn.events.at(-1)).toEqual({
        type: 'done',
        usage: { credits: 0.1, tokens: 9 },
        balance: 1,
        transcript: after,
      })
      // The open session holds the conversation: the next turn neither reconnects nor reads the store again.
      const next = collect(runner('More', turnOptions({ conversationId: 'conv-7', transcript: read })))
      await settle()
      expect(edge.sockets).toHaveLength(1)
      expect(reads).toBe(1)
      edge.emit({ type: 'turn.done', turn: 'turn-2', usage: { credits: 0, tokens: 0 }, balance: 1 })
      await next.done
    })

    it('continues without a transcript it cannot send', async () => {
      for (const held of [null, { sessionId: 'bad id', data: 'AAAA' }, { sessionId: 's1', data: 'not base64!' }]) {
        edge = new FakeEdge()
        const { runner, dispose } = make()
        const turn = collect(
          runner('Hi', turnOptions({ conversationId: 'conv-1', transcript: () => Promise.resolve(held) })),
        )
        await settle()
        expect(edge.sent('session.start')[0]).toEqual({
          type: 'session.start',
          protocol: 1,
          editor: { kind: 'web', version: '4.4.2' },
          storage: 'client',
          conversationId: 'conv-1',
        })
        dispose()
        await turn.done
      }
    })

    it('says so when the server refuses the stored transcript, and goes on without it', async () => {
      const { runner } = make()
      const turn = collect(
        runner('Hi', turnOptions({ conversationId: 'conv-1', transcript: () => Promise.resolve(TRANSCRIPT) })),
      )
      await settle()
      edge.emit({ type: 'session.error', error: { message: 'bad gzip', code: 'transcript_rejected' } })
      edge.ready()
      await settle()
      expect(edge.sent('turn.start')).toHaveLength(1)
      edge.emit({ type: 'turn.done', turn: edge.turnId(), usage: { credits: 0, tokens: 0 }, balance: 1 })
      await turn.done
      expect(turn.events[0]).toEqual({
        type: 'error',
        message:
          'The stored conversation could not be continued, so the assistant starts without it. Your messages are still here.',
        code: 'transcript_rejected',
      })
      expect(turn.events.at(-1)?.type).toBe('done')
    })
  })

  it('ends the turn when the account may not use the project', async () => {
    const { runner } = make()
    const turn = collect(runner('Hi', turnOptions()))
    await settle()
    edge.emit({ type: 'session.error', error: { message: 'Forbidden', code: 'project_forbidden' } })
    await turn.done
    expect(turn.events).toEqual([
      { type: 'error', message: 'Your account cannot use the assistant on this project.', code: 'project_forbidden' },
      { type: 'done' },
    ])
    expect(edge.last.closed).toBe(true)
  })

  it('explains billing refusals in plain words', async () => {
    const codes = ['insufficient_credits', 'subscription_inactive', 'subscription_past_due', 'rate_limit_exceeded']
    const { runner } = make()
    const turn = collect(runner('Hi', turnOptions()))
    await settle()
    edge.ready()
    await settle()
    for (const code of codes) edge.emit({ type: 'event', turn: edge.turnId(), error: { message: 'server text', code } })
    edge.emit({ type: 'turn.done', turn: edge.turnId(), usage: { credits: 0, tokens: 0 }, balance: 0 })
    await turn.done
    const errors = turn.events.flatMap((event) => (event.type === 'error' ? [event] : []))
    expect(errors.map((event) => event.code)).toEqual(codes)
    expect(errors[0]?.message).toBe(
      'You are out of credits. Buy more credits or upgrade your plan to keep using the assistant.',
    )
    expect(errors[1]?.message).toContain('subscription is no longer active')
    expect(errors[2]?.message).toContain('past due')
    expect(errors[3]?.message).toContain('usage limit')
  })

  it('explains a full queue and too many open sessions in plain words', async () => {
    const { runner } = make()
    const busy = collect(runner('Hi', turnOptions()))
    await settle()
    edge.ready()
    await settle()
    edge.emit({ type: 'event', turn: edge.turnId(), error: { message: 'server text', code: 'queue_full' } })
    edge.emit({ type: 'turn.done', turn: edge.turnId(), usage: { credits: 0, tokens: 0 }, balance: 1 })
    await busy.done
    expect(busy.events[0]).toEqual({
      type: 'error',
      message: 'The assistant is too busy to take your message right now. Try again in a few minutes.',
      code: 'queue_full',
    })

    edge.last.handlers.onClose('transport close')
    const crowded = collect(runner('Again', turnOptions()))
    await settle()
    edge.emit({ type: 'session.error', error: { message: 'server text', code: 'too_many_sessions' } })
    await crowded.done
    expect(crowded.events).toEqual([
      {
        type: 'error',
        message:
          'The assistant is open in too many windows or editors for your account. Close it in one of them and try again.',
        code: 'too_many_sessions',
      },
      { type: 'done' },
    ])
  })

  it('ends the turn when the runner refuses the protocol', async () => {
    const { runner } = make()
    const turn = collect(runner('Hi', turnOptions()))
    await settle()
    edge.emit({ type: 'session.error', error: { message: 'Speak 2', code: 'unsupported_protocol' } })
    await turn.done
    expect(turn.events).toEqual([
      {
        type: 'error',
        message: 'This editor is out of date. Update it to use the assistant.',
        code: 'unsupported_protocol',
      },
      { type: 'done' },
    ])
    expect(edge.last.closed).toBe(true)
  })

  it('ends the turn and closes the socket on a message it cannot read', async () => {
    const { runner } = make()
    const turn = collect(runner('Hi', turnOptions()))
    await settle()
    edge.ready()
    await settle()
    edge.emit({ type: 'turn.done', turn: edge.turnId(), usage: { credits: 'free', tokens: 0 }, balance: 0 })
    await turn.done
    expect(turn.events.at(-2)).toMatchObject({ type: 'error', code: 'invalid_message' })
    expect(turn.events.at(-1)).toEqual({ type: 'done' })
    expect(edge.last.closed).toBe(true)
  })

  it('reports why a session could not open', async () => {
    const cases: Array<[() => Promise<AgentTicketResponse>, string]> = [
      [() => Promise.resolve({ status: 401, body: null, socketUrl: 'x' }), 'signed_out'],
      [() => Promise.resolve({ status: 403, body: null, socketUrl: 'x' }), 'assistant_unavailable'],
      [() => Promise.resolve({ status: 503, body: null, socketUrl: 'x' }), 'assistant_unavailable'],
      [() => Promise.reject(new Error('offline')), 'unreachable'],
      [
        () =>
          Promise.resolve({
            status: 201,
            body: { ticket: 't', socketPath: '/agent-socket', protocol: 2 },
            socketUrl: 'x',
          }),
        'unsupported_protocol',
      ],
    ]
    for (const [answer, code] of cases) {
      edge = new FakeEdge()
      edge.ticketAnswer = answer
      const { runner } = make()
      const turn = collect(runner('Hi', turnOptions()))
      await turn.done
      expect(turn.events).toEqual([expect.objectContaining({ type: 'error', code }), { type: 'done' }])
    }
  })

  it('tries a failed handshake once more with a new ticket, and the turn runs on the second socket', async () => {
    edge.refusals = ['websocket error']
    const { runner } = make()
    const turn = collect(runner('Hi', turnOptions()))
    await settle(10)
    expect(edge.sockets).toHaveLength(2)
    const [first, second] = edge.sockets
    expect(first?.closed).toBe(true)
    expect(first?.sent).toEqual([])
    expect(second?.options.ticket).toBe('ticket-2')
    expect(edge.sent('session.start')).toHaveLength(1)
    edge.ready()
    await settle()
    edge.emit({ type: 'turn.done', turn: edge.turnId(), usage: { credits: 0, tokens: 0 }, balance: 10 })
    await turn.done
    expect(turn.events).toEqual([{ type: 'done', usage: { credits: 0, tokens: 0 }, balance: 10 }])
  })

  it('ends the turn when the handshake fails again after one new ticket', async () => {
    edge.refuse = 'websocket error'
    const { runner } = make()
    const turn = collect(runner('Hi', turnOptions()))
    await turn.done
    expect(turn.events).toEqual([
      {
        type: 'error',
        message: 'Could not connect to the assistant. Check your connection and try again.',
        code: 'unreachable',
      },
      { type: 'done' },
    ])
    expect(edge.tickets).toBe(2)
    expect(edge.sockets).toHaveLength(2)
    expect(edge.sockets.every((socket) => socket.closed)).toBe(true)
  })

  it('reports an account refused at connect after one new ticket', async () => {
    edge.refuse = 'unauthorized'
    const { runner } = make()
    const turn = collect(runner('Hi', turnOptions()))
    await turn.done
    expect(turn.events).toEqual([
      { type: 'error', message: 'The assistant refused the session. Try again.', code: 'assistant_unavailable' },
      { type: 'done' },
    ])
    expect(edge.tickets).toBe(2)
  })

  it('opens the session ahead of a turn for the balance, and the turn reuses it', async () => {
    const { runner } = make()
    const open = runner.open
    if (!open) throw new Error('no open')
    const opened = open()
    await settle()
    edge.ready()
    expect(await opened).toEqual({ balance: 10 })
    const turn = collect(runner('Hi', turnOptions()))
    await settle()
    expect(edge.sockets).toHaveLength(1)
    edge.emit({ type: 'turn.done', turn: edge.turnId(), usage: { credits: 0, tokens: 0 }, balance: 10 })
    await turn.done
  })

  it('ends open turns and refuses new ones once disposed', async () => {
    const { runner, dispose } = make()
    const turn = collect(runner('Hi', turnOptions()))
    await settle()
    edge.ready()
    await settle()
    dispose()
    await turn.done
    expect(turn.events.at(-1)).toEqual({ type: 'done' })
    const after = collect(runner('Again', turnOptions()))
    await after.done
    expect(after.events).toEqual([
      { type: 'error', message: 'The assistant is unavailable.', code: 'assistant_unavailable' },
      { type: 'done' },
    ])
  })

  describe('the project and the account a session belongs to', () => {
    const SESSION_CHANGED = {
      type: 'error',
      message: 'The project or the account changed, so the assistant session was closed. Send your message again.',
      code: 'connection_lost',
    }

    it("closes the socket of the previous project and never runs its commands against the new project's shell", async () => {
      const { runner } = make()
      const first = collect(runner('Hi', turnOptions()))
      await settle()
      edge.ready()
      await settle()
      const old = edge.last
      edge.emit({ type: 'turn.started', turn: edge.turnId(), conversationId: 'conv-a' })

      project = 'proj_2'
      location = { storage: 'cloud', projectId: 'proj_2' }
      edge.emit({ type: 'rpc.exec', id: 'r1', turn: edge.turnId(old), command: 'rm -rf /project' }, old)
      await first.done
      expect(commands).toEqual([])
      expect(old.closed).toBe(true)
      expect(first.events.slice(-2)).toEqual([SESSION_CHANGED, { type: 'done' }])

      const second = collect(runner('Hello B', turnOptions({ conversationId: 'conv-a' })))
      await settle()
      expect(edge.sockets).toHaveLength(2)
      expect(edge.sent('session.start')[0]).toMatchObject({ storage: 'cloud', projectId: 'proj_2' })
      edge.ready('conv-a')
      await settle()
      edge.emit({ type: 'turn.done', turn: edge.turnId(), usage: { credits: 0, tokens: 0 }, balance: 1 })
      await second.done
    })

    it('opens a new session for a turn after the project changed while idle', async () => {
      const { runner } = make()
      const first = collect(runner('Hi', turnOptions({ fresh: true })))
      await settle()
      edge.ready()
      await settle()
      edge.emit({ type: 'turn.done', turn: edge.turnId(), usage: { credits: 0, tokens: 0 }, balance: 1 })
      await first.done

      project = '/plc/other'
      location = { storage: 'client' }
      const second = collect(runner('Next', turnOptions({ fresh: true })))
      await settle()
      expect(edge.sockets).toHaveLength(2)
      expect(edge.sockets[0]?.closed).toBe(true)
      expect(edge.sent('session.start')[0]).toEqual(expect.objectContaining({ storage: 'client' }))
      expect(edge.sent('session.start')[0]?.projectId).toBeUndefined()
      edge.ready()
      await settle()
      edge.emit({ type: 'turn.done', turn: edge.turnId(), usage: { credits: 0, tokens: 0 }, balance: 1 })
      await second.done
    })

    it('closes the session when the project session ends', async () => {
      const { runner, endSession } = make()
      const turn = collect(runner('Hi', turnOptions()))
      await settle()
      edge.ready()
      await settle()
      endSession()
      await turn.done
      expect(edge.last.closed).toBe(true)
      expect(turn.events.slice(-2)).toEqual([SESSION_CHANGED, { type: 'done' }])
    })

    it('never sends a turn on a socket opened for another account', async () => {
      const { runner } = make()
      const open = runner.open
      if (!open) throw new Error('no open')
      const opened = open()
      await settle()
      edge.ready()
      await opened

      account = 'user_b'
      const turn = collect(runner('Charge me', turnOptions()))
      await settle()
      expect(edge.sockets).toHaveLength(2)
      expect(edge.sockets[0]?.closed).toBe(true)
      expect(edge.sent('turn.start', edge.sockets[0])).toEqual([])
      edge.ready()
      await settle()
      expect(edge.sent('turn.start')).toHaveLength(1)
      edge.emit({ type: 'turn.done', turn: edge.turnId(), usage: { credits: 0, tokens: 0 }, balance: 1 })
      await turn.done
    })

    it('drops a session whose account changed while its ticket was requested', async () => {
      let answer: (response: AgentTicketResponse) => void = () => undefined
      const ticketFor = edge.ticketAnswer
      edge.ticketAnswer = () => new Promise((resolve) => (answer = resolve))
      const { runner } = make()
      const turn = collect(runner('Hi', turnOptions()))
      await settle()
      account = 'user_b'
      answer(await ticketFor())
      await turn.done
      expect(edge.sockets).toHaveLength(0)
      expect(turn.events).toEqual([SESSION_CHANGED, { type: 'done' }])
    })
  })

  it('ends the open turn when the session fails after it was ready', async () => {
    const { runner } = make()
    const turn = collect(runner('Hi', turnOptions()))
    await settle()
    edge.ready()
    await settle()
    edge.emit({ type: 'session.error', error: { message: 'The agent failed.', code: 'agent_failed' } })
    await turn.done
    expect(turn.events).toEqual([
      { type: 'error', message: 'The agent failed.', code: 'agent_failed' },
      { type: 'done' },
    ])
  })

  it('refuses a command that comes when no turn of the session runs', async () => {
    const { runner } = make()
    const turn = collect(runner('Hi', turnOptions()))
    await settle()
    edge.ready()
    await settle()
    edge.emit({ type: 'turn.done', turn: edge.turnId(), usage: { credits: 0, tokens: 0 }, balance: 1 })
    await turn.done
    edge.emit({ type: 'rpc.exec', id: 'late', turn: edge.turnId(), command: 'echo late' })
    await settle()
    expect(commands).toEqual([])
    expect(edge.sent('rpc.result')).toEqual([
      {
        type: 'rpc.result',
        id: 'late',
        stdout: '',
        stderr: 'openplc: the turn of this command is not running; the command did not run\n',
        exitCode: 124,
      },
    ])
  })

  it('refuses the commands of a turn it already ended after the stop timed out', async () => {
    const { runner } = make()
    const controller = new AbortController()
    const turn = collect(runner('Hi', turnOptions({ signal: controller.signal })))
    await settle()
    edge.ready()
    await settle()
    controller.abort()
    await turn.done
    edge.emit({ type: 'rpc.exec', id: 'after', turn: edge.turnId(), command: 'echo after' })
    await settle()
    expect(commands).toEqual([])
    expect(edge.sent('rpc.result')[0]?.exitCode).toBe(124)
  })

  it('stop, time out, new turn, late rpc.exec: runs only the commands of the new turn', async () => {
    const { runner } = make()
    const controller = new AbortController()
    const stopped = collect(runner('Hi', turnOptions({ signal: controller.signal })))
    await settle()
    edge.ready()
    await settle()
    const old = edge.turnId()
    edge.emit({ type: 'turn.started', turn: old, conversationId: 'c1' })
    controller.abort()
    await stopped.done
    expect(stopped.events.at(-1)).toEqual({ type: 'done', note: 'Stopped.' })

    const next = collect(runner('Next', turnOptions()))
    await settle()
    expect(edge.sockets).toHaveLength(1)
    const fresh = edge.sent('turn.start')[1]?.turn
    expect(fresh).toBe('turn-2')
    edge.emit({ type: 'rpc.exec', id: 'late', turn: old, command: 'rm -rf /project' })
    edge.emit({ type: 'rpc.exec', id: 'unknown', turn: 'turn-9', command: 'rm -rf /project' })
    await settle()
    expect(commands).toEqual([])
    expect(edge.sent('rpc.result').map(({ id, exitCode }) => ({ id, exitCode }))).toEqual([
      { id: 'late', exitCode: 124 },
      { id: 'unknown', exitCode: 124 },
    ])

    edge.emit({ type: 'rpc.exec', id: 'own', turn: 'turn-2', command: 'openplc build' })
    await settle()
    expect(commands).toEqual(['openplc build'])
    expect(edge.sent('rpc.result')[2]).toMatchObject({ id: 'own', exitCode: 0 })
    edge.emit({ type: 'turn.done', turn: 'turn-2', usage: { credits: 0, tokens: 0 }, balance: 1 })
    await next.done
  })

  it('refuses the commands of a stopping turn while another turn of the session runs', async () => {
    const { runner } = make()
    const controller = new AbortController()
    const stopping = collect(runner('Hi', turnOptions({ signal: controller.signal })))
    await settle()
    edge.ready()
    await settle()
    const running = collect(runner('Also', turnOptions()))
    await settle()
    const [first, second] = edge.sent('turn.start').map((start) => start.turn)
    controller.abort()
    edge.emit({ type: 'rpc.exec', id: 'r1', turn: first, command: 'rm -rf /project' })
    edge.emit({ type: 'rpc.exec', id: 'r2', turn: second, command: 'ls' })
    await settle()
    expect(commands).toEqual(['ls'])
    expect(edge.sent('rpc.result').map(({ id, exitCode }) => ({ id, exitCode }))).toEqual([
      { id: 'r1', exitCode: 124 },
      { id: 'r2', exitCode: 0 },
    ])
    edge.emit({ type: 'turn.done', turn: first, note: 'Stopped.', usage: { credits: 0, tokens: 0 }, balance: 1 })
    edge.emit({ type: 'turn.done', turn: second, usage: { credits: 0, tokens: 0 }, balance: 1 })
    await Promise.all([stopping.done, running.done])
  })

  it('says so, and names no conversation, when the runner gives an id the history cannot store', async () => {
    const { runner } = make()
    const turn = collect(runner('Hi', turnOptions()))
    await settle()
    edge.ready()
    await settle()
    edge.emit({ type: 'turn.started', turn: edge.turnId(), conversationId: '../escape' })
    edge.emit({ type: 'turn.done', turn: edge.turnId(), usage: { credits: 0, tokens: 0 }, balance: 1 })
    await turn.done
    expect(turn.events.slice(0, 2)).toEqual([
      {
        type: 'error',
        message:
          'The assistant named this conversation with an id the editor cannot store, so it is not kept in the history.',
        code: UNSTORABLE_CONVERSATION,
      },
      { type: 'started' },
    ])
  })
})

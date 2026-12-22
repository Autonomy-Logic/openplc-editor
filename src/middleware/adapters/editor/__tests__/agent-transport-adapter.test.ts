import { createEditorAgentTransport, openAgentSocket } from '../agent-transport-adapter'

type Listener = (...args: unknown[]) => void

/** A socket.io client stand-in that records what the adapter does with it. */
const fakeSocket = {
  listeners: new Map<string, Listener>(),
  emitted: [] as Array<[string, unknown]>,
  disconnected: false,
  on(event: string, listener: Listener) {
    this.listeners.set(event, listener)
    return this
  },
  emit(event: string, payload: unknown) {
    this.emitted.push([event, payload])
    return this
  },
  removeAllListeners() {
    this.listeners.clear()
    return this
  },
  disconnect() {
    this.disconnected = true
    return this
  },
  fire(event: string, ...args: unknown[]) {
    this.listeners.get(event)?.(...args)
  },
}

const ioCalls: unknown[][] = []

jest.mock('socket.io-client', () => ({
  io: (...args: unknown[]) => {
    ioCalls.push(args)
    return fakeSocket
  },
}))

beforeEach(() => {
  fakeSocket.listeners.clear()
  fakeSocket.emitted = []
  fakeSocket.disconnected = false
  ioCalls.length = 0
})

describe('the desktop agent ticket', () => {
  it('comes from the main process, as Edge answered it', async () => {
    const reply = { status: 201, body: { ticket: 't' }, socketUrl: 'https://api.example.com' }
    Object.defineProperty(window, 'bridge', {
      value: { edgeAiAgentTicket: jest.fn().mockResolvedValue({ ok: true, data: reply }) },
      writable: true,
      configurable: true,
    })
    const transport = createEditorAgentTransport()
    expect(transport.editorKind).toBe('desktop')
    await expect(transport.requestTicket()).resolves.toEqual(reply)
  })

  it('rejects when Edge could not be reached', async () => {
    Object.defineProperty(window, 'bridge', {
      value: {
        edgeAiAgentTicket: jest
          .fn()
          .mockResolvedValue({ ok: false, failure: { kind: 'unreachable', message: 'offline' } }),
      },
      writable: true,
      configurable: true,
    })
    await expect(createEditorAgentTransport().requestTicket()).rejects.toThrow('offline')
  })

  it('rejects on a main process without the channel', async () => {
    Object.defineProperty(window, 'bridge', { value: {}, writable: true, configurable: true })
    await expect(createEditorAgentTransport().requestTicket()).rejects.toThrow('edge-ai:agent-ticket is missing')
  })
})

describe('the desktop agent socket', () => {
  it('connects once with the ticket over websocket and carries messages on the protocol event', () => {
    const events: string[] = []
    const socket = openAgentSocket(
      { url: 'https://api.example.com', path: '/agent-socket', ticket: 'tk' },
      {
        onOpen: () => events.push('open'),
        onMessage: (payload) => events.push(`message ${JSON.stringify(payload)}`),
        onError: (message) => events.push(`error ${message}`),
        onClose: (reason) => events.push(`close ${reason}`),
      },
    )
    expect(ioCalls).toEqual([
      [
        'https://api.example.com',
        {
          path: '/agent-socket',
          auth: { ticket: 'tk' },
          transports: ['websocket'],
          reconnection: false,
          forceNew: true,
        },
      ],
    ])
    fakeSocket.fire('connect')
    fakeSocket.fire('agent', { type: 'session.ready' })
    socket.send({ type: 'turn.cancel', turn: 't' })
    fakeSocket.fire('disconnect', 'transport close')
    socket.close()
    expect(events).toEqual(['open', 'message {"type":"session.ready"}', 'close transport close'])
    expect(fakeSocket.emitted).toEqual([['agent', { type: 'turn.cancel', turn: 't' }]])
    expect(fakeSocket.disconnected).toBe(true)
  })

  it('reports a refused connection as an error, not a close', () => {
    const events: string[] = []
    openAgentSocket(
      { url: 'https://api.example.com', path: '/agent-socket', ticket: 'tk' },
      {
        onOpen: () => events.push('open'),
        onMessage: () => events.push('message'),
        onError: (message) => events.push(`error ${message}`),
        onClose: () => events.push('close'),
      },
    )
    fakeSocket.fire('connect_error', new Error('unauthorized'))
    fakeSocket.fire('disconnect', 'io client disconnect')
    expect(events).toEqual(['error unauthorized'])
  })
})

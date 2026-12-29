// @vitest-environment node
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'
import type { AgentSessionTransport, AgentSocketHandlers } from '@root/middleware/shared/ports/agent-session-transport'
import { getAgentTurnRunner, setAgentTurnRunner } from '@root/middleware/shared/ports/agent-turn-runner'

import { applyAgentEntitlement, isEdgeAgentRunner, setAgentAccount } from '../editor-agent-runner'

/** Opens sockets that report open at once and records whether each was closed. */
function fakeTransport(): { transport: AgentSessionTransport; sockets: Array<{ closed: boolean }> } {
  const sockets: Array<{ closed: boolean }> = []
  const transport: AgentSessionTransport = {
    editorKind: 'desktop',
    requestTicket: () =>
      Promise.resolve({
        status: 201,
        body: { data: { ticket: 't', expiresIn: 60, socketPath: '/agent-socket', protocol: 1 } },
        socketUrl: 'http://edge.test',
      }),
    openSocket: (_options, handlers: AgentSocketHandlers) => {
      const socket = { closed: false }
      sockets.push(socket)
      setTimeout(() => {
        handlers.onOpen()
        handlers.onMessage({ type: 'session.ready', balance: 5, models: [] })
      }, 0)
      return {
        send: () => undefined,
        close: () => {
          socket.closed = true
        },
      }
    },
  }
  return { transport, sockets }
}

describe('the Edge runner of an editor store', () => {
  let store: OpenPLCStore

  beforeEach(() => {
    store = createTestStore()
    setAgentTurnRunner(null)
  })

  afterEach(() => {
    applyAgentEntitlement(store, fakeTransport().transport, false, '1.0.0')
    setAgentTurnRunner(null)
  })

  it('closes its session when the project closes', async () => {
    const { transport, sockets } = fakeTransport()
    setAgentAccount(store, 'user_a')
    applyAgentEntitlement(store, transport, true, '1.0.0')
    const runner = getAgentTurnRunner()
    expect(await runner?.open?.()).toEqual({ balance: 5 })
    expect(sockets).toEqual([{ closed: false }])
    store.getState().aiShellActions.endSession()
    expect(sockets).toEqual([{ closed: true }])
  })

  it('is closed and unregistered when another account signs in, and kept when the first account becomes known', async () => {
    const { transport, sockets } = fakeTransport()
    applyAgentEntitlement(store, transport, true, '1.0.0')
    const first = getAgentTurnRunner()
    expect(isEdgeAgentRunner(first)).toBe(true)
    expect(setAgentAccount(store, 'user_a')).toBe(false)
    expect(getAgentTurnRunner()).toBe(first)

    await first?.open?.()
    expect(setAgentAccount(store, 'user_b')).toBe(true)
    expect(getAgentTurnRunner()).toBeNull()
    expect(sockets.every((socket) => socket.closed)).toBe(true)

    applyAgentEntitlement(store, transport, true, '1.0.0')
    expect(getAgentTurnRunner()).not.toBe(first)
    expect(setAgentAccount(store, null)).toBe(true)
    expect(getAgentTurnRunner()).toBeNull()
  })
})

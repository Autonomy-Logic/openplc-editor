// @vitest-environment node
import { decodeServerMessage } from '../decode-server-message'

const accepts = (raw: unknown) => {
  const decoded = decodeServerMessage(raw)
  if (!decoded.ok) throw new Error(`refused: ${decoded.error}`)
  return decoded.message
}

const refuses = (raw: unknown): string => {
  const decoded = decodeServerMessage(raw)
  if (decoded.ok) throw new Error('accepted')
  return decoded.error
}

describe('decodeServerMessage', () => {
  it('reads every message the runner sends', () => {
    const messages = [
      { type: 'session.ready', balance: 12.5, models: ['basic', 'medium', 'advanced'] },
      { type: 'session.ready', conversationId: 'c1', balance: 0, models: [] },
      { type: 'session.error', error: { message: 'Update', code: 'unsupported_protocol' } },
      { type: 'turn.queued', turn: 't1', position: 2 },
      { type: 'turn.started', turn: 't1', conversationId: 'c1' },
      { type: 'rpc.exec', id: 'r1', command: 'ls /project' },
      { type: 'event', turn: 't1', text: 'Hello' },
      { type: 'event', turn: 't1', command: { command: 'ls', description: 'Listing' } },
      { type: 'event', turn: 't1', command: { command: 'ls' } },
      { type: 'event', turn: 't1', activity: { description: 'Searching the web' } },
      { type: 'event', turn: 't1', error: { message: 'No credits', code: 'insufficient_credits' } },
      { type: 'event', turn: 't1', error: { message: 'Failed' } },
      { type: 'turn.done', turn: 't1', usage: { credits: 0.01, tokens: 300 }, balance: 4 },
      { type: 'turn.done', turn: 't1', note: 'Stopped.', usage: { credits: 0, tokens: 0 }, balance: 4 },
    ]
    for (const message of messages) expect(accepts(message)).toEqual(message)
  })

  it('refuses an unknown message type and anything that is not an object', () => {
    expect(refuses({ type: 'turn.paused', turn: 't1' })).toBe('unknown message type')
    expect(refuses(null)).toBe('message must be an object')
    expect(refuses([])).toBe('message must be an object')
    expect(refuses('turn.done')).toBe('message must be an object')
  })

  it('refuses unknown fields, at any depth', () => {
    expect(refuses({ type: 'turn.queued', turn: 't1', position: 1, eta: 3 })).toContain('unknown field "eta"')
    expect(refuses({ type: 'turn.done', turn: 't', usage: { credits: 0, tokens: 0, usd: 0 }, balance: 0 })).toContain(
      'unknown field "usd"',
    )
    expect(refuses({ type: 'event', turn: 't', command: { command: 'ls', cwd: '/' } })).toContain('unknown field "cwd"')
  })

  it('refuses values of the wrong type', () => {
    expect(refuses({ type: 'session.ready', balance: '3', models: [] })).toBe('balance must be a number')
    expect(refuses({ type: 'session.ready', balance: 3, models: ['expert'] })).toBe('models has an unknown tier')
    expect(refuses({ type: 'session.ready', balance: Number.NaN, models: [] })).toBe('balance must be a number')
    expect(refuses({ type: 'turn.started', turn: 't1', conversationId: '' })).toBe('conversationId must not be empty')
    expect(refuses({ type: 'rpc.exec', id: 'r1', command: 7 })).toBe('command must be a string')
    expect(refuses({ type: 'turn.done', turn: 't1', usage: null, balance: 0 })).toBe('usage must be an object')
    expect(refuses({ type: 'session.error', error: { message: 'x', code: 'teapot' } })).toBe(
      'code is not a known error code',
    )
  })

  it('refuses an event that carries none, or more than one, of its parts', () => {
    expect(refuses({ type: 'event', turn: 't1' })).toContain('exactly one')
    expect(refuses({ type: 'event', turn: 't1', text: 'a', activity: { description: 'b' } })).toContain('exactly one')
  })
})

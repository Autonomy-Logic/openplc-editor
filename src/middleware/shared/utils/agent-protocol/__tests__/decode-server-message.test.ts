// @vitest-environment node
import { decodeServerMessage, UNKNOWN_ERROR_CODE } from '../decode-server-message'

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
      { type: 'rpc.exec', id: 'r1', turn: 't1', command: 'ls /project' },
      { type: 'event', turn: 't1', text: 'Hello' },
      { type: 'event', turn: 't1', command: { command: 'ls', description: 'Listing' } },
      { type: 'event', turn: 't1', command: { command: 'ls' } },
      { type: 'event', turn: 't1', activity: { description: 'Searching the web' } },
      { type: 'event', turn: 't1', error: { message: 'No credits', code: 'insufficient_credits' } },
      { type: 'event', turn: 't1', error: { message: 'Failed' } },
      { type: 'turn.done', turn: 't1', usage: { credits: 0.01, tokens: 300 }, balance: 4 },
      { type: 'turn.done', turn: 't1', note: 'Stopped.', usage: { credits: 0, tokens: 0 }, balance: 4 },
      {
        type: 'turn.done',
        turn: 't1',
        usage: { credits: 0.01, tokens: 300 },
        balance: 4,
        transcript: { sessionId: 's-1', data: 'H4sIAAAAAAAAAw==' },
      },
      { type: 'session.error', error: { message: 'No access', code: 'project_forbidden' } },
      { type: 'session.error', error: { message: 'Too many', code: 'too_many_sessions' } },
      { type: 'event', turn: 't1', error: { message: 'Busy', code: 'queue_full' } },
      { type: 'session.error', error: { message: 'Bad transcript', code: 'transcript_rejected' } },
    ]
    for (const message of messages) expect(accepts(message)).toEqual(message)
  })

  it('refuses an unknown message type and anything that is not an object', () => {
    expect(refuses({ type: 'turn.paused', turn: 't1' })).toBe('unknown message type')
    expect(refuses(null)).toBe('message must be an object')
    expect(refuses([])).toBe('message must be an object')
    expect(refuses('turn.done')).toBe('message must be an object')
  })

  it('ignores unknown fields, at any depth', () => {
    expect(accepts({ type: 'turn.queued', turn: 't1', position: 1, eta: 3 })).toEqual({
      type: 'turn.queued',
      turn: 't1',
      position: 1,
    })
    expect(accepts({ type: 'turn.done', turn: 't', usage: { credits: 0, tokens: 0, usd: 0 }, balance: 0 })).toEqual({
      type: 'turn.done',
      turn: 't',
      usage: { credits: 0, tokens: 0 },
      balance: 0,
    })
    expect(accepts({ type: 'event', turn: 't', command: { command: 'ls', cwd: '/' }, seq: 4 })).toEqual({
      type: 'event',
      turn: 't',
      command: { command: 'ls' },
    })
    expect(accepts({ type: 'rpc.exec', id: 'r1', turn: 't1', command: 'ls', timeoutMs: 5 })).toEqual({
      type: 'rpc.exec',
      id: 'r1',
      turn: 't1',
      command: 'ls',
    })
    expect(
      accepts({
        type: 'turn.done',
        turn: 't1',
        usage: { credits: 0, tokens: 0 },
        balance: 0,
        transcript: { sessionId: 's1', data: 'AAAA', size: 3 },
      }),
    ).toMatchObject({ transcript: { sessionId: 's1', data: 'AAAA' } })
  })

  it('drops the tiers it does not know from models', () => {
    expect(accepts({ type: 'session.ready', balance: 3, models: ['expert', 'basic', 7, 'advanced'] })).toEqual({
      type: 'session.ready',
      balance: 3,
      models: ['basic', 'advanced'],
    })
  })

  it('reads an error code it does not know as the generic one', () => {
    expect(UNKNOWN_ERROR_CODE).toBe('agent_failed')
    expect(accepts({ type: 'session.error', error: { message: 'x', code: 'teapot' } })).toEqual({
      type: 'session.error',
      error: { message: 'x', code: UNKNOWN_ERROR_CODE },
    })
    expect(accepts({ type: 'event', turn: 't1', error: { message: 'x', code: 'teapot' } })).toEqual({
      type: 'event',
      turn: 't1',
      error: { message: 'x', code: UNKNOWN_ERROR_CODE },
    })
  })

  it('refuses values of the wrong type', () => {
    expect(refuses({ type: 'session.ready', balance: '3', models: [] })).toBe('balance must be a number')
    expect(refuses({ type: 'session.ready', balance: 3, models: 'basic' })).toBe('models must be an array')
    expect(refuses({ type: 'session.ready', balance: Number.NaN, models: [] })).toBe('balance must be a number')
    expect(refuses({ type: 'turn.started', turn: 't1', conversationId: '' })).toBe('conversationId must not be empty')
    expect(refuses({ type: 'rpc.exec', id: 'r1', turn: 't1', command: 7 })).toBe('command must be a string')
    expect(refuses({ type: 'rpc.exec', id: 'r1', command: 'ls' })).toBe('turn must be a string')
    expect(refuses({ type: 'rpc.exec', id: 'r1', turn: '', command: 'ls' })).toBe('turn must not be empty')
    expect(refuses({ type: 'turn.done', turn: 't1', usage: null, balance: 0 })).toBe('usage must be an object')
    expect(refuses({ type: 'session.error', error: { message: 'x', code: 7 } })).toBe('code must be a string')
    expect(refuses({ type: 'session.error', error: { code: 'agent_failed' } })).toBe('message must be a string')
  })

  it('refuses a transcript that is not an id and base64', () => {
    const done = (transcript: unknown) => ({
      type: 'turn.done',
      turn: 't1',
      usage: { credits: 0, tokens: 0 },
      balance: 0,
      transcript,
    })
    expect(refuses(done({ sessionId: 's 1', data: 'AAAA' }))).toBe('transcript.sessionId is not an id')
    expect(refuses(done({ sessionId: 's1', data: 'A*AA' }))).toBe('transcript.data is not base64')
    expect(refuses(done({ sessionId: 's1', data: '' }))).toBe('data must not be empty')
    expect(refuses(done('AAAA'))).toBe('transcript must be an object')
  })

  it('refuses an event that carries none, or more than one, of its parts', () => {
    expect(refuses({ type: 'event', turn: 't1' })).toContain('exactly one')
    expect(refuses({ type: 'event', turn: 't1', text: 'a', activity: { description: 'b' } })).toContain('exactly one')
  })
})

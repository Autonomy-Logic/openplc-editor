// @vitest-environment node
import { AGENT_LIMITS, base64DecodedBytes, decodeEditorMessage } from '../agent-protocol'

const turnStart = (overrides: Record<string, unknown> = {}) => ({
  type: 'turn.start',
  turn: 't1',
  prompt: 'hello',
  systemPrompt: 'you are helpful',
  skillsVersion: '1.0.0',
  model: 'medium',
  web: false,
  fresh: true,
  attachments: [],
  ...overrides,
})

const sessionStart = (overrides: Record<string, unknown> = {}) => ({
  type: 'session.start',
  protocol: 1,
  editor: { kind: 'desktop', version: '1' },
  storage: 'client',
  ...overrides,
})

function expectRefused(raw: unknown, reason?: RegExp) {
  const result = decodeEditorMessage(raw)
  expect(result.ok).toBe(false)
  if (!result.ok && reason) expect(result.error).toMatch(reason)
}

describe('decodeEditorMessage', () => {
  it('accepts a full cloud session.start', () => {
    const result = decodeEditorMessage({
      type: 'session.start',
      protocol: 1,
      editor: { kind: 'web', version: '4.2.0' },
      storage: 'cloud',
      projectId: 'p_1',
      conversationId: 'c-2',
    })
    expect(result).toEqual({
      ok: true,
      message: {
        type: 'session.start',
        protocol: 1,
        editor: { kind: 'web', version: '4.2.0' },
        storage: 'cloud',
        projectId: 'p_1',
        conversationId: 'c-2',
      },
    })
  })

  it('accepts a client session.start with a held transcript', () => {
    const data = Buffer.from('gzip bytes').toString('base64')
    const result = decodeEditorMessage(
      sessionStart({
        conversationId: 'c-2',
        transcript: { sessionId: 'sess_1', data },
      }),
    )
    expect(result).toEqual({
      ok: true,
      message: {
        type: 'session.start',
        protocol: 1,
        editor: { kind: 'desktop', version: '1' },
        storage: 'client',
        conversationId: 'c-2',
        transcript: { sessionId: 'sess_1', data },
      },
    })
  })

  it('accepts client session.start without the optional ids and any protocol number', () => {
    expect(decodeEditorMessage(sessionStart({ protocol: 7 })).ok).toBe(true)
  })

  it('enforces the storage rules of session.start', () => {
    const { storage: _storage, ...noStorage } = sessionStart()
    expectRefused(noStorage, /storage must be one of/)
    expectRefused(sessionStart({ storage: 'disk' }), /storage must be one of/)
    expectRefused(sessionStart({ storage: 'cloud' }), /cloud storage needs projectId/)
    expectRefused(
      sessionStart({
        storage: 'cloud',
        projectId: 'p1',
        conversationId: 'c1',
        transcript: { sessionId: 's1', data: 'AAAA' },
      }),
      /cloud storage takes no transcript/,
    )
    expectRefused(sessionStart({ projectId: 'p1' }), /client storage takes no projectId/)
    expectRefused(sessionStart({ transcript: { sessionId: 's1', data: 'AAAA' } }), /transcript needs conversationId/)
  })

  it('validates the held transcript', () => {
    const held = (transcript: unknown) => sessionStart({ conversationId: 'c1', transcript })
    expectRefused(held('AAAA'), /transcript must be an object/)
    expectRefused(held({ sessionId: 's1', data: 'AAAA', size: 3 }), /unknown field "size"/)
    expectRefused(held({ sessionId: 'a b', data: 'AAAA' }), /sessionId/)
    expectRefused(held({ sessionId: 's1', data: '' }), /data is too short/)
    expectRefused(held({ sessionId: 's1', data: 'not base64!' }), /not base64/)
    const max = AGENT_LIMITS.maxTranscriptBytes
    expect(decodeEditorMessage(held({ sessionId: 's1', data: Buffer.alloc(max).toString('base64') })).ok).toBe(true)
    expectRefused(
      held({ sessionId: 's1', data: Buffer.alloc(max + 1).toString('base64') }),
      /transcript.data is (longer|larger)/,
    )
  })

  it('accepts a valid turn.start with attachments', () => {
    const data = Buffer.from('png bytes').toString('base64')
    const result = decodeEditorMessage(
      turnStart({
        attachments: [{ name: 'a.png', mediaType: 'image/png', data }],
      }),
    )
    expect(result.ok).toBe(true)
  })

  it('accepts turn.cancel and rpc.result', () => {
    expect(decodeEditorMessage({ type: 'turn.cancel', turn: 't1' }).ok).toBe(true)
    expect(
      decodeEditorMessage({
        type: 'rpc.result',
        id: 'r1',
        stdout: 'ok',
        stderr: '',
        exitCode: 0,
      }).ok,
    ).toBe(true)
  })

  it.each([
    [null, /object/],
    ['text', /object/],
    [[], /object/],
    [{ type: 'nope' }, /unknown message type/],
    [{}, /unknown message type/],
  ])('refuses %j', (raw, reason) => expectRefused(raw, reason))

  it('refuses unknown fields at every level', () => {
    expectRefused(turnStart({ extra: 1 }), /unknown field "extra"/)
    expectRefused(sessionStart({ editor: { kind: 'web', version: '1', os: 'x' } }), /unknown field "os"/)
    expectRefused(
      turnStart({
        attachments: [{ name: 'a', mediaType: 'image/png', data: 'AAAA', size: 3 }],
      }),
      /unknown field "size"/,
    )
    expectRefused({ type: 'turn.cancel', turn: 't', reason: 'x' })
  })

  it('refuses wrong types and values', () => {
    expectRefused(turnStart({ model: 'opus' }), /model must be one of/)
    expectRefused(turnStart({ web: 'yes' }), /web must be a boolean/)
    expectRefused(turnStart({ fresh: 1 }), /fresh must be a boolean/)
    expectRefused(turnStart({ prompt: '' }), /prompt is too short/)
    expectRefused(turnStart({ turn: 'has space' }), /turn has characters/)
    expectRefused(turnStart({ turn: 'x'.repeat(65) }), /turn is longer/)
    expectRefused(turnStart({ attachments: 'none' }), /attachments must be an array/)
    expectRefused(sessionStart({ protocol: '1' }), /protocol/)
    expectRefused(sessionStart({ editor: { kind: 'tv', version: '1' } }), /kind/)
    expectRefused({ type: 'rpc.result', id: 'r', stdout: '', stderr: '', exitCode: 1.5 }, /exitCode/)
    expectRefused({ type: 'rpc.result', id: 'r', stdout: 1, stderr: '', exitCode: 0 }, /stdout/)
  })

  it('enforces the length caps', () => {
    expectRefused(turnStart({ prompt: 'x'.repeat(AGENT_LIMITS.maxPromptLength + 1) }), /prompt is longer/)
    expectRefused(
      turnStart({
        systemPrompt: 'x'.repeat(AGENT_LIMITS.maxSystemPromptLength + 1),
      }),
      /systemPrompt is longer/,
    )
    expect(decodeEditorMessage(turnStart({ prompt: 'x'.repeat(AGENT_LIMITS.maxPromptLength) })).ok).toBe(true)
    expectRefused(
      {
        type: 'rpc.result',
        id: 'r',
        stdout: 'x'.repeat(AGENT_LIMITS.maxRpcOutputLength + 1),
        stderr: '',
        exitCode: 0,
      },
      /stdout is longer/,
    )
  })

  it('enforces the attachment limits', () => {
    const one = { name: 'a.pdf', mediaType: 'application/pdf', data: 'AAAA' }
    expect(decodeEditorMessage(turnStart({ attachments: Array(5).fill(one) })).ok).toBe(true)
    expectRefused(turnStart({ attachments: Array(6).fill(one) }), /at most 5 attachments/)
    expectRefused(turnStart({ attachments: [{ ...one, mediaType: 'text/plain' }] }), /mediaType/)
    expectRefused(turnStart({ attachments: [{ ...one, data: 'not base64!' }] }), /not base64/)
    expectRefused(turnStart({ attachments: [{ ...one, data: 'AAA' }] }), /not base64/)
    expectRefused(turnStart({ attachments: [{ ...one, name: '' }] }), /name is too short/)
    const maxBytes = AGENT_LIMITS.maxAttachmentBytes
    const exact = Buffer.alloc(maxBytes).toString('base64')
    expect(decodeEditorMessage(turnStart({ attachments: [{ ...one, data: exact }] })).ok).toBe(true)
    const over = Buffer.alloc(maxBytes + 1).toString('base64')
    expectRefused(turnStart({ attachments: [{ ...one, data: over }] }))
  })
})

describe('base64DecodedBytes', () => {
  it.each([0, 1, 2, 3, 4, 100])('matches Buffer for %i bytes', (size) => {
    expect(base64DecodedBytes(Buffer.alloc(size).toString('base64'))).toBe(size)
  })
})

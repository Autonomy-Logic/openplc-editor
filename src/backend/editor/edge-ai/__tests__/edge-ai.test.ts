/**
 * The AI proxy, with the transport stubbed and the parsing real: SSE reassembly across
 * chunk boundaries, every frame reaching the consumer, and the
 * failure taxonomy (signed-out / billing / http / unreachable) staying intact.
 */

import type { AISSEEvent } from '../../../../middleware/shared/ports/ai-port'
import { edgeAccessToken, edgeAuthedRequest } from '../../edge-account/edge-account-service'
import type { EdgeStreamHandle, EdgeStreamSink } from '../../edge-account/edge-http'
import { EdgeStreamHttpError, edgeStreamRequest } from '../../edge-account/edge-http'
import type { AiStreamSink, EdgeAiFailure } from '..'
import {
  createConversation,
  clearConversations,
  deleteConversation,
  fetchAiCredits,
  fetchAiEntitlements,
  fetchAiUsage,
  getConversation,
  listConversations,
  renameConversation,
  requestAgentTicket,
  sendAiTelemetry,
  streamAiCompletion,
  warmAi,
} from '..'

jest.mock('../../edge-account/edge-account-service', () => ({
  edgeAuthedRequest: jest.fn(),
  edgeAccessToken: jest.fn(),
}))

// Only the transport is stubbed; `EdgeStreamHttpError` and the JSON helpers stay real.
jest.mock('../../edge-account/edge-http', () => ({
  ...jest.requireActual<typeof import('../../edge-account/edge-http')>('../../edge-account/edge-http'),
  edgeStreamRequest: jest.fn(),
}))

const request = jest.mocked(edgeAuthedRequest)
const token = jest.mocked(edgeAccessToken)
const stream = jest.mocked(edgeStreamRequest)

/** One opened stream: the sink the module handed the transport, and the cancel it got back. */
type OpenedStream = { path: string; accessToken: string | null | undefined; sink: EdgeStreamSink; cancel: jest.Mock }

const opened: OpenedStream[] = []

/** A sink that records what the module decided, in order. */
function recordingSink(): AiStreamSink & { events: AISSEEvent[]; calls: string[]; failures: EdgeAiFailure[] } {
  const events: AISSEEvent[] = []
  const calls: string[] = []
  const failures: EdgeAiFailure[] = []

  return {
    events,
    calls,
    failures,
    onEvent(event) {
      calls.push('event')
      events.push(event)
    },
    onEnd() {
      calls.push('end')
    },
    onFailure(failure) {
      calls.push('failure')
      failures.push(failure)
    },
  }
}

/** Just the prose, for the assertions that are only about reassembly. */
function deltas(events: AISSEEvent[]): string[] {
  return events.flatMap((event) => (event.type === 'content_block_delta' ? [event.delta] : []))
}

/** Let the module's own promise chain run — the token is fetched before the request. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

/** The nth stream the module opened, once it has opened it. */
async function nthStream(index: number): Promise<OpenedStream> {
  for (let attempt = 0; attempt < 50 && opened.length <= index; attempt += 1) {
    await settle()
  }

  const entry = opened[index]

  if (!entry) {
    throw new Error(`No stream opened at index ${index}`)
  }

  return entry
}

function ok(data: unknown, status = 200) {
  return { status, body: JSON.stringify({ statusCode: status, data }) }
}

const ENTITLEMENTS = {
  source: {
    subscriptionId: 's1',
    subscriptionStatus: 'active',
    planSlug: 'pro',
    planDisplayName: 'Pro',
    planLevelSlug: 'plus',
    tier: 2,
  },
  limits: {
    maxOrchestrators: 3,
    maxDevices: null,
    maxPrivateProjects: 10,
    maxPublicProjects: null,
    maxOrgMembers: 5,
    maxTeamWorkspaces: 1,
  },
  credits: { monthlyCredits: 10, rateLimitWindowHours: 6, rateLimitWindowPercent: 25, marginPercent: null },
  features: { hasAiChat: true, hasVersionControl: false },
}

beforeEach(() => {
  jest.clearAllMocks()
  opened.length = 0

  token.mockResolvedValue('live-token')

  stream.mockImplementation((path, init, sink): EdgeStreamHandle => {
    const cancel = jest.fn()

    opened.push({ path, accessToken: init.accessToken, sink, cancel })

    return { cancel }
  })
})

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------

describe('streaming an answer', () => {
  it('reassembles a frame that arrived split across two chunks', async () => {
    const sink = recordingSink()

    streamAiCompletion({ messages: [] }, sink)

    const { sink: transport } = await nthStream(0)

    // The break falls inside the JSON, which is where a per-chunk parser loses the
    // frame entirely rather than merely mis-ordering it.
    transport.onChunk('data: {"type":"content_block_delta","delta":"Hel')
    transport.onChunk('lo"}\ndata: {"type":"content_block_delta","delta":" world"}\n')

    expect(deltas(sink.events)).toEqual(['Hello', ' world'])
    expect(sink.calls).toEqual(['event', 'event'])
  })

  it('emits a trailing frame that never got its newline', async () => {
    const sink = recordingSink()

    streamAiCompletion({}, sink)

    const { sink: transport } = await nthStream(0)

    transport.onChunk('data: {"type":"content_block_delta","delta":"tail"}')
    transport.onEnd()
    await settle()

    // Dropping it would lose the last words of the answer.
    expect(deltas(sink.events)).toEqual(['tail'])
    expect(sink.calls).toEqual(['event', 'end'])
  })

  it('ends on [DONE] and stops the upstream request there', async () => {
    const sink = recordingSink()

    streamAiCompletion({}, sink)

    const { sink: transport, cancel } = await nthStream(0)

    transport.onChunk('data: {"type":"content_block_delta","delta":"hi"}\ndata: [DONE]\n\n')
    await settle()

    // The sentinel is forwarded too: the consumer sees the frame that ended the
    // stream, not merely the fact that it ended.
    expect(sink.calls).toEqual(['event', 'event', 'end'])
    expect(sink.events.at(-1)).toEqual({ type: 'message_stop', stopReason: undefined })
    // Everything the server generates after the sentinel is billed to someone who
    // will never read it.
    expect(cancel).toHaveBeenCalledTimes(1)

    // A late frame from a connection that has not finished closing is not a second
    // answer.
    transport.onChunk('data: {"type":"content_block_delta","delta":"late"}\n')
    expect(deltas(sink.events)).toEqual(['hi'])
  })

  it('drops a frame it cannot read rather than guessing at it', async () => {
    const sink = recordingSink()

    streamAiCompletion({}, sink)

    const { sink: transport } = await nthStream(0)

    transport.onChunk(': heartbeat\n')
    transport.onChunk('data: not json\n')
    // A delta that is not a string would otherwise be concatenated into the answer as
    // `[object Object]`.
    transport.onChunk('data: {"type":"content_block_delta","delta":{"nope":true}}\n')
    // A frame type this build has never heard of is not an error either — the server
    // is free to add one, and an old editor must keep reading past it.
    transport.onChunk('data: {"type":"thinking_delta","delta":"hmm"}\n')
    transport.onEnd()
    await settle()

    expect(sink.calls).toEqual(['end'])
  })

  it('reports an in-band error event as a failure of the model, not of the request', async () => {
    const sink = recordingSink()

    streamAiCompletion({}, sink)

    const { path, sink: transport } = await nthStream(0)

    expect(path).toBe('/ai/complete')

    transport.onChunk('data: {"type":"error","error":"upstream refused"}\n')
    await settle()

    // Forwarded AND terminal: a consumer rendering the transcript sees the frame that
    // ended it, and the caller still gets a failure rather than a silent stop.
    expect(sink.events).toEqual([{ type: 'error', error: 'upstream refused' }])
    expect(sink.calls).toEqual(['event', 'failure'])
    // Status 0: the request itself was accepted, so there is no HTTP status to blame.
    expect(sink.failures).toEqual([{ kind: 'http', status: 0, message: 'upstream refused' }])
  })

  it('hands the 402 billing payload to the caller intact', async () => {
    const sink = recordingSink()

    streamAiCompletion({}, sink)

    const { sink: transport } = await nthStream(0)

    // Wrapped under `error` the way Edge's global exception filter writes it.
    const body = JSON.stringify({
      timestamp: '2026-09-08T00:00:00.000Z',
      path: '/ai/complete',
      statusCode: 402,
      error: {
        error: 'insufficient_acu',
        status: 402,
        code: 'insufficient_credits',
        message: 'You are out of credits for this month.',
        // In ACU for older editors; never read.
        remaining: 1875,
        required: 6250,
        monthlyLimit: 625000,
        credits: { remaining: 3, required: 10, monthlyLimit: 1000 },
        reactivateUrl: 'https://billing.example/upgrade',
      },
    })

    transport.onError(new EdgeStreamHttpError(402, body))
    await settle()

    expect(sink.failures).toEqual([
      {
        kind: 'billing',
        status: 402,
        message: 'You are out of credits for this month.',
        billing: {
          code: 'insufficient_acu',
          message: 'You are out of credits for this month.',
          remaining: 3,
          required: 10,
          monthlyLimit: 1000,
          reactivateUrl: 'https://billing.example/upgrade',
          subscriptionStatus: undefined,
          resetsAt: undefined,
        },
      },
    ])
  })

  it('leaves the credit numbers out of a 402 without a credits block, never showing the ACU ones', async () => {
    request.mockResolvedValueOnce({
      status: 402,
      body: JSON.stringify({
        error: {
          error: 'insufficient_acu',
          message: 'Out of credits.',
          remaining: 1875,
          required: 6250,
          monthlyLimit: 625000,
        },
      }),
    })

    await expect(fetchAiCredits()).resolves.toEqual({
      ok: false,
      failure: {
        kind: 'billing',
        status: 402,
        message: 'Out of credits.',
        billing: {
          code: 'insufficient_acu',
          message: 'Out of credits.',
          remaining: undefined,
          required: undefined,
          monthlyLimit: undefined,
          subscriptionStatus: undefined,
          reactivateUrl: undefined,
          resetsAt: undefined,
        },
      },
    })
  })

  it('treats a structured 429 as billing too, so the same modal can explain it', async () => {
    const sink = recordingSink()

    streamAiCompletion({}, sink)

    const { sink: transport } = await nthStream(0)

    transport.onError(
      new EdgeStreamHttpError(
        429,
        JSON.stringify({
          error: 'rate_limit_exceeded',
          message: 'Too many AI requests in the recent window.',
          resetsAt: '2026-09-08T12:00:00.000Z',
        }),
      ),
    )
    await settle()

    const [failure] = sink.failures

    // `resetsAt` is the only thing that tells the user when to come back.
    expect(failure).toMatchObject({
      kind: 'billing',
      status: 429,
      billing: { code: 'rate_limit_exceeded', resetsAt: '2026-09-08T12:00:00.000Z' },
    })
  })

  it('surfaces the reason Edge gave, from under the envelope its filter wraps it in', async () => {
    const sink = recordingSink()

    streamAiCompletion({}, sink)

    const { sink: transport } = await nthStream(0)

    // `GlobalExceptionFilter` re-wraps the thrown body under `error`; must read from there, not root `message`.
    transport.onError(
      new EdgeStreamHttpError(
        400,
        JSON.stringify({
          timestamp: '2026-09-11T12:00:00.000Z',
          path: '/ai/complete',
          method: 'POST',
          statusCode: 400,
          error: { message: ['messages must contain no more than 100 elements'], error: 'Bad Request' },
        }),
      ),
    )
    await settle()

    expect(sink.failures).toEqual([
      { kind: 'http', status: 400, message: 'messages must contain no more than 100 elements' },
    ])
  })

  it('still reads a bare failure body, which is what the guard itself throws', async () => {
    const sink = recordingSink()

    streamAiCompletion({}, sink)

    const { sink: transport } = await nthStream(0)

    transport.onError(new EdgeStreamHttpError(404, JSON.stringify({ message: 'No active subscription' })))
    await settle()

    expect(sink.failures).toEqual([{ kind: 'http', status: 404, message: 'No active subscription' }])
  })

  it('reads a lapsed payment method as a billing refusal, so the modal can offer the fix', async () => {
    const sink = recordingSink()

    streamAiCompletion({}, sink)

    const { sink: transport } = await nthStream(0)

    // One of several codes CreditGuard throws; must parse into a billing failure with a payment CTA.
    transport.onError(
      new EdgeStreamHttpError(
        402,
        JSON.stringify({
          statusCode: 402,
          error: {
            error: 'subscription_past_due',
            message: 'Your subscription is past due. Update your payment method to restore AI access.',
            subscriptionStatus: 'past_due',
            reactivateUrl: 'https://edge.example/billing',
          },
        }),
      ),
    )
    await settle()

    expect(sink.failures).toEqual([
      expect.objectContaining({
        kind: 'billing',
        status: 402,
        billing: expect.objectContaining({
          code: 'subscription_past_due',
          subscriptionStatus: 'past_due',
          reactivateUrl: 'https://edge.example/billing',
        }),
      }),
    ])
  })

  it('leaves an unrecognised 429 as an ordinary failure', async () => {
    const sink = recordingSink()

    streamAiCompletion({}, sink)

    const { sink: transport } = await nthStream(0)

    transport.onError(new EdgeStreamHttpError(429, '<html>too many requests</html>'))
    await settle()

    // A proxy's own throttling must not open an exhaustion modal with nothing in it.
    expect(sink.failures).toEqual([{ kind: 'http', status: 429, message: 'Autonomy Edge answered 429.' }])
  })

  it('renews once and retries when a live-looking token is refused', async () => {
    token.mockResolvedValueOnce('stale-token').mockResolvedValueOnce('fresh-token')

    const sink = recordingSink()

    streamAiCompletion({ messages: [] }, sink)

    const first = await nthStream(0)

    expect(first.accessToken).toBe('stale-token')
    // Revoked from another device, or invalidated by a password change — neither of
    // which the token's own `exp` can reveal.
    first.sink.onError(new EdgeStreamHttpError(401, '{}'))

    const second = await nthStream(1)

    expect(token).toHaveBeenNthCalledWith(2, { forceRenewal: true })
    expect(second.accessToken).toBe('fresh-token')

    second.sink.onChunk('data: {"type":"content_block_delta","delta":"ok"}\ndata: [DONE]\n')
    await settle()

    expect(deltas(sink.events)).toEqual(['ok'])
    expect(sink.calls).toEqual(['event', 'event', 'end'])
  })

  it('gives up as signed out when the retry is refused too', async () => {
    const sink = recordingSink()

    streamAiCompletion({}, sink)

    const first = await nthStream(0)
    first.sink.onError(new EdgeStreamHttpError(401, '{}'))

    const second = await nthStream(1)
    second.sink.onError(new EdgeStreamHttpError(401, '{}'))

    await settle()

    expect(sink.failures).toEqual([{ kind: 'signed-out', message: expect.any(String) }])
    expect(stream).toHaveBeenCalledTimes(2)
  })

  it('says signed out without opening a request when there is no session', async () => {
    token.mockResolvedValue(null)

    const sink = recordingSink()

    streamAiCompletion({}, sink)
    await settle()

    expect(stream).not.toHaveBeenCalled()
    expect(sink.failures).toEqual([{ kind: 'signed-out', message: expect.any(String) }])
  })

  it('surfaces a transport failure as unreachable, never as a denial', async () => {
    const sink = recordingSink()

    streamAiCompletion({}, sink)

    const { sink: transport } = await nthStream(0)

    transport.onError(new Error('ECONNRESET'))
    await settle()

    expect(sink.failures).toEqual([{ kind: 'unreachable', message: 'ECONNRESET' }])
  })

  it('reports a renewal that never reached the server as unreachable', async () => {
    token.mockRejectedValue(new Error('offline'))

    const sink = recordingSink()

    streamAiCompletion({}, sink)
    await settle()

    // Offline is not signed out.
    expect(sink.failures).toEqual([{ kind: 'unreachable', message: 'offline' }])
  })

  it('cancels the upstream request and stops delivering', async () => {
    const sink = recordingSink()

    const handle = streamAiCompletion({}, sink)

    const { sink: transport, cancel } = await nthStream(0)

    transport.onChunk('data: {"type":"content_block_delta","delta":"partial"}\n')

    handle.cancel()

    expect(cancel).toHaveBeenCalledTimes(1)

    // Nothing is owed to a caller that asked to stop — not even the news that it
    // stopped.
    transport.onChunk('data: {"type":"content_block_delta","delta":"more"}\n')
    transport.onEnd()

    expect(deltas(sink.events)).toEqual(['partial'])
    expect(sink.calls).toEqual(['event'])
  })

  it('honours a cancel that arrives before the request was even opened', async () => {
    let release: (value: string) => void = () => undefined

    token.mockReturnValue(new Promise<string>((resolve) => (release = resolve)))

    const sink = recordingSink()
    const handle = streamAiCompletion({}, sink)

    handle.cancel()
    release('live-token')
    await settle()

    expect(sink.calls).toEqual([])
  })

  it('posts the body it was given, unread, to the route for its kind', async () => {
    streamAiCompletion({ prefix: 'a', suffix: 'b' }, recordingSink())

    await nthStream(0)

    expect(stream).toHaveBeenCalledWith(
      '/ai/complete',
      expect.objectContaining({ method: 'POST', json: { prefix: 'a', suffix: 'b' }, accessToken: 'live-token' }),
      expect.anything(),
    )
  })
})

// ---------------------------------------------------------------------------
// Buffered routes
// ---------------------------------------------------------------------------

describe('the buffered routes', () => {
  it('reads entitlements out of the envelope', async () => {
    request.mockResolvedValueOnce(ok(ENTITLEMENTS))

    await expect(fetchAiEntitlements()).resolves.toEqual({ ok: true, data: ENTITLEMENTS })
    expect(request).toHaveBeenCalledWith('/me/entitlements', {})
  })

  it('defaults a feature flag it cannot read to off rather than failing the whole read', async () => {
    request.mockResolvedValueOnce(ok({ ...ENTITLEMENTS, features: { hasAiChat: true, hasSomethingNew: 'yes' } }))

    const result = await fetchAiEntitlements()

    expect(result).toEqual({
      ok: true,
      data: expect.objectContaining({ features: { hasAiChat: true, hasSomethingNew: false } }),
    })
  })

  it('reads usage and credits', async () => {
    const usage = {
      source: ENTITLEMENTS.source,
      orchestrators: { used: 1, limit: 3, remaining: 2 },
      devices: { used: 0, limit: null, remaining: null },
      privateProjects: { used: 2, limit: 10, remaining: 8 },
      publicProjects: { used: 0, limit: null, remaining: null },
      organizations: { used: 0, allowed: true },
      credits: { used: 1.5, monthlyLimit: 10, remaining: 8.5, rateLimitWindowHours: 6, rateLimitWindowPercent: 25 },
    }
    const legacy = {
      used: 937.5,
      monthlyLimit: 6250,
      remaining: 5312.5,
      rateLimitWindowHours: 6,
      rateLimitWindowPercent: 25,
    }

    request.mockResolvedValueOnce(ok({ ...usage, acu: legacy }))
    const read = await fetchAiUsage()
    expect(read).toEqual({ ok: true, data: usage })
    expect(read.ok && 'acu' in read.data).toBe(false)
    expect(request).toHaveBeenCalledWith('/me/usage', {})

    const credits = { credits_used: 4, credits_total: 50, tier: 'pro', current_period_end: null }

    request.mockResolvedValueOnce(ok(credits))
    await expect(fetchAiCredits()).resolves.toEqual({ ok: true, data: credits })
    expect(request).toHaveBeenCalledWith('/ai/credits', {})
  })

  it('reads usage without credits from a server that sends only the ACU block', async () => {
    const usage = {
      source: ENTITLEMENTS.source,
      orchestrators: { used: 1, limit: 3, remaining: 2 },
      devices: { used: 0, limit: null, remaining: null },
      privateProjects: { used: 2, limit: 10, remaining: 8 },
      publicProjects: { used: 0, limit: null, remaining: null },
      organizations: { used: 0, allowed: true },
    }

    request.mockResolvedValueOnce(
      ok({
        ...usage,
        acu: { used: 100, monthlyLimit: 1000, remaining: 900, rateLimitWindowHours: 6, rateLimitWindowPercent: 25 },
      }),
    )
    const read = await fetchAiUsage()

    expect(read).toEqual({ ok: true, data: usage })
    expect(read.ok ? read.data.credits : 'failed').toBeUndefined()
  })

  it('rejects a 2xx whose body is not the shape it claims to be', async () => {
    request.mockResolvedValueOnce(ok({ source: ENTITLEMENTS.source }))

    // Handing a half-read payload to the UI as if it were whole is the failure this
    // prevents.
    await expect(fetchAiEntitlements()).resolves.toEqual({
      ok: false,
      failure: { kind: 'http', status: 200, message: 'Autonomy Edge returned an unreadable response.' },
    })
  })

  it('says signed out when there is no session to spend', async () => {
    request.mockResolvedValueOnce(null)

    await expect(fetchAiUsage()).resolves.toEqual({
      ok: false,
      failure: { kind: 'signed-out', message: expect.any(String) },
    })
  })

  it('says unreachable when the server never answered', async () => {
    request.mockRejectedValueOnce(new Error('ENOTFOUND'))

    await expect(fetchAiUsage()).resolves.toEqual({ ok: false, failure: { kind: 'unreachable', message: 'ENOTFOUND' } })
  })

  it('carries a billing refusal off a buffered route as well', async () => {
    request.mockResolvedValueOnce({
      status: 402,
      body: JSON.stringify({
        error: 'subscription_inactive',
        message: 'Subscription paused.',
        subscriptionStatus: 'paused',
      }),
    })

    await expect(fetchAiCredits()).resolves.toEqual({
      ok: false,
      failure: {
        kind: 'billing',
        status: 402,
        message: 'Subscription paused.',
        billing: {
          code: 'subscription_inactive',
          message: 'Subscription paused.',
          subscriptionStatus: 'paused',
          remaining: undefined,
          required: undefined,
          monthlyLimit: undefined,
          reactivateUrl: undefined,
          resetsAt: undefined,
        },
      },
    })
  })

  it("reads Nest's validation array into one readable line", async () => {
    request.mockResolvedValueOnce({
      status: 400,
      body: JSON.stringify({ message: ['title too long', 'title required'] }),
    })

    await expect(createConversation({ projectId: 'p1' })).resolves.toEqual({
      ok: false,
      failure: { kind: 'http', status: 400, message: 'title too long; title required' },
    })
  })
})

// ---------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------

describe('conversations', () => {
  const SUMMARY = { id: 'c1', title: 'Motor control', lastModel: 'sonnet', createdAt: 'then', updatedAt: 'now' }
  const DETAIL = {
    id: 'c1',
    userId: 'u1',
    projectId: 'p1',
    title: 'Motor control',
    lastModel: null,
    messages: [
      {
        id: 'm1',
        role: 'user',
        content: [{ type: 'text', text: 'hi' }],
        rating: null,
        turnIndex: 0,
        createdAt: 'then',
      },
    ],
    createdAt: 'then',
    updatedAt: 'now',
  }

  it('lists a project’s conversations, scoping the query', async () => {
    request.mockResolvedValueOnce(ok({ conversations: [SUMMARY] }))

    await expect(listConversations({ projectId: 'p1', limit: 10 })).resolves.toEqual({
      ok: true,
      data: { conversations: [SUMMARY] },
    })
    expect(request).toHaveBeenCalledWith('/ai/conversations?projectId=p1&limit=10', {})
  })

  it("lists the account's agent conversations, with no project, by kind", async () => {
    const agent = { ...SUMMARY, kind: 'agent', projectId: null, lastModel: null }
    request.mockResolvedValueOnce(ok({ conversations: [agent] }))

    await expect(listConversations({ kind: 'agent' })).resolves.toEqual({ ok: true, data: { conversations: [agent] } })
    expect(request).toHaveBeenCalledWith('/ai/conversations?kind=agent', {})
  })

  it('reads one transcript', async () => {
    request.mockResolvedValueOnce(ok({ conversation: DETAIL }))

    await expect(getConversation('c1')).resolves.toEqual({ ok: true, data: { conversation: DETAIL } })
    expect(request).toHaveBeenCalledWith('/ai/conversations/c1', {})
  })

  it('creates and renames, on the methods the route expects', async () => {
    request.mockResolvedValueOnce(ok({ conversation: DETAIL }))
    await createConversation({ projectId: 'p1', title: 'Motor control' })

    expect(request).toHaveBeenCalledWith('/ai/conversations', {
      method: 'POST',
      json: { projectId: 'p1', title: 'Motor control' },
    })

    request.mockResolvedValueOnce(ok({ conversation: { id: 'c1', title: 'Renamed' } }))
    await expect(renameConversation('c1', { title: 'Renamed' })).resolves.toEqual({
      ok: true,
      data: { conversation: { id: 'c1', title: 'Renamed' } },
    })

    // PATCH, not POST: the backend route is `@Patch(':conversationId')` and a POST
    // there is a 404 the UI would report as a lost conversation.
    expect(request).toHaveBeenCalledWith('/ai/conversations/c1', { method: 'PATCH', json: { title: 'Renamed' } })
  })

  it('treats the empty 204 from a delete as the success it is', async () => {
    request.mockResolvedValueOnce({ status: 204, body: '' })

    await expect(deleteConversation('c1')).resolves.toEqual({ ok: true, data: null })
    expect(request).toHaveBeenCalledWith('/ai/conversations/c1', { method: 'DELETE' })
  })

  it("clears a project's agent conversations with one DELETE", async () => {
    request.mockResolvedValueOnce({ status: 204, body: '' })

    await expect(clearConversations({ projectId: 'p 1', kind: 'agent' })).resolves.toEqual({ ok: true, data: null })
    expect(request).toHaveBeenCalledWith('/ai/conversations?projectId=p+1&kind=agent', { method: 'DELETE' })
  })

  it('still reports a real failure on a delete', async () => {
    request.mockResolvedValueOnce({ status: 403, body: JSON.stringify({ message: 'Not yours' }) })

    await expect(deleteConversation('c1')).resolves.toEqual({
      ok: false,
      failure: { kind: 'http', status: 403, message: 'Not yours' },
    })
  })
})

// ---------------------------------------------------------------------------
// Agent session ticket
// ---------------------------------------------------------------------------

describe('the agent session ticket', () => {
  const env = process.env

  beforeEach(() => {
    process.env = { ...env }
    delete process.env.OPENPLC_EDGE_API_URL
    delete process.env.OPENPLC_EDGE_AGENT_SOCKET_URL
  })

  afterAll(() => {
    process.env = env
  })

  it('posts an empty body and passes the answer on with the API origin as the socket origin', async () => {
    request.mockResolvedValueOnce({ status: 201, body: JSON.stringify({ ticket: 't', protocol: 1 }) })

    await expect(requestAgentTicket()).resolves.toEqual({
      ok: true,
      data: { status: 201, body: { ticket: 't', protocol: 1 }, socketUrl: 'https://api.autonomylogic.com' },
    })
    expect(request).toHaveBeenCalledWith('/ai/agent/tickets', { method: 'POST', json: {} })
  })

  it('takes the socket origin from the environment', async () => {
    process.env.OPENPLC_EDGE_API_URL = 'http://localhost:3333'
    process.env.OPENPLC_EDGE_AGENT_SOCKET_URL = 'http://localhost:3002/'
    request.mockResolvedValueOnce({ status: 503, body: 'not json' })

    await expect(requestAgentTicket()).resolves.toEqual({
      ok: true,
      data: { status: 503, body: null, socketUrl: 'http://localhost:3002' },
    })
  })

  it('refuses a cleartext socket origin on another machine', async () => {
    process.env.OPENPLC_EDGE_AGENT_SOCKET_URL = 'http://edge.example.com:3002'

    const result = await requestAgentTicket()

    expect(result.ok).toBe(false)
    expect(request).not.toHaveBeenCalled()
  })

  it('answers 401 with no session, and unreachable when Edge did not answer', async () => {
    request.mockResolvedValueOnce(null)
    await expect(requestAgentTicket()).resolves.toMatchObject({ ok: true, data: { status: 401, body: null } })

    request.mockRejectedValueOnce(new Error('ECONNREFUSED'))
    await expect(requestAgentTicket()).resolves.toEqual({
      ok: false,
      failure: { kind: 'unreachable', message: 'ECONNREFUSED' },
    })
  })
})

// ---------------------------------------------------------------------------
// Beacons
// ---------------------------------------------------------------------------

describe('the fire-and-forget routes', () => {
  it('posts telemetry and warms the cache', async () => {
    request.mockResolvedValue({ status: 202, body: '' })

    await sendAiTelemetry('chat_message', { model: 'sonnet' })
    expect(request).toHaveBeenCalledWith('/ai/telemetry', {
      method: 'POST',
      json: { event: 'chat_message', data: { model: 'sonnet' } },
    })

    await warmAi()
    expect(request).toHaveBeenCalledWith('/ai/warm', { method: 'POST', json: undefined })
  })

  it('never rejects, whatever the network does', async () => {
    request.mockRejectedValue(new Error('offline'))

    // An assistant that stops working because a beacon did would be a worse product
    // than one that measures nothing.
    await expect(sendAiTelemetry('completion_shown', {})).resolves.toBeUndefined()
    await expect(warmAi()).resolves.toBeUndefined()
  })
})

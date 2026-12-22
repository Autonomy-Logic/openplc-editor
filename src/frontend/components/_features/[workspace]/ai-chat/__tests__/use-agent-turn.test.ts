// @vitest-environment node
import { createClientAgentHistoryStore } from '@root/backend/shared/ai-agent/agent-history/client-history-store'
import { createCloudAgentHistoryStore } from '@root/backend/shared/ai-agent/agent-history/cloud-history-store'
import {
  createMemoryAgentHistoryCloud,
  createMemoryAgentHistoryFiles,
} from '@root/backend/shared/ai-agent/agent-history/testing'
import { agentShellSession, endAgentShellSession } from '@root/frontend/services/ai-shell/session'
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'
import { UNLIMITED_AGENT_HISTORY } from '@root/middleware/shared/ports/agent-history'
import {
  type AgentTurnEvent,
  type AgentTurnOptions,
  type AgentTurnRunner,
  type AgentTurnTranscript,
  setAgentTurnRunner,
} from '@root/middleware/shared/ports/agent-turn-runner'
import { type AnswerPart, renderAnswer, withEvent } from '@root/middleware/shared/utils/agent-history/visible-chat'

import {
  agentTurnState,
  cancelAgentTurn,
  openAgentSession,
  resetAgentTurns,
  resumeAgentConversation,
  sendAgentTurn,
  subscribeAgentTurn,
  userMessageText,
} from '../use-agent-turn'

const answer = (events: AgentTurnEvent[]): string =>
  renderAnswer(events.reduce<AnswerPart[]>((parts, event) => withEvent(parts, event), []))

describe('the shell agent answer in the chat', () => {
  it('shows what each command is for, not the command', () => {
    const text = answer([
      { type: 'command', command: 'cd /project; find . -type f | sort', description: 'Listing the project files' },
    ])
    expect(text).toBe('- _Listing the project files_')
    expect(text).not.toContain('find')
  })

  it('groups consecutive commands into one list and starts a new one after text', () => {
    const text = answer([
      { type: 'command', command: 'a', description: 'Reading the skill' },
      { type: 'command', command: 'b', description: 'Creating the function' },
      { type: 'text', text: 'Done with the function.' },
      { type: 'command', command: 'c', description: 'Compiling the project' },
    ])
    expect(text).toBe(
      '- _Reading the skill_\n- _Creating the function_\n\nDone with the function.\n\n- _Compiling the project_',
    )
  })

  it('uses a plain label when the agent gave no description', () => {
    expect(answer([{ type: 'command', command: 'ls' }])).toBe('- _Ran a shell command_')
    expect(answer([{ type: 'command', command: 'ls', description: '   ' }])).toBe('- _Ran a shell command_')
  })

  it('keeps a description on one line and shortens a long one', () => {
    const text = answer([{ type: 'command', command: 'x', description: `Reading\nthe ${'very '.repeat(40)}long file` }])
    expect(text.split('\n')).toHaveLength(1)
    expect(text.endsWith('…_')).toBe(true)
  })

  it('shows an error and the closing note of the turn', () => {
    const text = answer([
      { type: 'error', message: 'the agent harness disconnected' },
      { type: 'done', note: '5 turns, 9 s' },
    ])
    expect(text).toBe('Error: the agent harness disconnected\n\n_5 turns, 9 s_')
  })

  it('adds nothing for a turn that ends without a note', () => {
    expect(answer([{ type: 'text', text: 'Hello.' }, { type: 'done' }])).toBe('Hello.')
  })

  it('lists a web search among the steps', () => {
    const text = answer([
      { type: 'command', command: 'a', description: 'Reading the device file' },
      { type: 'activity', description: 'Searching the web: ATV320 Modbus register map' },
    ])
    expect(text).toBe('- _Reading the device file_\n- _Searching the web: ATV320 Modbus register map_')
  })

  it('names the attached files under what the user typed', () => {
    expect(userMessageText('Map these tags', [])).toBe('Map these tags')
    expect(userMessageText('Map these tags', [{ name: 'io.xlsx' }, { name: 'panel.png' }])).toBe(
      'Map these tags\n\nAttached: io.xlsx, panel.png',
    )
  })
})

describe('a turn of the shell agent', () => {
  let store: OpenPLCStore
  let prompts: string[]
  let finish: (event: AgentTurnEvent) => void

  /** Answers when the test says so, or with the usage of the stopped turn once the turn is aborted. */
  const runner: AgentTurnRunner = async function* (prompt, { signal }) {
    prompts.push(prompt)
    yield { type: 'text', text: `Working on ${prompt}` }
    yield await new Promise<AgentTurnEvent>((resolve) => {
      finish = resolve
      signal.addEventListener('abort', () =>
        resolve({ type: 'done', note: 'Stopped.', usage: { credits: 0.25, tokens: 100 } }),
      )
    })
  }

  const messages = () => store.getState().ai.messages
  const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

  beforeEach(() => {
    store = createTestStore()
    prompts = []
    setAgentTurnRunner(runner)
  })

  afterEach(() => {
    setAgentTurnRunner(null)
    endAgentShellSession(store)
  })

  it('keeps the running turn with the store, where a reopened chat finds it', async () => {
    const changes: boolean[] = []
    const stop = subscribeAgentTurn(store, () => changes.push(agentTurnState(store).running))
    const turn = sendAgentTurn(store, 'first')
    await settled()
    expect(agentTurnState(store)).toMatchObject({
      running: true,
      streamingMessageId: messages()[1].id,
      usage: { credits: 0, tokens: 0 },
    })
    expect(store.getState().ai.isAgenticLoopRunning).toBe(true)

    finish({ type: 'done', usage: { credits: 1, tokens: 10 } })
    await turn
    stop()
    expect(agentTurnState(store)).toMatchObject({
      running: false,
      streamingMessageId: null,
      usage: { credits: 1, tokens: 10 },
    })
    expect(store.getState().ai.isAgenticLoopRunning).toBe(false)
    expect(changes).toEqual([true, true, false])
  })

  it('starts no second turn while one runs', async () => {
    const turn = sendAgentTurn(store, 'first')
    await settled()
    await sendAgentTurn(store, 'second')
    expect(prompts).toEqual(['first'])
    expect(messages()).toHaveLength(2)
    finish({ type: 'done' })
    await turn
    const next = sendAgentTurn(store, 'third')
    await settled()
    expect(prompts).toEqual(['first', 'third'])
    finish({ type: 'done' })
    await next
  })

  it('stops the running turn and counts what the stopped turn used', async () => {
    const first = sendAgentTurn(store, 'first')
    await settled()
    finish({ type: 'done', usage: { credits: 1, tokens: 10 } })
    await first

    const second = sendAgentTurn(store, 'second')
    await settled()
    cancelAgentTurn(store)
    await second
    expect(agentTurnState(store)).toMatchObject({
      running: false,
      streamingMessageId: null,
      usage: { credits: 1.25, tokens: 110 },
    })
    expect(messages()[3].content).toBe('Working on second\n\n_Stopped._')
  })

  it('starts the usage count again on a new conversation, leaving out the turn it ended', async () => {
    const first = sendAgentTurn(store, 'first')
    await settled()
    finish({ type: 'done', usage: { credits: 1, tokens: 10 } })
    await first
    const second = sendAgentTurn(store, 'second')
    await settled()
    resetAgentTurns(store)
    expect(agentTurnState(store).usage).toEqual({ credits: 0, tokens: 0 })
    await second
    expect(agentTurnState(store)).toMatchObject({
      running: false,
      streamingMessageId: null,
      usage: { credits: 0, tokens: 0 },
    })
  })

  it('stops the shell command the agent is waiting for', async () => {
    const command = agentShellSession(store).run('sleep 3000')
    setTimeout(() => cancelAgentTurn(store), 50)
    const result = await command
    expect(result.exitCode).toBe(124)
    expect(result.stderr).toContain('the command was cancelled')
  })

  it('ends the running turn when the project closes, and drops what that turn reports afterwards', async () => {
    const first = sendAgentTurn(store, 'first')
    await settled()
    finish({ type: 'done', usage: { credits: 1, tokens: 10 } })
    await first

    let late: (event: AgentTurnEvent) => void = () => undefined
    let oldSignal: AbortSignal | undefined
    setAgentTurnRunner(async function* (prompt, { signal }) {
      prompts.push(prompt)
      oldSignal = signal
      yield { type: 'text', text: `Working on ${prompt}` }
      yield await new Promise<AgentTurnEvent>((resolve) => (late = resolve))
    })
    const stale = sendAgentTurn(store, 'old project')
    await settled()
    expect(agentTurnState(store).running).toBe(true)

    store.getState().sharedWorkspaceActions.clearStatesOnCloseProject()

    expect(oldSignal?.aborted).toBe(true)
    expect(agentTurnState(store)).toMatchObject({
      running: false,
      streamingMessageId: null,
      usage: { credits: 0, tokens: 0 },
    })
    expect(store.getState().ai.isAgenticLoopRunning).toBe(false)
    expect(store.getState().ai.isLoading).toBe(false)

    setAgentTurnRunner(runner)
    const next = sendAgentTurn(store, 'new project')
    await settled()
    expect(prompts).toEqual(['first', 'old project', 'new project'])
    const nextAnswer = messages()[1].id

    late({ type: 'done', usage: { credits: 5, tokens: 50 } })
    await stale
    expect(agentTurnState(store)).toMatchObject({
      running: true,
      streamingMessageId: nextAnswer,
      usage: { credits: 0, tokens: 0 },
    })
    expect(store.getState().ai.isAgenticLoopRunning).toBe(true)
    expect(messages().map((message) => message.content)).toEqual(['new project', 'Working on new project'])

    finish({ type: 'done', usage: { credits: 2, tokens: 20 } })
    await next
    expect(agentTurnState(store)).toMatchObject({
      running: false,
      streamingMessageId: null,
      usage: { credits: 2, tokens: 20 },
    })
  })

  it('does not reach the next project from a turn whose project closed while its files were read', async () => {
    const stale = sendAgentTurn(store, 'old project', [new File(['tag,address\n'], 'tags.csv')])
    store.getState().sharedWorkspaceActions.clearStatesOnCloseProject()
    await stale
    expect(prompts).toEqual([])
    expect((await agentShellSession(store).run('ls /attachments')).stdout).toBe('')
  })

  it('shows what went wrong when the runner fails', async () => {
    setAgentTurnRunner(() => {
      throw new Error('no relay')
    })
    await sendAgentTurn(store, 'first')
    expect(messages()[1].content).toBe('Error: no relay')
    expect(agentTurnState(store).running).toBe(false)
  })

  it('does nothing where no agent can be reached', async () => {
    setAgentTurnRunner(null)
    await sendAgentTurn(store, 'first')
    expect(messages()).toEqual([])
  })

  it('shows the queue position, then the conversation, the credits and the balance the runner reports', async () => {
    const seen: AgentTurnEvent[] = []
    let release: () => void = () => undefined
    let received: unknown
    setAgentTurnRunner(async function* (_prompt, options) {
      received = { tier: options.tier, web: options.web, conversationId: options.conversationId, fresh: options.fresh }
      yield { type: 'queued', position: 2 }
      await new Promise<void>((resolve) => (release = resolve))
      yield { type: 'started', conversationId: 'conv-1' }
      yield { type: 'text', text: 'Hi' }
      yield { type: 'done', usage: { credits: 0.5, tokens: 7 }, balance: 9.5 }
    })
    const stop = subscribeAgentTurn(store, () => seen.push({ type: 'queued', position: 0 }))
    const turn = sendAgentTurn(store, 'first', [], { tier: 'advanced', web: false })
    await settled()
    expect(agentTurnState(store).queuePosition).toBe(2)
    release()
    const outcome = await turn
    stop()
    expect(outcome).toEqual({})
    expect(received).toEqual({ tier: 'advanced', web: false, conversationId: undefined, fresh: true })
    expect(agentTurnState(store)).toMatchObject({
      queuePosition: null,
      conversationId: 'conv-1',
      balance: 9.5,
      usage: { credits: 0.5, tokens: 7 },
    })
    expect(messages()[1].content).toBe('Hi')
    expect(seen.length).toBeGreaterThan(0)
  })

  it('continues the conversation the runner named, and a picked one after resume', async () => {
    const conversations: Array<string | undefined> = []
    setAgentTurnRunner(async function* (_prompt, options) {
      conversations.push(options.conversationId)
      yield { type: 'started', conversationId: 'conv-1' }
      yield { type: 'done' }
    })
    await sendAgentTurn(store, 'first')
    await sendAgentTurn(store, 'second')
    resumeAgentConversation(store, 'conv-old')
    store.getState().aiActions.addMessage({ id: 'm', role: 'user', content: 'loaded', timestamp: 0 })
    await sendAgentTurn(store, 'third')
    expect(conversations).toEqual([undefined, 'conv-1', 'conv-old'])
  })

  it('reports the code of the last error, such as a refused sign-in', async () => {
    setAgentTurnRunner(async function* () {
      yield { type: 'error', message: 'Sign in', code: 'signed_out' }
      yield { type: 'done' }
    })
    expect(await sendAgentTurn(store, 'first')).toEqual({ errorCode: 'signed_out' })
  })

  describe('the history the editor keeps itself', () => {
    const T1: AgentTurnTranscript = { sessionId: 's1', data: 'H4sIAAAAAAAAA0s=' }
    const T2: AgentTurnTranscript = { sessionId: 's2', data: 'H4sIAAAAAAAAA0tMSgYAwkEkNQMAAAA=' }
    const clientStore = () =>
      createClientAgentHistoryStore(
        { files: createMemoryAgentHistoryFiles(), localProjectLocation: (path) => path },
        { userId: 'u1', projectPath: '/plc/pump', projectName: 'Pump', limits: UNLIMITED_AGENT_HISTORY },
      )

    it('stores the visible chat, its commands, the tier and the transcript after each turn', async () => {
      const history = clientStore()
      setAgentTurnRunner(async function* () {
        yield { type: 'started', conversationId: 'conv-1' }
        yield { type: 'command', command: 'ls /project', description: 'Listing the project' }
        yield { type: 'text', text: 'There is one POU.' }
        yield { type: 'done', transcript: T1 }
      })
      await sendAgentTurn(store, 'What is in the project?', [], { tier: 'advanced', history })
      const stored = await history.get('conv-1')
      expect(stored).toMatchObject({ id: 'conv-1', title: 'What is in the project?', tier: 'advanced' })
      expect(stored?.messages.map(({ role, content, commands }) => ({ role, content, commands }))).toEqual([
        { role: 'user', content: 'What is in the project?', commands: undefined },
        {
          role: 'assistant',
          content: '- _Listing the project_\n\nThere is one POU.',
          commands: [{ command: 'ls /project', description: 'Listing the project' }],
        },
      ])
      expect(await history.transcript('conv-1')).toEqual(T1)
    })

    it('hands the stored transcript to the runner when a picked conversation continues, and keeps the new one', async () => {
      const history = clientStore()
      setAgentTurnRunner(async function* () {
        yield { type: 'started', conversationId: 'conv-1' }
        yield { type: 'done', transcript: T1 }
      })
      await sendAgentTurn(store, 'first', [], { history })
      const stored = await history.get('conv-1')
      if (!stored) throw new Error('not stored')

      resetAgentTurns(store)
      store.getState().aiActions.replaceMessages(stored.messages)
      resumeAgentConversation(store, 'conv-1', stored)
      const handed: Array<AgentTurnTranscript | null> = []
      setAgentTurnRunner(async function* (_prompt, options) {
        handed.push((await options.transcript?.()) ?? null)
        yield { type: 'started', conversationId: 'conv-1' }
        yield { type: 'done', transcript: T2 }
      })
      await sendAgentTurn(store, 'second', [], { history })
      expect(handed).toEqual([T1])
      expect(await history.transcript('conv-1')).toEqual(T2)
      expect((await history.get('conv-1'))?.messages.filter((m) => m.role === 'user').map((m) => m.content)).toEqual([
        'first',
        'second',
      ])
    })

    it('moves the chat to the new conversation when the runner could not continue the stored one', async () => {
      const history = clientStore()
      await history.save({
        id: 'conv-old',
        title: 'old',
        createdAt: 1,
        updatedAt: 1,
        tier: 'basic',
        messages: [{ id: 'm1', role: 'user', content: 'old', timestamp: 1 }],
      })
      store.getState().aiActions.addMessage({ id: 'm1', role: 'user', content: 'old', timestamp: 1 })
      resumeAgentConversation(store, 'conv-old')
      setAgentTurnRunner(async function* () {
        yield { type: 'error', message: 'Gone', code: 'transcript_rejected' }
        yield { type: 'started', conversationId: 'conv-new' }
        yield { type: 'done', transcript: T1 }
      })
      await sendAgentTurn(store, 'again', [], { history })
      expect((await history.list()).map((summary) => summary.id)).toEqual(['conv-new'])
    })

    it('shows the turn but stores nothing when the runner named the conversation with an id the history cannot hold', async () => {
      const history = clientStore()
      setAgentTurnRunner(async function* () {
        yield { type: 'error', message: 'Not kept', code: 'invalid_conversation_id' }
        yield { type: 'started' }
        yield { type: 'text', text: 'Answer' }
        yield { type: 'done', transcript: T1 }
      })
      expect(await sendAgentTurn(store, 'first', [], { history })).toEqual({ errorCode: 'invalid_conversation_id' })
      expect(agentTurnState(store).conversationId).toBeNull()
      expect(await history.list()).toEqual([])
      expect(store.getState().ai.messages.at(-1)?.content).toContain('Not kept')
    })

    it('stores nothing itself for an Edge project', async () => {
      const cloud = createMemoryAgentHistoryCloud()
      const history = createCloudAgentHistoryStore(cloud, 'proj_1')
      const seen: Array<AgentTurnOptions['transcript']> = []
      setAgentTurnRunner(async function* (_prompt, options) {
        seen.push(options.transcript)
        yield { type: 'started', conversationId: 'conv-1' }
        yield { type: 'done' }
      })
      await sendAgentTurn(store, 'first', [], { history })
      await sendAgentTurn(store, 'second', [], { history })
      expect(seen).toEqual([undefined, undefined])
      expect(await history.list()).toEqual([])
    })
  })

  describe('a billing refusal', () => {
    it.each([
      ['insufficient_credits', 'insufficient_acu'],
      ['subscription_inactive', 'subscription_inactive'],
      ['subscription_past_due', 'subscription_past_due'],
    ])('%s opens the billing dialog and still ends the turn', async (code, dialogCode) => {
      setAgentTurnRunner(async function* () {
        yield { type: 'error', message: 'Refused', code }
        yield { type: 'done' }
      })
      expect(await sendAgentTurn(store, 'first')).toEqual({ errorCode: code })
      expect(store.getState().ai.billingError).toMatchObject({ code: dialogCode })
      expect(agentTurnState(store).running).toBe(false)
      expect(store.getState().ai.isAgenticLoopRunning).toBe(false)
    })

    it('leaves the dialog closed for other refusals', async () => {
      setAgentTurnRunner(async function* () {
        yield { type: 'error', message: 'Busy', code: 'turn_in_progress' }
        yield { type: 'done' }
      })
      await sendAgentTurn(store, 'first')
      expect(store.getState().ai.billingError).toBeNull()
    })
  })

  it('reads the balance from a runner that opens its session ahead of a turn', async () => {
    const opening: AgentTurnRunner = Object.assign(
      (prompt: string, options: AgentTurnOptions) => runner(prompt, options),
      {
        open: () => Promise.resolve({ balance: 3 }),
      },
    )
    setAgentTurnRunner(opening)
    await openAgentSession(store)
    expect(agentTurnState(store).balance).toBe(3)
  })
})

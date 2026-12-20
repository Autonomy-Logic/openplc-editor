// @vitest-environment node
import { agentShellSession, endAgentShellSession } from '@root/frontend/services/ai-shell/session'
import type { OpenPLCStore } from '@root/frontend/store'
import { createTestStore } from '@root/frontend/store/testing'
import {
  type AgentTurnEvent,
  type AgentTurnRunner,
  setAgentTurnRunner,
} from '@root/middleware/shared/ports/agent-turn-runner'

import {
  agentTurnState,
  type AnswerPart,
  cancelAgentTurn,
  renderAnswer,
  resetAgentTurns,
  sendAgentTurn,
  subscribeAgentTurn,
  userMessageText,
  withEvent,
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
        resolve({ type: 'done', note: 'Stopped.', usage: { costUsd: 0.25, tokens: 100 } }),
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
    expect(agentTurnState(store)).toEqual({
      running: true,
      streamingMessageId: messages()[1].id,
      usage: { costUsd: 0, tokens: 0 },
    })
    expect(store.getState().ai.isAgenticLoopRunning).toBe(true)

    finish({ type: 'done', usage: { costUsd: 1, tokens: 10 } })
    await turn
    stop()
    expect(agentTurnState(store)).toEqual({
      running: false,
      streamingMessageId: null,
      usage: { costUsd: 1, tokens: 10 },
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
    finish({ type: 'done', usage: { costUsd: 1, tokens: 10 } })
    await first

    const second = sendAgentTurn(store, 'second')
    await settled()
    cancelAgentTurn(store)
    await second
    expect(agentTurnState(store)).toEqual({
      running: false,
      streamingMessageId: null,
      usage: { costUsd: 1.25, tokens: 110 },
    })
    expect(messages()[3].content).toBe('Working on second\n\n_Stopped._')
  })

  it('starts the usage count again on a new conversation, leaving out the turn it ended', async () => {
    const first = sendAgentTurn(store, 'first')
    await settled()
    finish({ type: 'done', usage: { costUsd: 1, tokens: 10 } })
    await first
    const second = sendAgentTurn(store, 'second')
    await settled()
    resetAgentTurns(store)
    expect(agentTurnState(store).usage).toEqual({ costUsd: 0, tokens: 0 })
    await second
    expect(agentTurnState(store)).toEqual({
      running: false,
      streamingMessageId: null,
      usage: { costUsd: 0, tokens: 0 },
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
    finish({ type: 'done', usage: { costUsd: 1, tokens: 10 } })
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
    expect(agentTurnState(store)).toEqual({
      running: false,
      streamingMessageId: null,
      usage: { costUsd: 0, tokens: 0 },
    })
    expect(store.getState().ai.isAgenticLoopRunning).toBe(false)
    expect(store.getState().ai.isLoading).toBe(false)

    setAgentTurnRunner(runner)
    const next = sendAgentTurn(store, 'new project')
    await settled()
    expect(prompts).toEqual(['first', 'old project', 'new project'])
    const nextAnswer = messages()[1].id

    late({ type: 'done', usage: { costUsd: 5, tokens: 50 } })
    await stale
    expect(agentTurnState(store)).toEqual({
      running: true,
      streamingMessageId: nextAnswer,
      usage: { costUsd: 0, tokens: 0 },
    })
    expect(store.getState().ai.isAgenticLoopRunning).toBe(true)
    expect(messages().map((message) => message.content)).toEqual(['new project', 'Working on new project'])

    finish({ type: 'done', usage: { costUsd: 2, tokens: 20 } })
    await next
    expect(agentTurnState(store)).toEqual({
      running: false,
      streamingMessageId: null,
      usage: { costUsd: 2, tokens: 20 },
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
})

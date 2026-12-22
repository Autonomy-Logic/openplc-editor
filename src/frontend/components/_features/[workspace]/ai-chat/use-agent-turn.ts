import { useCallback, useSyncExternalStore } from 'react'
import { v4 as uuidv4 } from 'uuid'

import {
  type AgentTurnEvent,
  type AgentTurnTier,
  type AgentTurnUsage,
  getAgentTurnRunner,
  subscribeAgentTurnRunner,
} from '../../../../../middleware/shared/ports/agent-turn-runner'
import { prepareAttachments, promptWithAttachments } from '../../../../services/ai-shell/attachments'
import { agentShellSession, cancelAgentCommands } from '../../../../services/ai-shell/session'
import { type OpenPLCStore, useOpenPLCStoreApi } from '../../../../store'
import { onAgentSessionEnd } from '../../../../store/slices/ai-shell'

const STEP_PREVIEW = 120

/** What the answer shows of one turn, in order: the agent's text, and runs of the steps it took between texts. */
export type AnswerPart = { kind: 'text'; text: string } | { kind: 'steps'; steps: string[] }

/** A command or other action as one step of the answer: what it is for, or a plain label when the agent did not say. */
function stepOf(event: Extract<AgentTurnEvent, { type: 'command' | 'activity' }>): string {
  const description = event.description?.trim().replace(/\s+/g, ' ') ?? ''
  if (description === '') return event.type === 'command' ? 'Ran a shell command' : 'Worked outside the shell'
  return description.length > STEP_PREVIEW ? `${description.slice(0, STEP_PREVIEW)}…` : description
}

/** The answer as Markdown: each run of steps is a list, in a lighter voice than the agent's own text. */
export function renderAnswer(parts: readonly AnswerPart[]): string {
  return parts
    .map((part) => (part.kind === 'text' ? part.text : part.steps.map((step) => `- _${step}_`).join('\n')))
    .join('\n\n')
}

/** Adds one event to the answer's parts; consecutive commands join one run of steps. */
export function withEvent(parts: readonly AnswerPart[], event: AgentTurnEvent): AnswerPart[] {
  if (event.type === 'text') return [...parts, { kind: 'text', text: event.text }]
  if (event.type === 'error') return [...parts, { kind: 'text', text: `Error: ${event.message}` }]
  if (event.type === 'done') return event.note ? [...parts, { kind: 'text', text: `_${event.note}_` }] : [...parts]
  if (event.type === 'queued' || event.type === 'started') return [...parts]
  const last = parts[parts.length - 1]
  if (last?.kind === 'steps') return [...parts.slice(0, -1), { kind: 'steps', steps: [...last.steps, stepOf(event)] }]
  return [...parts, { kind: 'steps', steps: [stepOf(event)] }]
}

const ATTACHMENTS_ONLY_PROMPT = 'Look at the attached files.'

/** The user's message as the chat shows it: what they typed and the names of the files they attached. */
export function userMessageText(text: string, files: readonly { name: string }[]): string {
  if (files.length === 0) return text
  return `${text}\n\nAttached: ${files.map((file) => file.name).join(', ')}`
}

const NO_USAGE: AgentTurnUsage = { credits: 0, tokens: 0 }

/** The turns of one store's conversation, as the chat shows them. */
export interface AgentTurnState {
  /** Whether a turn is running; it keeps running while the chat panel is closed. */
  running: boolean
  /** The message the running turn writes its answer to. */
  streamingMessageId: string | null
  /** What the turns of this conversation used so far. */
  usage: AgentTurnUsage
  /** The running turn's place in the queue for a free agent; 1 is next. Null when it is not waiting. */
  queuePosition: number | null
  /** The account's credit balance as the runner last reported it; null before it did. */
  balance: number | null
  /** The stored conversation the next turn continues; null before the runner named one. */
  conversationId: string | null
}

/** What a turn is sent with, besides the prompt. */
export interface AgentTurnSettings {
  tier?: AgentTurnTier
  web?: boolean
}

/** How a turn ended: `errorCode` is the code of the last error it reported, if any. */
export interface AgentTurnOutcome {
  errorCode?: string
}

interface TurnEntry {
  state: AgentTurnState
  controller: AbortController | null
  /** Counts the conversations: a turn adds its usage only to the conversation it began in. */
  conversation: number
  listeners: Set<() => void>
}

const IDLE: AgentTurnState = {
  running: false,
  streamingMessageId: null,
  usage: NO_USAGE,
  queuePosition: null,
  balance: null,
  conversationId: null,
}

const entries = new WeakMap<OpenPLCStore, TurnEntry>()

function entryOf(store: OpenPLCStore): TurnEntry {
  let entry = entries.get(store)
  if (!entry) {
    const created: TurnEntry = { state: IDLE, controller: null, conversation: 0, listeners: new Set() }
    entries.set(store, created)
    onAgentSessionEnd(store, () => endTurnWithSession(store, created))
    entry = created
  }
  return entry
}

function update(entry: TurnEntry, change: Partial<AgentTurnState>): void {
  entry.state = { ...entry.state, ...change }
  for (const listener of [...entry.listeners]) listener()
}

/**
 * The project's agent session ended (the project closed, or another opened): stops the running turn and starts a new
 * conversation. What the stopped turn reports afterwards, its usage included, is dropped.
 */
function endTurnWithSession(store: OpenPLCStore, entry: TurnEntry): void {
  const running = entry.controller !== null
  entry.controller?.abort()
  entry.controller = null
  entry.conversation++
  update(entry, {
    running: false,
    streamingMessageId: null,
    usage: NO_USAGE,
    queuePosition: null,
    conversationId: null,
  })
  if (running) {
    const { setAgenticLoopRunning, setAILoading } = store.getState().aiActions
    setAgenticLoopRunning(false)
    setAILoading(false)
  }
}

/** The turn state of `store`'s conversation; the same object until it changes. */
export function agentTurnState(store: OpenPLCStore): AgentTurnState {
  return entryOf(store).state
}

/** Calls `listener` whenever the turn state of `store` changes; returns how to stop. */
export function subscribeAgentTurn(store: OpenPLCStore, listener: () => void): () => void {
  const { listeners } = entryOf(store)
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * Sends a turn to the registered runner and writes its answer, and the steps it takes, to one chat message. Does
 * nothing where no runner is registered or while another turn of `store` runs. Resolves when the turn has ended.
 */
export async function sendAgentTurn(
  store: OpenPLCStore,
  typed: string,
  files: readonly File[] = [],
  settings: AgentTurnSettings = {},
): Promise<AgentTurnOutcome> {
  const runner = getAgentTurnRunner()
  const entry = entryOf(store)
  if (!runner || entry.controller) return {}
  const controller = new AbortController()
  entry.controller = controller
  const conversation = entry.conversation
  const { addMessage, updateMessageContent, setAgenticLoopRunning, setAILoading, setAIError } =
    store.getState().aiActions
  const fresh = store.getState().ai.messages.length === 0
  const text = typed.trim() === '' ? ATTACHMENTS_ONLY_PROMPT : typed
  addMessage({ id: uuidv4(), role: 'user', content: userMessageText(text, files), timestamp: Date.now() })
  const answerId = uuidv4()
  addMessage({ id: answerId, role: 'assistant', content: '', timestamp: Date.now() })
  update(entry, { running: true, streamingMessageId: answerId })
  setAgenticLoopRunning(true)
  setAILoading(true)
  setAIError(null)

  // False once the project's session ended under this turn: it then writes nothing more to the chat.
  const current = (): boolean => entry.controller === controller
  let parts: AnswerPart[] = []
  let errorCode: string | undefined
  const show = (event: AgentTurnEvent): void => {
    if (!current()) return
    parts = withEvent(parts, event)
    updateMessageContent(answerId, renderAnswer(parts))
  }
  try {
    const picked = await Promise.all(
      files.map(async (file) => ({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) })),
    )
    const prepared = await prepareAttachments(picked)
    if (controller.signal.aborted) throw new Error('stopped')
    if (prepared.refused.length > 0) {
      show({ type: 'text', text: `Not attached:\n${prepared.refused.map((line) => `- ${line}`).join('\n')}` })
    }
    if (prepared.shellFiles.length > 0) await agentShellSession(store).shell.putFiles(prepared.shellFiles)
    if (controller.signal.aborted) throw new Error('stopped')
    const prompt = promptWithAttachments(text, prepared.notes)
    const continued = fresh ? null : entry.state.conversationId
    const options = {
      signal: controller.signal,
      fresh,
      attachments: prepared.modelFiles,
      ...(settings.tier !== undefined ? { tier: settings.tier } : {}),
      ...(settings.web !== undefined ? { web: settings.web } : {}),
      ...(continued !== null ? { conversationId: continued } : {}),
    }
    for await (const event of runner(prompt, options)) {
      show(event)
      if (event.type === 'error' && event.code !== undefined) errorCode = event.code
      if (entry.conversation !== conversation) continue
      if (event.type === 'queued') update(entry, { queuePosition: event.position })
      if (event.type === 'started') {
        update(entry, { queuePosition: null, conversationId: event.conversationId ?? entry.state.conversationId })
      }
      if (event.type === 'done') {
        const before = entry.state.usage
        const spent = event.usage ?? NO_USAGE
        update(entry, {
          queuePosition: null,
          usage: { credits: before.credits + spent.credits, tokens: before.tokens + spent.tokens },
          ...(event.balance !== undefined ? { balance: event.balance } : {}),
        })
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      show({ type: 'error', message: error instanceof Error ? error.message : String(error) })
    }
  }
  if (!current()) return errorCode !== undefined ? { errorCode } : {}
  if (parts.length === 0) {
    show({ type: 'text', text: controller.signal.aborted ? 'Stopped.' : 'The agent did not answer.' })
  }
  entry.controller = null
  update(entry, { running: false, streamingMessageId: null, queuePosition: null })
  setAgenticLoopRunning(false)
  setAILoading(false)
  return errorCode !== undefined ? { errorCode } : {}
}

/** Stops the running turn of `store` and the shell command it is waiting for. */
export function cancelAgentTurn(store: OpenPLCStore): void {
  entryOf(store).controller?.abort()
  cancelAgentCommands(store)
}

/** Ends the running turn, starts the usage count again and empties the agent's own folders: a new conversation. */
export function resetAgentTurns(store: OpenPLCStore): void {
  const entry = entryOf(store)
  cancelAgentTurn(store)
  entry.conversation++
  update(entry, { usage: NO_USAGE, queuePosition: null, conversationId: null })
  void agentShellSession(store).clearWorkFiles()
}

/** Continues a stored conversation with the next turn: a new conversation for the usage count, as `resetAgentTurns`. */
export function resumeAgentConversation(store: OpenPLCStore, conversationId: string): void {
  resetAgentTurns(store)
  update(entryOf(store), { conversationId })
}

/** Opens the runner's session ahead of the first turn, for the balance it reports. */
export async function openAgentSession(store: OpenPLCStore): Promise<void> {
  const open = getAgentTurnRunner()?.open
  if (!open) return
  const info = await open().catch(() => null)
  if (info) update(entryOf(store), { balance: info.balance })
}

export interface AgentTurn extends AgentTurnState {
  /** Whether a shell agent can be reached; chat turns then go to it. */
  available: boolean
  /** Sends a turn; `files` are the files the user attached to it. Ignored while a turn runs. */
  send: (prompt: string, files?: readonly File[], settings?: AgentTurnSettings) => Promise<AgentTurnOutcome>
  cancel: () => void
  /** Ends the running turn, starts the usage count again and empties the agent's own folders: a new conversation. */
  reset: () => void
  /** Continues a stored conversation with the next turn. */
  resume: (conversationId: string) => void
  /** Opens the runner's session, for the balance it reports. */
  open: () => Promise<void>
}

/**
 * Chat turns for the shell agent: sends the prompt to the registered runner and shows its answer and the steps it
 * takes in one message. Its changes to the project show in the agent's own review, not here. The running turn and the
 * usage belong to the store, so they outlast the component.
 */
export function useAgentTurn(): AgentTurn {
  const store = useOpenPLCStoreApi()
  const available = useSyncExternalStore(subscribeAgentTurnRunner, () => getAgentTurnRunner() !== null)
  const subscribe = useCallback((listener: () => void) => subscribeAgentTurn(store, listener), [store])
  const state = useSyncExternalStore(subscribe, () => agentTurnState(store))
  const send = useCallback(
    (prompt: string, files: readonly File[] = [], settings: AgentTurnSettings = {}) =>
      sendAgentTurn(store, prompt, files, settings),
    [store],
  )
  const cancel = useCallback(() => cancelAgentTurn(store), [store])
  const reset = useCallback(() => resetAgentTurns(store), [store])
  const resume = useCallback((conversationId: string) => resumeAgentConversation(store, conversationId), [store])
  const open = useCallback(() => openAgentSession(store), [store])

  return { ...state, available, send, cancel, reset, resume, open }
}

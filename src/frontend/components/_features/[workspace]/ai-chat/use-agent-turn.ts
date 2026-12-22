import { useCallback, useSyncExternalStore } from 'react'
import { v4 as uuidv4 } from 'uuid'

import type {
  AgentConversation,
  AgentHistoryCommand,
  AgentHistoryStore,
} from '../../../../../middleware/shared/ports/agent-history'
import {
  type AgentTurnEvent,
  type AgentTurnTier,
  type AgentTurnTranscript,
  type AgentTurnUsage,
  getAgentTurnRunner,
  subscribeAgentTurnRunner,
} from '../../../../../middleware/shared/ports/agent-turn-runner'
import {
  agentTranscriptText,
  type AnswerPart,
  renderAnswer,
  withEvent,
} from '../../../../../middleware/shared/utils/agent-history/visible-chat'
import { agentBillingError } from '../../../../services/ai-agent/agent-billing'
import { UNSTORABLE_CONVERSATION } from '../../../../services/ai-agent/agent-session'
import { prepareAttachments, promptWithAttachments } from '../../../../services/ai-shell/attachments'
import { agentShellSession, cancelAgentCommands } from '../../../../services/ai-shell/session'
import { type OpenPLCStore, useOpenPLCStoreApi } from '../../../../store'
import { onAgentSessionEnd } from '../../../../store/slices/ai-shell'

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
  /** Where the conversation is kept; a client store also gets the transcript the turn ends with. */
  history?: AgentHistoryStore | null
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
  /** The shell commands of each answer of the conversation, by message id, for the stored chat. */
  commands: Map<string, AgentHistoryCommand[]>
  /** When the conversation began; null before its first turn. */
  createdAt: number | null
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
    const created: TurnEntry = {
      state: IDLE,
      controller: null,
      conversation: 0,
      listeners: new Set(),
      commands: new Map(),
      createdAt: null,
    }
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
  entry.commands = new Map()
  entry.createdAt = null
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

/**
 * The signed-in account changed: ends the running turn and the conversation, as `endTurnWithSession`, and forgets
 * the balance, which was the other account's.
 */
export function endAgentAccount(store: OpenPLCStore): void {
  const entry = entryOf(store)
  endTurnWithSession(store, entry)
  update(entry, { balance: null })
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

const TITLE_LENGTH = 80

/** The chat of `store` as a stored conversation. */
function visibleConversation(
  store: OpenPLCStore,
  entry: TurnEntry,
  id: string,
  tier: AgentTurnTier | undefined,
): AgentConversation {
  const messages = store.getState().ai.messages.map((message) => {
    const commands = entry.commands.get(message.id)
    return {
      id: message.id,
      role: message.role,
      content: agentTranscriptText(message.role, message.content),
      timestamp: message.timestamp,
      ...(commands && commands.length > 0 ? { commands } : {}),
    }
  })
  const firstPrompt =
    messages
      .find((message) => message.role === 'user')
      ?.content.replace(/\s+/g, ' ')
      .trim() ?? ''
  const updatedAt = Date.now()
  return {
    id,
    title: firstPrompt.length > TITLE_LENGTH ? `${firstPrompt.slice(0, TITLE_LENGTH - 1)}…` : firstPrompt || 'Chat',
    createdAt: entry.createdAt ?? messages[0]?.timestamp ?? updatedAt,
    updatedAt,
    tier: tier ?? null,
    messages,
  }
}

/** Stores the chat and the transcript in a client history; the id the conversation had before is replaced. */
async function keepConversation(
  history: AgentHistoryStore,
  conversation: AgentConversation,
  transcript: AgentTurnTranscript | undefined,
  previousId: string | null,
): Promise<void> {
  if (history.location.storage !== 'client') return
  await history.save(conversation, transcript)
  if (previousId !== null && previousId !== conversation.id) await history.remove(previousId)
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
  if (fresh) {
    entry.commands = new Map()
    entry.createdAt = Date.now()
  }
  const history = settings.history ?? null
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
  const commands: AgentHistoryCommand[] = []
  entry.commands.set(answerId, commands)
  const continued = fresh ? null : entry.state.conversationId
  let transcript: AgentTurnTranscript | undefined
  // The runner named the conversation with an id the history cannot hold: the turn is shown but not stored.
  let unstorable = false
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
    const options = {
      signal: controller.signal,
      fresh,
      attachments: prepared.modelFiles,
      ...(settings.tier !== undefined ? { tier: settings.tier } : {}),
      ...(settings.web !== undefined ? { web: settings.web } : {}),
      ...(continued !== null ? { conversationId: continued } : {}),
      ...(continued !== null && history?.location.storage === 'client'
        ? { transcript: () => history.transcript(continued) }
        : {}),
    }
    for await (const event of runner(prompt, options)) {
      show(event)
      if (event.type === 'error' && event.code !== undefined) {
        errorCode = event.code
        if (event.code === UNSTORABLE_CONVERSATION) unstorable = true
        const billing = agentBillingError(event.code, event.message)
        if (billing && current()) store.getState().aiActions.setBillingError(billing)
      }
      if (event.type === 'command') {
        commands.push(
          event.description !== undefined
            ? { command: event.command, description: event.description }
            : { command: event.command },
        )
      }
      if (event.type === 'done' && event.transcript !== undefined) transcript = event.transcript
      if (event.type === 'started' && event.conversationId !== undefined) unstorable = false
      if (entry.conversation !== conversation) continue
      if (event.type === 'queued') update(entry, { queuePosition: event.position })
      if (event.type === 'started') {
        update(entry, {
          queuePosition: null,
          conversationId: unstorable ? null : (event.conversationId ?? entry.state.conversationId),
        })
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
  const kept = entry.state.conversationId
  if (history && kept !== null && !unstorable && entry.conversation === conversation) {
    await keepConversation(
      history,
      visibleConversation(store, entry, kept, settings.tier),
      transcript,
      continued,
    ).catch(() => undefined)
  }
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
  entry.commands = new Map()
  entry.createdAt = null
  update(entry, { usage: NO_USAGE, queuePosition: null, conversationId: null })
  void agentShellSession(store).clearWorkFiles()
}

/**
 * Continues a stored conversation with the next turn: a new conversation for the usage count, as `resetAgentTurns`.
 * `stored` is its chat as kept, which the next save of the conversation starts from.
 */
export function resumeAgentConversation(store: OpenPLCStore, conversationId: string, stored?: AgentConversation): void {
  resetAgentTurns(store)
  const entry = entryOf(store)
  if (stored) {
    entry.createdAt = stored.createdAt
    for (const message of stored.messages) {
      if (message.commands) entry.commands.set(message.id, message.commands)
    }
  }
  update(entry, { conversationId })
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
  /** Continues a stored conversation with the next turn; `stored` is its chat as kept. */
  resume: (conversationId: string, stored?: AgentConversation) => void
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
  const resume = useCallback(
    (conversationId: string, stored?: AgentConversation) => resumeAgentConversation(store, conversationId, stored),
    [store],
  )
  const open = useCallback(() => openAgentSession(store), [store])

  return { ...state, available, send, cancel, reset, resume, open }
}

import { useCallback, useRef, useState, useSyncExternalStore } from 'react'
import { v4 as uuidv4 } from 'uuid'

import {
  type AgentTurnEvent,
  type AgentTurnUsage,
  getAgentTurnRunner,
  subscribeAgentTurnRunner,
} from '../../../../../middleware/shared/ports/agent-turn-runner'
import { prepareAttachments, promptWithAttachments } from '../../../../services/ai-shell/attachments'
import { agentShellSession } from '../../../../services/ai-shell/session'
import { useOpenPLCStore, useOpenPLCStoreApi } from '../../../../store'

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

const NO_USAGE: AgentTurnUsage = { costUsd: 0, tokens: 0 }

export interface AgentTurn {
  /** Whether a shell agent can be reached; chat turns then go to it. */
  available: boolean
  /** What the turns of this conversation used so far. */
  usage: AgentTurnUsage
  /** Sends a turn; `files` are the files the user attached to it. */
  send: (prompt: string, files?: readonly File[]) => Promise<void>
  cancel: () => void
  /** Ends the running turn, starts the usage count again and empties the agent's own folders: a new conversation. */
  reset: () => void
}

/**
 * Chat turns for the shell agent: sends the prompt to the registered runner and shows its answer and the steps it
 * takes in one message. Its changes to the project show in the agent's own review, not here.
 */
export function useAgentTurn(setStreamingMessageId: (id: string | null) => void): AgentTurn {
  const store = useOpenPLCStoreApi()
  const { addMessage, updateMessageContent, setAgenticLoopRunning, setAILoading, setAIError } = useOpenPLCStore(
    (s) => s.aiActions,
  )
  const available = useSyncExternalStore(subscribeAgentTurnRunner, () => getAgentTurnRunner() !== null)
  const [usage, setUsage] = useState<AgentTurnUsage>(NO_USAGE)
  const abortRef = useRef<AbortController | null>(null)

  const send = useCallback(
    async (typed: string, files: readonly File[] = []) => {
      const runner = getAgentTurnRunner()
      if (!runner) return
      const fresh = store.getState().ai.messages.length === 0
      const text = typed.trim() === '' ? ATTACHMENTS_ONLY_PROMPT : typed
      addMessage({ id: uuidv4(), role: 'user', content: userMessageText(text, files), timestamp: Date.now() })
      const answerId = uuidv4()
      addMessage({ id: answerId, role: 'assistant', content: '', timestamp: Date.now() })
      setStreamingMessageId(answerId)
      setAgenticLoopRunning(true)
      setAILoading(true)
      setAIError(null)
      abortRef.current?.abort()
      const controller = new AbortController()
      abortRef.current = controller

      let parts: AnswerPart[] = []
      const show = (event: AgentTurnEvent): void => {
        parts = withEvent(parts, event)
        updateMessageContent(answerId, renderAnswer(parts))
      }
      try {
        const picked = await Promise.all(
          files.map(async (file) => ({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) })),
        )
        const prepared = await prepareAttachments(picked)
        if (prepared.refused.length > 0) {
          show({ type: 'text', text: `Not attached:\n${prepared.refused.map((line) => `- ${line}`).join('\n')}` })
        }
        if (prepared.shellFiles.length > 0) await agentShellSession(store).shell.putFiles(prepared.shellFiles)
        const prompt = promptWithAttachments(text, prepared.notes)
        const options = { signal: controller.signal, fresh, attachments: prepared.modelFiles }
        for await (const event of runner(prompt, options)) {
          show(event)
          if (event.type === 'done' && event.usage) {
            const spent = event.usage
            setUsage((before) => ({ costUsd: before.costUsd + spent.costUsd, tokens: before.tokens + spent.tokens }))
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          show({ type: 'error', message: error instanceof Error ? error.message : String(error) })
        }
      }
      if (parts.length === 0) {
        show({ type: 'text', text: controller.signal.aborted ? 'Stopped.' : 'The agent did not answer.' })
      }
      if (abortRef.current === controller) {
        abortRef.current = null
        setStreamingMessageId(null)
        setAgenticLoopRunning(false)
        setAILoading(false)
      }
    },
    [store, addMessage, updateMessageContent, setAgenticLoopRunning, setAILoading, setAIError, setStreamingMessageId],
  )

  const cancel = useCallback(() => {
    abortRef.current?.abort()
  }, [])

  const reset = useCallback(() => {
    abortRef.current?.abort()
    setUsage(NO_USAGE)
    void agentShellSession(store).clearWorkFiles()
  }, [store])

  return { available, usage, send, cancel, reset }
}

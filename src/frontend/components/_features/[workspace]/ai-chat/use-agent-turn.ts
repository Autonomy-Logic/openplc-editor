import { useCallback, useRef, useSyncExternalStore } from 'react'
import { v4 as uuidv4 } from 'uuid'

import { getAgentTurnRunner, subscribeAgentTurnRunner } from '../../../../../middleware/shared/ports/agent-turn-runner'
import { useOpenPLCStore, useOpenPLCStoreApi } from '../../../../store'

const COMMAND_PREVIEW = 160

/** A command as one line of the answer: its first line, shortened, in code style. */
function commandLine(command: string): string {
  const first = command.split('\n')[0].replace(/`/g, "'")
  const more = command.includes('\n') || first.length > COMMAND_PREVIEW ? ' …' : ''
  return `\`$ ${first.slice(0, COMMAND_PREVIEW)}${more}\``
}

export interface AgentTurn {
  /** Whether a shell agent can be reached; chat turns then go to it. */
  available: boolean
  send: (prompt: string) => Promise<void>
  cancel: () => void
}

/**
 * Chat turns for the shell agent: sends the prompt to the registered runner and shows its answer and the commands it
 * runs in one message. Its changes to the project show in the agent's own review, not here.
 */
export function useAgentTurn(setStreamingMessageId: (id: string | null) => void): AgentTurn {
  const store = useOpenPLCStoreApi()
  const { addMessage, updateMessageContent, setAgenticLoopRunning, setAILoading, setAIError } = useOpenPLCStore(
    (s) => s.aiActions,
  )
  const available = useSyncExternalStore(subscribeAgentTurnRunner, () => getAgentTurnRunner() !== null)
  const abortRef = useRef<AbortController | null>(null)

  const send = useCallback(
    async (prompt: string) => {
      const runner = getAgentTurnRunner()
      if (!runner) return
      const fresh = store.getState().ai.messages.length === 0
      addMessage({ id: uuidv4(), role: 'user', content: prompt, timestamp: Date.now() })
      const answerId = uuidv4()
      addMessage({ id: answerId, role: 'assistant', content: '', timestamp: Date.now() })
      setStreamingMessageId(answerId)
      setAgenticLoopRunning(true)
      setAILoading(true)
      setAIError(null)
      abortRef.current?.abort()
      const controller = new AbortController()
      abortRef.current = controller

      const parts: string[] = []
      const show = (part: string): void => {
        parts.push(part)
        updateMessageContent(answerId, parts.join('\n\n'))
      }
      try {
        for await (const event of runner(prompt, { signal: controller.signal, fresh })) {
          if (event.type === 'text') show(event.text)
          else if (event.type === 'command') show(commandLine(event.command))
          else if (event.type === 'error') show(`Error: ${event.message}`)
          else if (event.note) show(`_${event.note}_`)
        }
      } catch (error) {
        if (!controller.signal.aborted) show(`Error: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (parts.length === 0) show(controller.signal.aborted ? 'Stopped.' : 'The agent did not answer.')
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

  return { available, send, cancel }
}

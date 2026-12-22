import type { AgentTurnEvent } from '../../../../../middleware/shared/ports/agent-turn-runner'
import type { AIChatContentBlock, ChatMessageRole } from '../../../../../middleware/shared/ports/types'
import { type AnswerPart, renderAnswer, withEvent } from './use-agent-turn'

function shellCommand(input: unknown): Extract<AgentTurnEvent, { type: 'command' }> {
  if (typeof input !== 'object' || input === null) return { type: 'command', command: '' }
  const command: unknown = Reflect.get(input, 'command')
  const description: unknown = Reflect.get(input, 'description')
  const text = typeof command === 'string' ? command : ''
  return typeof description === 'string'
    ? { type: 'command', command: text, description }
    : { type: 'command', command: text }
}

/**
 * A stored agent message as the chat shows it: the user's text, or the agent's text with the commands it ran as
 * steps, the same way a live turn shows them. Command results stored with the transcript are left out.
 */
export function agentTranscriptText(role: ChatMessageRole, content: string | readonly AIChatContentBlock[]): string {
  if (typeof content === 'string') return content
  if (role === 'user') {
    return content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n\n')
  }
  const parts = content.reduce<AnswerPart[]>((answer, block) => {
    if (block.type === 'text') return withEvent(answer, { type: 'text', text: block.text })
    if (block.type === 'tool_use') return withEvent(answer, shellCommand(block.input))
    return answer
  }, [])
  return renderAnswer(parts)
}

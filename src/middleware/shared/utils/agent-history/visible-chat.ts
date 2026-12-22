/** The chat as the user sees it: an agent turn's events, or a stored message's blocks, rendered as Markdown. */
import type { AgentHistoryCommand } from '../../ports/agent-history'
import type { AgentTurnEvent } from '../../ports/agent-turn-runner'
import type { AIChatContentBlock, ChatMessageRole } from '../../ports/types'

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function toContentBlock(value: unknown): AIChatContentBlock | null {
  if (!isRecord(value)) return null
  if (value.type === 'text' && typeof value.text === 'string') return { type: 'text', text: value.text }
  if (value.type === 'tool_use' && typeof value.id === 'string' && typeof value.name === 'string') {
    return { type: 'tool_use', id: value.id, name: value.name, input: value.input }
  }
  if (value.type === 'tool_result' && typeof value.tool_use_id === 'string') {
    return {
      type: 'tool_result',
      tool_use_id: value.tool_use_id,
      content: typeof value.content === 'string' ? value.content : '',
      ...(typeof value.is_error === 'boolean' ? { is_error: value.is_error } : {}),
    }
  }
  return null
}

/** Message content as received from Edge; unrecognised blocks are dropped and other values become ''. */
export function toChatMessageContent(value: unknown): string | AIChatContentBlock[] {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value.flatMap((entry: unknown) => {
    const block = toContentBlock(entry)
    return block ? [block] : []
  })
}

function shellCommand(input: unknown): AgentHistoryCommand {
  const command: unknown = isRecord(input) ? input.command : undefined
  const description: unknown = isRecord(input) ? input.description : undefined
  const text = typeof command === 'string' ? command : ''
  return typeof description === 'string' ? { command: text, description } : { command: text }
}

/** The shell commands a stored answer ran, in order. */
export function storedCommands(content: string | readonly AIChatContentBlock[]): AgentHistoryCommand[] {
  if (typeof content === 'string') return []
  return content.flatMap((block) => (block.type === 'tool_use' ? [shellCommand(block.input)] : []))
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
    if (block.type === 'tool_use') return withEvent(answer, { type: 'command', ...shellCommand(block.input) })
    return answer
  }, [])
  return renderAnswer(parts)
}

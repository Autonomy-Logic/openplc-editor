// @vitest-environment node
import type { AgentTurnEvent } from '@root/middleware/shared/ports/agent-turn-runner'

import { type AnswerPart, renderAnswer, userMessageText, withEvent } from '../use-agent-turn'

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

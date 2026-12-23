import { act, fireEvent, render, renderHook, screen } from '@testing-library/react'

import type { AgentTurnTier } from '../../../../../../middleware/shared/ports/agent-turn-runner'
import { agentTranscriptText } from '../../../../../../middleware/shared/utils/agent-history/visible-chat'
import { AgentControls } from '../agent-controls'
import { DEFAULT_AGENT_SETTINGS, readAgentSettings, useAgentSettings, writeAgentSettings } from '../agent-settings'
import { AgentUsage, formatCredits } from '../agent-usage'
import { AIToolStatus } from '../ai-tool-status'

describe('the tier selector', () => {
  it('offers Basic, Medium and Advanced, marks the chosen one and reports a change', () => {
    const picked: AgentTurnTier[] = []
    const web: boolean[] = []
    render(
      <AgentControls
        tier='medium'
        web
        onTierChange={(tier) => picked.push(tier)}
        onWebChange={(value) => web.push(value)}
      />,
    )
    const options = screen.getAllByRole('radio')
    expect(options.map((option) => option.textContent)).toEqual(['Basic', 'Medium', 'Advanced'])
    expect(options.map((option) => option.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false'])
    for (const option of options) expect(option.className).toContain('cursor-pointer')
    fireEvent.click(screen.getByRole('radio', { name: 'Advanced' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Web search' }))
    expect(picked).toEqual(['advanced'])
    expect(web).toEqual([false])
  })

  it('cannot be changed while a turn runs', () => {
    render(
      <AgentControls tier='basic' web={false} disabled onTierChange={() => undefined} onWebChange={() => undefined} />,
    )
    for (const option of screen.getAllByRole('radio')) expect(option).toHaveProperty('disabled', true)
    expect(screen.getByRole('checkbox', { name: 'Web search' })).toHaveProperty('disabled', true)
  })
})

describe('the agent settings', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => localStorage.clear())

  it('default to Medium with web search', () => {
    expect(readAgentSettings('u1')).toEqual({ tier: 'medium', web: true })
    expect(DEFAULT_AGENT_SETTINGS).toEqual({ tier: 'medium', web: true })
  })

  it('are remembered per account', () => {
    writeAgentSettings('u1', { tier: 'advanced', web: false })
    writeAgentSettings('u2', { tier: 'basic', web: true })
    expect(readAgentSettings('u1')).toEqual({ tier: 'advanced', web: false })
    expect(readAgentSettings('u2')).toEqual({ tier: 'basic', web: true })
    expect(readAgentSettings(null)).toEqual(DEFAULT_AGENT_SETTINGS)
  })

  it('ignore stored values they do not know', () => {
    localStorage.setItem('ai-agent-settings-v1', JSON.stringify({ u1: { tier: 'expert', web: 'yes' } }))
    expect(readAgentSettings('u1')).toEqual(DEFAULT_AGENT_SETTINGS)
    localStorage.setItem('ai-agent-settings-v1', 'not json')
    expect(readAgentSettings('u1')).toEqual(DEFAULT_AGENT_SETTINGS)
  })

  it('are saved by the hook as they change, and read again for another account', () => {
    const { result, rerender } = renderHook(({ user }: { user: string | null }) => useAgentSettings(user), {
      initialProps: { user: 'u1' },
    })
    act(() => result.current[1]({ tier: 'basic' }))
    expect(result.current[0]).toEqual({ tier: 'basic', web: true })
    expect(readAgentSettings('u1')).toEqual({ tier: 'basic', web: true })
    rerender({ user: 'u2' })
    expect(result.current[0]).toEqual(DEFAULT_AGENT_SETTINGS)
  })
})

describe('the queue status', () => {
  it('shows the place in the queue while the turn waits', () => {
    const { rerender } = render(<AIToolStatus queuePosition={3} />)
    expect(screen.getByRole('status').textContent).toBe('Waiting for the assistant: position 3 in the queue')
    rerender(<AIToolStatus queuePosition={1} />)
    expect(screen.getByRole('status').textContent).toBe('Waiting for the assistant: you are next in the queue')
    rerender(<AIToolStatus queuePosition={null} />)
    expect(screen.getByRole('status').textContent).toBe('AI is working…')
  })
})

describe('the credits line', () => {
  it('shows what the conversation used and the balance, in credits', () => {
    render(<AgentUsage usage={{ credits: 0.0173, tokens: 12_345 }} balance={16.94} />)
    const line = screen.getByLabelText('Agent usage').textContent ?? ''
    expect(line).toContain('This conversation: 0.017 credits · 12.3k tokens')
    expect(line).toContain('Balance: 16.94 credits')
    expect(line).not.toContain('$')
  })

  it('wraps between its two parts, never inside one, in a narrow panel', () => {
    render(<AgentUsage usage={{ credits: 0.0035, tokens: 5_400 }} balance={19.65} />)
    const parts = [
      screen.getByTitle('Credits this conversation has used so far'),
      screen.getByTitle('Credits left on your account'),
    ]
    for (const part of parts) expect(part.className).toContain('whitespace-nowrap')
    expect(screen.getByLabelText('Agent usage').className).toContain('flex-wrap')
  })

  it('waits for the balance until the runner reports it', () => {
    render(<AgentUsage usage={{ credits: 0, tokens: 0 }} balance={null} />)
    expect(screen.getByLabelText('Agent usage').textContent).toContain('Balance: …')
  })

  it('keeps enough decimals for the cost of one turn', () => {
    expect(formatCredits(0)).toBe('0')
    expect(formatCredits(0.000659)).toBe('0.0007')
    expect(formatCredits(0.5)).toBe('0.500')
    expect(formatCredits(1600000)).toBe('1600000.00')
  })
})

describe('a stored agent conversation', () => {
  it('shows the user text and the agent answer with its commands as steps', () => {
    expect(
      agentTranscriptText('user', [
        { type: 'text', text: 'Compile' },
        { type: 'tool_result', tool_use_id: 'cmd_1', content: 'ok' },
      ]),
    ).toBe('Compile')
    expect(
      agentTranscriptText('assistant', [
        { type: 'text', text: 'Building.' },
        { type: 'tool_use', id: 'cmd_1', name: 'shell', input: { command: 'openplc build', description: 'Building' } },
        { type: 'tool_use', id: 'cmd_2', name: 'shell', input: { command: 'ls', description: null } },
        { type: 'text', text: 'Done.' },
      ]),
    ).toBe('Building.\n\n- _Building_\n- _Ran a shell command_\n\nDone.')
    expect(agentTranscriptText('assistant', 'plain')).toBe('plain')
  })
})

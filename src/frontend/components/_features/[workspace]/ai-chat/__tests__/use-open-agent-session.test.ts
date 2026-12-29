import { renderHook } from '@testing-library/react'

import { useOpenAgentSession } from '../use-open-agent-session'

type Props = { available: boolean; balance: number | null; account: string | null }

function renderOpen(initial: Props) {
  const calls: string[] = []
  const open = (): Promise<void> => {
    calls.push('open')
    return Promise.resolve()
  }
  const hook = renderHook(
    ({ available, balance, account }: Props) => useOpenAgentSession(available, balance, open, account),
    { initialProps: initial },
  )
  return { calls, rerender: hook.rerender }
}

describe('useOpenAgentSession', () => {
  it('opens the session again once the account is known, while no balance is shown', () => {
    const { calls, rerender } = renderOpen({ available: true, balance: null, account: null })
    expect(calls).toHaveLength(1)

    rerender({ available: true, balance: null, account: 'user-1' })

    expect(calls).toHaveLength(2)
  })

  it('does not open while the agent is unavailable or a balance is shown', () => {
    const { calls, rerender } = renderOpen({ available: false, balance: null, account: 'user-1' })
    rerender({ available: true, balance: 3, account: 'user-1' })
    rerender({ available: true, balance: 3, account: 'user-2' })

    expect(calls).toHaveLength(0)
  })
})

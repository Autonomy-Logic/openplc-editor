import { useEffect } from 'react'

/**
 * Opens the agent session while no balance is shown, so the balance shows before the first turn. Runs again when the
 * account changes: a session opened before the account was known is closed as soon as it is, and must be reopened.
 */
export function useOpenAgentSession(
  available: boolean,
  balance: number | null,
  open: () => Promise<void>,
  account: string | null,
): void {
  useEffect(() => {
    if (available && balance === null) void open()
  }, [available, balance, open, account])
}

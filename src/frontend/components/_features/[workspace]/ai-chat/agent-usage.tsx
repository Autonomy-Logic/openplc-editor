import type { AgentTurnUsage } from '../../../../../middleware/shared/ports/agent-turn-runner'

const tokens = (count: number): string =>
  count >= 1_000_000
    ? `${(count / 1_000_000).toFixed(2)}M`
    : count >= 1_000
      ? `${(count / 1_000).toFixed(1)}k`
      : String(count)

/** A credit amount with enough decimals to show what one turn costs. */
export const formatCredits = (amount: number): string => {
  const size = Math.abs(amount)
  if (size === 0) return '0'
  return amount.toFixed(size < 0.01 ? 4 : size < 1 ? 3 : 2)
}

/** What the conversation with the agent has used, and the account's credit balance. */
export const AgentUsage = ({ usage, balance }: { usage: AgentTurnUsage; balance: number | null }) => (
  <div
    className='flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-0.5 border-t border-neutral-100 px-3.5 py-1.5 text-[11px] text-neutral-500 dark:border-white/5 dark:text-neutral-400'
    aria-label='Agent usage'
  >
    <span className='whitespace-nowrap' title='Credits this conversation has used so far'>
      This conversation: {formatCredits(usage.credits)} credits · {tokens(usage.tokens)} tokens
    </span>
    <span className='whitespace-nowrap' title='Credits left on your account'>
      Balance: {balance === null ? '…' : `${formatCredits(balance)} credits`}
    </span>
  </div>
)

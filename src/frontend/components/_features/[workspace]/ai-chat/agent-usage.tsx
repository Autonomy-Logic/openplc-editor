import type { AgentTurnUsage } from '../../../../../middleware/shared/ports/agent-turn-runner'

/** Stands in for the account's allowance until the agent's usage is metered. */
const PLACEHOLDER_CREDITS_USD = 100

const tokens = (count: number): string =>
  count >= 1_000_000
    ? `${(count / 1_000_000).toFixed(2)}M`
    : count >= 1_000
      ? `${(count / 1_000).toFixed(1)}k`
      : String(count)

const dollars = (amount: number): string => `$${amount.toFixed(amount > 0 && amount < 1 ? 3 : 2)}`

/** What the conversation with the shell agent has used, and what is left of the allowance. */
export const AgentUsage = ({ usage }: { usage: AgentTurnUsage }) => (
  <div
    className='flex shrink-0 items-center justify-between gap-3 border-t border-neutral-100 px-3.5 py-1.5 text-[11px] text-neutral-500 dark:border-white/5 dark:text-neutral-400'
    aria-label='Agent usage'
  >
    <span title='What this conversation has used so far'>
      Session: {dollars(usage.costUsd)} · {tokens(usage.tokens)} tokens
    </span>
    <span title='Placeholder: account credits are not metered for the agent yet'>
      Credits left: {dollars(Math.max(PLACEHOLDER_CREDITS_USD - usage.costUsd, 0))}
    </span>
  </div>
)

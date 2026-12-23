import type { AgentTurnTier } from '../../../../../middleware/shared/ports/agent-turn-runner'
import { AGENT_TIER_OPTIONS } from './agent-settings'

type Props = {
  tier: AgentTurnTier
  web: boolean
  disabled?: boolean
  onTierChange: (tier: AgentTurnTier) => void
  onWebChange: (web: boolean) => void
}

/** The model tier and web access of the next turn. */
export const AgentControls = ({ tier, web, disabled = false, onTierChange, onWebChange }: Props) => (
  <div className='flex shrink-0 items-center justify-between gap-3 border-t border-neutral-100 px-3.5 py-1.5 dark:border-white/5'>
    <div
      role='radiogroup'
      aria-label='Model'
      className='flex rounded-md border border-neutral-200 p-px dark:border-white/10'
    >
      {AGENT_TIER_OPTIONS.map((option) => (
        <button
          key={option.tier}
          type='button'
          role='radio'
          aria-checked={option.tier === tier}
          disabled={disabled}
          onClick={() => onTierChange(option.tier)}
          className={`cursor-pointer rounded px-2 py-0.5 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
            option.tier === tier
              ? 'bg-brand text-white'
              : 'text-neutral-600 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-white/[0.06]'
          }`}
        >
          {option.label}
        </button>
      ))}
    </div>
    <label className='flex cursor-pointer items-center gap-1.5 text-[11px] text-neutral-600 dark:text-neutral-300'>
      <input
        type='checkbox'
        checked={web}
        disabled={disabled}
        onChange={(event) => onWebChange(event.target.checked)}
        className='cursor-pointer accent-brand'
      />
      Web search
    </label>
  </div>
)

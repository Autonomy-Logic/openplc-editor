import { useDebugVariableValue } from '../../../hooks/use-debug-value'
import { cn } from '../../../utils/cn'
import { useIsGraphicalEditorActive } from '../../_features/[workspace]/editor/graphical/active-context'

/**
 * Where the badge sits against its anchor: beside it, below it, or above it with its right (`above-end`) or left
 * (`above-start`) edge on the anchor and its bottom edge on it.
 */
type DebugValueBadgePosition = 'right' | 'left' | 'below' | 'above-start' | 'above-end'

type DebugValueBadgeProps = {
  compositeKey: string
  variableType: string | undefined
  position?: DebugValueBadgePosition
}

/**
 * Displays a real-time debug value badge next to graphical editor nodes.
 * Shows the current polled value for non-BOOL variables when the debugger is active.
 * BOOL variables are skipped since they already have dedicated color indicators.
 *
 * Designed to be used by both FBD and LD variable/block nodes.
 */
const DebugValueBadge = ({ compositeKey, variableType, position = 'right' }: DebugValueBadgeProps) => {
  // Multi-mount: badges render only on the visible POU.  Inactive
  // editors stay alive in the DOM (display: none) so debug-state
  // subscriptions across N tabs would otherwise multiply polling work
  // and re-render churn during a debug session.
  const isActive = useIsGraphicalEditorActive()
  const value = useDebugVariableValue(compositeKey)

  if (!isActive) {
    return null
  }
  if (!variableType || variableType.toUpperCase() === 'BOOL') {
    return null
  }
  if (value === undefined) {
    return null
  }

  const positionClasses: Record<DebugValueBadgePosition, string> = {
    right: 'left-full ml-1 top-1/2 -translate-y-1/2 py-0.5',
    left: 'right-full mr-1 top-1/2 -translate-y-1/2 py-0.5',
    below: 'top-full mt-0.5 left-1/2 -translate-x-1/2 py-0.5',
    'above-start': 'left-0 bottom-0 py-px',
    'above-end': 'right-0 bottom-0 py-px',
  }

  return (
    <div
      data-testid='debug-value-badge'
      data-position={position}
      className={cn(
        'pointer-events-none absolute z-20 flex items-center whitespace-nowrap rounded px-1.5',
        'bg-[#2E7D32] text-[10px] font-semibold leading-tight text-white',
        'dark:bg-[#388E3C]',
        positionClasses[position],
      )}
    >
      {value}
    </div>
  )
}

export { DebugValueBadge }
export type { DebugValueBadgePosition, DebugValueBadgeProps }

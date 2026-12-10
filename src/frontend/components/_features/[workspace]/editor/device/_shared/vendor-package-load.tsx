import type { VppTargetLoadState } from '../../../../../../../middleware/shared/ports/vpp-target-mechanisms'
import { CloseIcon } from '../../../../../../assets/icons/interface/Close'
import { WarningIcon } from '../../../../../../assets/icons/interface/Warning'
import { cn } from '../../../../../../utils/cn'
import { downloadPercent, formatDownloadProgress } from '../../../../../../utils/format-download-progress'
import { Tooltip, TooltipContent, TooltipTrigger } from '../../../../../_atoms/tooltip'

export type ActiveTargetLoadState = Extract<VppTargetLoadState, { status: 'downloading' | 'verifying' | 'error' }>

export function isActiveTargetLoad(state: VppTargetLoadState): state is ActiveTargetLoadState {
  return state.status === 'downloading' || state.status === 'verifying' || state.status === 'error'
}

/** What the status region announces for a load state: the phase only, never the bytes. */
export function packageLoadAnnouncement(state: VppTargetLoadState): string {
  switch (state.status) {
    case 'downloading':
      return 'Downloading the vendor package.'
    case 'verifying':
      return 'Verifying the vendor package.'
    case 'error':
      return 'Download failed.'
    case 'idle':
    case 'ready':
      return ''
  }
}

type VendorPackageLoadProps = {
  state: ActiveTargetLoadState
  isRetrying: boolean
  onCancel: () => void
  onRetry: () => void
}

/** Progress or failure of the targeted vPLC's package load. Needs a `TooltipProvider` above it. */
export const VendorPackageLoad = ({ state, isRetrying, onCancel, onRetry }: VendorPackageLoadProps) => {
  if (state.status === 'error') {
    return (
      <div data-testid='vendor-package-error' className='flex items-center justify-between gap-2'>
        <p className='flex items-center gap-2 text-sm text-red-600 dark:text-red-400'>
          <WarningIcon size='sm' className='text-red-600 dark:text-red-400' />
          Download failed.
        </p>
        <Tooltip delayDuration={150}>
          <TooltipTrigger asChild>
            <button
              type='button'
              data-testid='vendor-package-retry'
              onClick={onRetry}
              disabled={isRetrying}
              className={cn(
                'rounded-lg bg-neutral-100 px-4 py-2 text-sm font-medium text-neutral-1000 hover:bg-neutral-200 dark:bg-neutral-850 dark:text-neutral-100',
                isRetrying && 'cursor-not-allowed opacity-50',
              )}
            >
              Try again
            </button>
          </TooltipTrigger>
          <TooltipContent side='top' sideOffset={6} className='text-xs'>
            {state.message}
          </TooltipContent>
        </Tooltip>
      </div>
    )
  }

  const percent = state.status === 'verifying' ? 100 : downloadPercent(state.loaded, state.total)
  const bar = (
    <div
      role='progressbar'
      aria-label='Vendor package download'
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent ?? undefined}
      tabIndex={state.status === 'downloading' ? 0 : undefined}
      className='h-2 w-full overflow-hidden rounded-full bg-neutral-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand dark:bg-neutral-700'
    >
      <div
        className={cn('h-full rounded-full bg-brand transition-all duration-200', percent === null && 'animate-pulse')}
        style={{ width: `${percent ?? 100}%` }}
      />
    </div>
  )

  return (
    <div data-testid='vendor-package-loading' className='flex items-center gap-2'>
      {state.status === 'downloading' ? (
        <Tooltip delayDuration={150}>
          <TooltipTrigger asChild>{bar}</TooltipTrigger>
          <TooltipContent side='top' sideOffset={6} className='text-xs'>
            {formatDownloadProgress(state.loaded, state.total)}
          </TooltipContent>
        </Tooltip>
      ) : (
        bar
      )}
      {percent !== null && <span className='text-xs text-neutral-600 dark:text-neutral-400'>{`${percent}%`}</span>}
      {state.status === 'downloading' && (
        <button type='button' data-testid='vendor-package-cancel' aria-label='Cancel download' onClick={onCancel}>
          <CloseIcon className='h-4 w-4 stroke-brand dark:stroke-brand-light' />
        </button>
      )}
    </div>
  )
}

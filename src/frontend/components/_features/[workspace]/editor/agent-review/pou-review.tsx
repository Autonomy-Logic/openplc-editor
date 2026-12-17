import { createContext, type ReactNode, useContext, useMemo, useState } from 'react'
import { useStore } from 'zustand'

import type { PouReview } from '../../../../../services/ai-shell/pou-review'
import { pouOfPath } from '../../../../../services/ai-shell/pou-review'
import { type AgentShellSession, agentShellSession, openAgentChange } from '../../../../../services/ai-shell/session'
import { type OpenPLCStore, OpenPLCStoreProvider, useOpenPLCStoreApi } from '../../../../../store'
import { cn } from '../../../../../utils/cn'

const BUTTON =
  'cursor-pointer rounded-md px-2 py-1 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50 transition-colors'
export const ACCEPT_BUTTON = `${BUTTON} bg-brand text-white hover:bg-brand-medium-dark`
export const REJECT_BUTTON = `${BUTTON} border border-neutral-300 bg-white text-neutral-700 hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-300 dark:hover:bg-neutral-800`

export type ReviewRunner = (task: (session: AgentShellSession) => Promise<boolean>) => void

interface AgentPouReviewValue {
  review: PouReview
  /** The project's own store: the editors under the review read the review's store. */
  liveStore: OpenPLCStore
  busy: boolean
  run: ReviewRunner
}

const AgentPouReviewContext = createContext<AgentPouReviewValue | null>(null)

/** The agent review the editor is drawn under, or null for an editor that shows the project itself. */
export function useAgentPouReview(): AgentPouReviewValue | null {
  return useContext(AgentPouReviewContext)
}

/** Runs review actions against the project's session, and reports whether one is running. */
export function useReviewRunner(liveStore: OpenPLCStore): { busy: boolean; run: ReviewRunner } {
  const [working, setWorking] = useState(false)
  const running = useStore(liveStore, (state) => state.aiShell.running)
  const run: ReviewRunner = (task) => {
    setWorking(true)
    task(agentShellSession(liveStore))
      .catch((reason: unknown) => liveStore.getState().aiShellActions.setError(String(reason)))
      .finally(() => setWorking(false))
  }
  return { busy: working || running, run }
}

/**
 * Draws `children` for POU `name`. While the agent has a pending change to it, they are drawn against the agent's
 * version of the project, read-only, and get the review; otherwise against the project, with `null`.
 */
export function AgentPouReviewBoundary({
  name,
  children,
}: {
  name: string
  children: (review: PouReview | null) => ReactNode
}) {
  const liveStore = useOpenPLCStoreApi()
  const revision = useStore(liveStore, (state) => state.aiShell.revision)
  const changed = useStore(liveStore, (state) =>
    state.aiShell.textChanges.some((change) => pouOfPath(change.path) === name),
  )
  const review = useMemo(
    () => (changed ? (agentShellSession(liveStore).reviewOf(name) ?? null) : null),
    // The session rebuilds its reviews on every published revision.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [liveStore, name, changed, revision],
  )
  const { busy, run } = useReviewRunner(liveStore)
  const value = useMemo(() => (review ? { review, liveStore, busy, run } : null), [review, liveStore, busy, run])
  if (!review || !value) return <>{children(null)}</>
  return (
    <AgentPouReviewContext.Provider value={value}>
      <OpenPLCStoreProvider store={review.store}>{children(review)}</OpenPLCStoreProvider>
    </AgentPouReviewContext.Provider>
  )
}

const MARK_TEXT = {
  added: 'text-green-700 dark:text-green-400',
  removed: 'text-red-700 line-through dark:text-red-400',
  modified: 'text-yellow-700 dark:text-yellow-400',
} as const
const MARK_SIGN = { added: '+', removed: '−', modified: '~' } as const

/** The strip above a POU under review: what the agent changed in it, and accepting or rejecting the whole file. */
export function AgentPouReviewBar() {
  const context = useAgentPouReview()
  const ambient = useOpenPLCStoreApi()
  const liveStore = context?.liveStore ?? ambient
  const path = context?.review.path
  const conflict = useStore(liveStore, (state) => state.aiShell.textChanges.find((c) => c.path === path)?.conflict)
  const error = useStore(liveStore, (state) => state.aiShell.error)
  if (!context) return null
  const { review, busy, run } = context
  return (
    <div
      aria-label='Agent changes in this file'
      className='bg-brand/5 flex shrink-0 flex-col gap-1 border-b border-neutral-200 px-3 py-1.5 dark:border-neutral-800'
    >
      <div className='flex flex-wrap items-center gap-2'>
        <p className='flex-1 truncate text-xs text-neutral-700 dark:text-neutral-300'>
          <span className='font-medium'>Agent changes</span>
          <span className='ml-2 font-mono text-neutral-500 dark:text-neutral-400'>{review.path}</span>
        </p>
        {conflict && (
          <span className='rounded bg-yellow-500/10 px-2 py-0.5 text-xs text-yellow-600'>
            You changed this file after the agent wrote it
          </span>
        )}
        {!review.isNew && (
          <button
            type='button'
            className={REJECT_BUTTON}
            onClick={() => openAgentChange(context.liveStore, review.path, 'text')}
          >
            View as text
          </button>
        )}
        <button
          type='button'
          className={ACCEPT_BUTTON}
          disabled={busy || Boolean(conflict)}
          onClick={() => run((session) => session.acceptFile(review.path))}
        >
          Accept file
        </button>
        <button
          type='button'
          className={REJECT_BUTTON}
          disabled={busy}
          onClick={() => run((session) => session.rejectFile(review.path))}
        >
          Reject file
        </button>
      </div>
      {review.variables.length > 0 && (
        <p aria-label='Changed variables' className='flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[11px]'>
          <span className='font-sans text-neutral-500 dark:text-neutral-400'>Variables</span>
          {review.variables.map((variable) => (
            <span key={`${variable.mark}-${variable.name}`} className={cn(MARK_TEXT[variable.mark])}>
              {MARK_SIGN[variable.mark]} {variable.detail}
            </span>
          ))}
        </p>
      )}
      {error && <p className='text-xs text-red-600'>{error}</p>}
    </div>
  )
}

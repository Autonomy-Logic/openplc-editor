import { type ReactNode, useMemo, useState } from 'react'
import { useStore } from 'zustand'

import { agentShellSession, openAgentChange } from '../../../../../services/ai-shell/session'
import type { PouDiff } from '../../../../../services/pou-diff/pou-diff'
import { pouOfPath } from '../../../../../services/pou-diff/pou-diff'
import { type OpenPLCStore, useOpenPLCStoreApi } from '../../../../../store'
import { PouDiffProvider, type ReviewRunner, usePouDiff } from '../pou-diff/context'

const BUTTON =
  'cursor-pointer rounded-md px-2 py-1 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50 transition-colors'
export const ACCEPT_BUTTON = `${BUTTON} bg-brand text-white hover:bg-brand-medium-dark`
export const REJECT_BUTTON = `${BUTTON} border border-neutral-300 bg-white text-neutral-700 hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-300 dark:hover:bg-neutral-800`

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
  children: (review: PouDiff | null) => ReactNode
}) {
  const liveStore = useOpenPLCStoreApi()
  const revision = useStore(liveStore, (state) => state.aiShell.revision)
  const changed = useStore(liveStore, (state) =>
    state.aiShell.textChanges.some((change) => pouOfPath(change.path) === name),
  )
  const preview = useStore(
    liveStore,
    (state) => state.aiShell.textChanges.find((change) => pouOfPath(change.path) === name)?.command?.summary,
  )
  const review = useMemo(
    () => (changed ? (agentShellSession(liveStore).reviewOf(name) ?? null) : null),
    // The session rebuilds its reviews on every published revision.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [liveStore, name, changed, revision],
  )
  const { busy, run } = useReviewRunner(liveStore)
  // `run` is a new function on every render that closes over nothing that changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const actions = useMemo(() => ({ liveStore, busy, run, preview }), [liveStore, busy, preview])
  if (!review) return <>{children(null)}</>
  return (
    <PouDiffProvider diff={review} review={actions}>
      {children(review)}
    </PouDiffProvider>
  )
}

/** The strip above a POU under review: what the agent changed in it, and accepting or rejecting the whole file. */
export function AgentPouReviewBar() {
  const context = usePouDiff()
  const ambient = useOpenPLCStoreApi()
  const liveStore = context?.review?.liveStore ?? ambient
  const path = context?.diff.path
  const conflict = useStore(liveStore, (state) => state.aiShell.textChanges.find((c) => c.path === path)?.conflict)
  const error = useStore(liveStore, (state) => state.aiShell.error)
  if (!context?.review) return null
  const review = context.diff
  const { busy, run, preview } = context.review
  return (
    <div
      role='group'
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
        {preview ? (
          <span className='text-xs text-neutral-500 dark:text-neutral-400'>
            Preview of “{preview}”: accept or reject it in the changes list
          </span>
        ) : (
          <>
            {!review.isNew && (
              <button
                type='button'
                className={REJECT_BUTTON}
                onClick={() => openAgentChange(liveStore, review.path, 'text')}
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
          </>
        )}
      </div>
      {error && <p className='text-xs text-red-600'>{error}</p>}
    </div>
  )
}

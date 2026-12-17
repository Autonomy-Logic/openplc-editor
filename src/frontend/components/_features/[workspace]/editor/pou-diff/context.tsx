import { createContext, type ReactNode, useContext, useMemo } from 'react'

import type { AgentShellSession } from '../../../../../services/ai-shell/session'
import type { PouDiff } from '../../../../../services/pou-diff/pou-diff'
import { type OpenPLCStore, OpenPLCStoreProvider } from '../../../../../store'

export type ReviewRunner = (task: (session: AgentShellSession) => Promise<boolean>) => void

/** What turns a diff into a review: the project the changes are accepted into, and the way to act on them. */
export interface PouDiffReview {
  liveStore: OpenPLCStore
  busy: boolean
  run: ReviewRunner
}

interface PouDiffValue {
  diff: PouDiff
  /** Null for a diff that is only shown, such as one between two commits. */
  review: PouDiffReview | null
}

const PouDiffContext = createContext<PouDiffValue | null>(null)

/** The diff the editor is drawn under, or null for an editor that shows the project itself. */
export function usePouDiff(): PouDiffValue | null {
  return useContext(PouDiffContext)
}

/** Draws `children` against the store of `diff`, where the POU's editors find its changes marked. */
export function PouDiffProvider({
  diff,
  review = null,
  children,
}: {
  diff: PouDiff
  review?: PouDiffReview | null
  children: ReactNode
}) {
  const value = useMemo(() => ({ diff, review }), [diff, review])
  return (
    <PouDiffContext.Provider value={value}>
      <OpenPLCStoreProvider store={diff.store}>{children}</OpenPLCStoreProvider>
    </PouDiffContext.Provider>
  )
}

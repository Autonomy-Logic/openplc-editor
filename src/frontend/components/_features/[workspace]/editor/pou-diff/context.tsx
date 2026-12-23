import { createContext, type ReactNode, useContext, useLayoutEffect, useMemo } from 'react'

import type { AgentShellSession } from '../../../../../services/ai-shell/session'
import type { PouDiff } from '../../../../../services/pou-diff/pou-diff'
import { type OpenPLCStore, OpenPLCStoreProvider, useOpenPLCStoreApi } from '../../../../../store'

/** Runs a review action; `target` names what it acts on (`all`, `item:<id>`, `file:<path>`), for the working indicator. */
export type ReviewRunner = (task: (session: AgentShellSession) => Promise<boolean>, target?: string) => void

/** What turns a diff into a review: the project the changes are accepted into, and the way to act on them. */
export interface PouDiffReview {
  liveStore: OpenPLCStore
  busy: boolean
  /** True while the project is locked for editing, as during a debug session: nothing can be accepted or rejected. */
  locked: boolean
  run: ReviewRunner
  /** Summary of the pending command this change is the effect of; such a change is settled with its command. */
  preview?: string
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
  const ambient = useOpenPLCStoreApi()
  const live = review?.liveStore ?? ambient
  // The store of a diff is a copy: its theme follows the store the app is drawn from.
  useLayoutEffect(() => {
    const follow = () => {
      const dark = live.getState().workspace.systemConfigs.shouldUseDarkMode
      const shown = diff.store.getState()
      if (shown.workspace.systemConfigs.shouldUseDarkMode !== dark) {
        shown.workspaceActions.setSystemConfigs({ shouldUseDarkMode: dark })
      }
    }
    follow()
    return live.subscribe(follow)
  }, [live, diff])
  return (
    <PouDiffContext.Provider value={value}>
      <OpenPLCStoreProvider store={diff.store}>{children}</OpenPLCStoreProvider>
    </PouDiffContext.Provider>
  )
}

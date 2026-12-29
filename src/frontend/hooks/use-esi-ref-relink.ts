import { useEffect } from 'react'

import { useEsi } from '../../middleware/shared/providers/platform-context'
import { relinkProjectEsiRefs } from '../services/esi-relink'
import { useOpenPLCStoreApi } from '../store'
import { useIsEditingLocked } from './use-editing-lock'

/**
 * Relinks the project's ESI references (`relinkProjectEsiRefs`) against the repository as it is
 * now: once when mounted, after every change of the repository, and when editing is unlocked.
 * The list is read from the port each time, never taken from a component's copy of it.
 */
export function useEsiRefRelink(): void {
  const store = useOpenPLCStoreApi()
  const esi = useEsi()
  const isEditingLocked = useIsEditingLocked()

  useEffect(() => {
    if (esi === undefined || isEditingLocked) return
    let cancelled = false

    const relink = async (): Promise<void> => {
      const projectPath = store.getState().project.meta.path
      const listed = await esi.loadRepositoryLight().catch(() => undefined)
      // A list read for another project says nothing about this one's references.
      if (cancelled || listed?.success !== true || store.getState().project.meta.path !== projectPath) return
      relinkProjectEsiRefs(store, listed.items)
    }

    void relink()
    const unsubscribe = esi.onRepositoryChanged?.(() => void relink())
    return () => {
      cancelled = true
      unsubscribe?.()
    }
  }, [store, esi, isEditingLocked])
}

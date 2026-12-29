import { useMemo } from 'react'

import { buildPouFileDiff, pouFileChanged } from '../../../../../services/pou-diff/pou-diff'
import { useOpenPLCStoreApi } from '../../../../../store'
import { PouDiffProvider } from './context'
import { PouDiffSurface } from './surface'

const NOTE = 'flex h-full items-center justify-center text-xs text-neutral-400 dark:text-neutral-500'

/** Two versions of a Ladder or FBD POU file, drawn by the POU's own editor with what changed between them marked. */
export function PouFileDiffView({
  filePath,
  original,
  current,
}: {
  filePath: string
  /** The earlier content; empty for an added file. */
  original: string
  /** The later content; empty for a deleted file. */
  current: string
}) {
  const store = useOpenPLCStoreApi()
  const diff = useMemo(
    () =>
      pouFileChanged(store, filePath, original, current) ? buildPouFileDiff(store, filePath, original, current) : null,
    [store, filePath, original, current],
  )
  if (diff === null) return <p className={NOTE}>No graphical changes detected</p>
  if (!diff) return <p className={NOTE}>Could not parse graphical data for diff view</p>
  return (
    <PouDiffProvider diff={diff}>
      <PouDiffSurface diff={diff} />
    </PouDiffProvider>
  )
}

import { useCallback, useState } from 'react'

export type TableRename = {
  isRenaming: boolean
  draft: string
  setDraft: (draft: string) => void
  begin: () => void
  commit: () => void
  cancel: () => void
}

export function useTableRename(name: string, onRename: (name: string) => void): TableRename {
  const [isRenaming, setIsRenaming] = useState(false)
  const [draft, setDraft] = useState(name)

  const begin = useCallback(() => {
    setDraft(name)
    setIsRenaming(true)
  }, [name])

  const cancel = useCallback(() => {
    setDraft(name)
    setIsRenaming(false)
  }, [name])

  const commit = useCallback(() => {
    setIsRenaming(false)
    if (draft.trim().length > 0 && draft !== name) onRename(draft)
    else setDraft(name)
  }, [draft, name, onRename])

  return { isRenaming, draft, setDraft, begin, commit, cancel }
}

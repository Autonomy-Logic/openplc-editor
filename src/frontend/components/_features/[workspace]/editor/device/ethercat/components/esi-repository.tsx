import { Modal, ModalContent, ModalTitle } from '@root/frontend/components/_molecules/modal'
import { useOpenPLCStoreApi } from '@root/frontend/store'
import type { ESIRepositoryItemLight } from '@root/middleware/shared/ports/esi-types'
import { useEsi } from '@root/middleware/shared/providers/platform-context'
import { type EsiFileUser, esiFileUsers } from '@root/middleware/shared/utils/ethercat'
import { useCallback, useState } from 'react'

import { ESIRepositoryTable } from './esi-repository-table'
import { ESIUpload } from './esi-upload'

type ESIServiceResponse = { success: boolean; error?: string }

/** A removal waiting for the user: one file (`itemId`, `filename`) or, without them, every file. */
type PendingRemoval = { itemId?: string; filename?: string; users: EsiFileUser[] }

type ESIRepositoryProps = {
  repository: ESIRepositoryItemLight[]
  onRepositoryChange: (repository: ESIRepositoryItemLight[]) => void
  projectPath: string
  isLoading?: boolean
}

/**
 * ESI Repository Component
 *
 * Manages the ESI file repository with upload and display functionality.
 * Combines upload zone with repository table.
 * Files are parsed and saved in the main process; this component receives ready items.
 * Removing files that devices or modules of the project reference asks for confirmation first.
 */
const ESIRepository = ({ repository, onRepositoryChange, projectPath, isLoading = false }: ESIRepositoryProps) => {
  const esi = useEsi()
  const store = useOpenPLCStoreApi()
  const [uploadErrors, setUploadErrors] = useState<Array<{ filename: string; error: string }>>([])
  const [isSaving, setIsSaving] = useState(false)
  const [pendingRemoval, setPendingRemoval] = useState<PendingRemoval | null>(null)

  const handleFilesLoaded = useCallback(
    (items: ESIRepositoryItemLight[], errors?: Array<{ filename: string; error: string }>) => {
      // Items are already parsed and saved by the main process
      onRepositoryChange(items)
      setUploadErrors(errors ?? [])
    },
    [onRepositoryChange],
  )

  const removeItem = useCallback(
    async (itemId: string) => {
      setIsSaving(true)

      try {
        const result: ESIServiceResponse = await esi!.deleteRepositoryItem(itemId)

        if (result.success) {
          onRepositoryChange(repository.filter((item) => item.id !== itemId))
        } else {
          console.error('Failed to delete ESI item:', result.error)
        }
      } catch (err) {
        console.error('Error deleting ESI item:', err)
      } finally {
        setIsSaving(false)
      }
    },
    [repository, onRepositoryChange, projectPath],
  )

  const clearAll = useCallback(async () => {
    setIsSaving(true)

    try {
      const result: ESIServiceResponse = await esi!.clearRepository()
      if (result.success) {
        onRepositoryChange([])
        setUploadErrors([])
      } else {
        console.error('Failed to clear ESI repository:', result.error)
      }
    } catch (err) {
      console.error('Error clearing ESI repository:', err)
    } finally {
      setIsSaving(false)
    }
  }, [onRepositoryChange, projectPath])

  const usersOf = useCallback(
    (fileIds: string[]) => esiFileUsers(store.getState().project.data.remoteDevices, fileIds),
    [store],
  )

  const handleRemoveItem = useCallback(
    (itemId: string) => {
      const users = usersOf([itemId])
      if (users.length === 0) return removeItem(itemId)
      setPendingRemoval({ itemId, filename: repository.find((item) => item.id === itemId)?.filename, users })
    },
    [usersOf, removeItem, repository],
  )

  const handleClearAll = useCallback(() => {
    const users = usersOf(repository.map((item) => item.id))
    if (users.length === 0) return clearAll()
    setPendingRemoval({ users })
  }, [usersOf, clearAll, repository])

  const confirmRemoval = useCallback(() => {
    if (pendingRemoval === null) return
    setPendingRemoval(null)
    void (pendingRemoval.itemId === undefined ? clearAll() : removeItem(pendingRemoval.itemId))
  }, [pendingRemoval, clearAll, removeItem])

  const [errorsExpanded, setErrorsExpanded] = useState(false)

  const isProcessing = isLoading || isSaving

  return (
    <div className='flex flex-1 flex-col gap-4 overflow-hidden'>
      {/* Upload Area */}
      <ESIUpload onFilesLoaded={handleFilesLoaded} repository={repository} isLoading={isProcessing} />

      {/* Error Summary (collapsible) */}
      {uploadErrors.length > 0 && (
        <div className='shrink-0 rounded-md border border-red-200 bg-red-50 dark:border-red-800 dark:bg-red-900/20'>
          <div className='flex items-center justify-between px-3 py-2'>
            <button onClick={() => setErrorsExpanded((prev) => !prev)} className='flex items-center gap-2'>
              <svg
                className='h-4 w-4 text-red-500 dark:text-red-400'
                fill='none'
                viewBox='0 0 24 24'
                stroke='currentColor'
              >
                <path
                  strokeLinecap='round'
                  strokeLinejoin='round'
                  strokeWidth={2}
                  d='M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z'
                />
              </svg>
              <span className='text-sm text-red-700 dark:text-red-300'>
                {uploadErrors.length} file(s) failed to parse
              </span>
              <svg
                className={`h-3 w-3 text-red-500 transition-transform dark:text-red-400 ${errorsExpanded ? 'rotate-180' : ''}`}
                fill='none'
                viewBox='0 0 24 24'
                stroke='currentColor'
              >
                <path strokeLinecap='round' strokeLinejoin='round' strokeWidth={2} d='M19 9l-7 7-7-7' />
              </svg>
            </button>
            <button
              onClick={() => setUploadErrors([])}
              className='text-xs text-red-500 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300'
            >
              Dismiss
            </button>
          </div>
          {errorsExpanded && (
            <div className='max-h-32 overflow-auto border-t border-red-200 px-3 py-2 dark:border-red-800'>
              {uploadErrors.map((error, index) => (
                <div key={`${error.filename}-${index}`} className='py-0.5 text-xs text-red-600 dark:text-red-400'>
                  <strong>{error.filename || 'File'}</strong>: {error.error}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Repository Table */}
      <div className='flex flex-1 flex-col overflow-hidden'>
        <ESIRepositoryTable
          repository={repository}
          onRemoveItem={handleRemoveItem}
          onClearAll={handleClearAll}
          isLoading={isProcessing}
        />
      </div>

      <Modal
        open={pendingRemoval !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRemoval(null)
        }}
      >
        <ModalContent
          data-testid='esi-remove-confirm'
          onClose={() => setPendingRemoval(null)}
          className='!inset-x-0 !bottom-auto !top-1/2 !h-auto max-h-[80vh] w-[540px] !-translate-y-1/2 p-6'
        >
          <ModalTitle>
            {pendingRemoval?.itemId === undefined ? 'Remove ESI files in use?' : 'Remove an ESI file in use?'}
          </ModalTitle>
          <p className='text-sm text-neutral-700 dark:text-neutral-300'>
            {pendingRemoval?.itemId === undefined
              ? 'The devices below use files of this repository. Their editors cannot load a file that was removed.'
              : `The devices below use ${pendingRemoval.filename ?? 'this file'}. Their editors cannot load it once it is removed.`}
          </p>

          <div className='max-h-[260px] overflow-auto rounded-md border border-neutral-200 dark:border-neutral-800'>
            <table className='w-full text-sm'>
              <thead className='sticky top-0 bg-neutral-100 dark:bg-neutral-900'>
                <tr>
                  {['Bus', 'Device', 'Module'].map((header) => (
                    <th
                      key={header}
                      className='px-3 py-2 text-left text-xs font-medium text-neutral-700 dark:text-neutral-300'
                    >
                      {header}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {(pendingRemoval?.users ?? []).map((user) => (
                  <tr
                    key={`${user.bus}/${user.device}/${user.module ?? ''}`}
                    className='border-t border-neutral-200 dark:border-neutral-800'
                  >
                    <td className='px-3 py-2 text-neutral-700 dark:text-neutral-300'>{user.bus}</td>
                    <td className='px-3 py-2 text-neutral-950 dark:text-neutral-100'>{user.device}</td>
                    <td className='px-3 py-2 text-neutral-950 dark:text-neutral-100'>{user.module ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className='flex justify-end gap-2'>
            <button
              onClick={() => setPendingRemoval(null)}
              className='h-8 rounded-md border border-neutral-300 bg-white px-3 text-xs font-medium text-neutral-700 hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800'
            >
              Cancel
            </button>
            <button
              data-testid='esi-remove-confirm-accept'
              onClick={confirmRemoval}
              className='h-8 rounded-md bg-brand px-3 text-xs font-medium text-white hover:bg-brand-medium-dark'
            >
              Remove
            </button>
          </div>
        </ModalContent>
      </Modal>
    </div>
  )
}

export { ESIRepository }

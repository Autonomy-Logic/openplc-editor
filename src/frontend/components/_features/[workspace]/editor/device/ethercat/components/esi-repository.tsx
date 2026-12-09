import type { ESIRepositoryItemLight } from '@root/middleware/shared/ports/esi-types'
import { useEsi } from '@root/middleware/shared/providers/platform-context'
import { useCallback, useState } from 'react'

import { ImportErrors } from '../../description-import/import-errors'
import { ESIRepositoryTable } from './esi-repository-table'
import { ESIUpload } from './esi-upload'

type ESIServiceResponse = { success: boolean; error?: string }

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
 */
const ESIRepository = ({ repository, onRepositoryChange, projectPath, isLoading = false }: ESIRepositoryProps) => {
  const esi = useEsi()
  const [uploadErrors, setUploadErrors] = useState<Array<{ filename: string; error: string }>>([])
  const [isSaving, setIsSaving] = useState(false)

  const handleFilesLoaded = useCallback(
    (items: ESIRepositoryItemLight[], errors?: Array<{ filename: string; error: string }>) => {
      onRepositoryChange(items)
      setUploadErrors(errors ?? [])
    },
    [onRepositoryChange],
  )

  const handleRemoveItem = useCallback(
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

  const handleClearAll = useCallback(async () => {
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

  const isProcessing = isLoading || isSaving

  return (
    <div className='flex flex-1 flex-col gap-4 overflow-hidden'>
      <ESIUpload onFilesLoaded={handleFilesLoaded} repository={repository} isLoading={isProcessing} />

      <ImportErrors
        errors={uploadErrors}
        title={`${uploadErrors.length} file(s) failed to parse`}
        testId='esi-upload-errors'
        onDismiss={() => setUploadErrors([])}
      />

      <div className='flex flex-1 flex-col overflow-hidden'>
        <ESIRepositoryTable
          repository={repository}
          onRemoveItem={handleRemoveItem}
          onClearAll={handleClearAll}
          isLoading={isProcessing}
        />
      </div>
    </div>
  )
}

export { ESIRepository }

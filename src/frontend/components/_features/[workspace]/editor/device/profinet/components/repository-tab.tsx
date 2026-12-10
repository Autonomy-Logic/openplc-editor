import { useOpenPLCStore } from '@root/frontend/store'
import type { GsdmlRepositoryItem } from '@root/middleware/shared/ports/gsdml-port'
import { useGsdml } from '@root/middleware/shared/providers/platform-context'
import { decodeXmlBytes } from '@root/middleware/shared/utils/ethercat/esi-zip-import'
import {
  type GsdmlImportOutcome,
  type GsdmlImportProgress,
  importGsdmlFiles,
  unsupportedModulesLine,
} from '@root/middleware/shared/utils/profinet/gsdml-import'
import { useCallback, useState } from 'react'

import { DescriptionDropzone, DropzoneIcon } from '../../description-import/dropzone'
import { ImportErrors } from '../../description-import/import-errors'
import { ESIParseProgress } from '../../ethercat/components/esi-parse-progress'
import { GsdmlRepositoryTable } from './gsdml-repository-table'
import { GsdmlImportSummary } from './import-summary'

type RepositoryTabProps = {
  repository: GsdmlRepositoryItem[]
  isLoadingRepository: boolean
  repositoryError: string | null
  onReloadRepository: () => Promise<void>
}

/** The Repository tab of a PROFINET bus: GSDML import, its result and the imported files. */
const RepositoryTab = ({
  repository,
  isLoadingRepository,
  repositoryError,
  onReloadRepository,
}: RepositoryTabProps) => {
  const gsdml = useGsdml()
  const addLog = useOpenPLCStore((s) => s.consoleActions.addLog)
  const [isSaving, setIsSaving] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [progress, setProgress] = useState<GsdmlImportProgress | null>(null)
  const [outcome, setOutcome] = useState<GsdmlImportOutcome | null>(null)
  const isProcessing = isLoadingRepository || isSaving

  const handleFiles = useCallback(
    async (files: FileList) => {
      if (!gsdml) return
      setIsSaving(true)
      const result = await importGsdmlFiles(
        gsdml,
        Array.from(files).map((file) => ({
          name: file.name,
          size: file.size,
          read: async () => decodeXmlBytes(new Uint8Array(await file.arrayBuffer())),
        })),
        setProgress,
      )
      for (const item of result.imported) {
        addLog({ level: 'info', message: `GSDML imported: ${item.filename} (${item.moduleCount} modules).` })
        const unsupported = unsupportedModulesLine(item)
        if (unsupported !== null) addLog({ level: 'warning', message: `GSDML ${unsupported}` })
      }
      for (const rejection of result.rejected) {
        addLog({ level: 'error', message: `GSDML not imported: ${rejection.filename}: ${rejection.error}` })
      }
      setProgress(null)
      setOutcome(result)
      await onReloadRepository()
      setIsSaving(false)
    },
    [gsdml, addLog, onReloadRepository],
  )

  const handleRemove = useCallback(
    async (itemId: string) => {
      if (!gsdml) return
      setIsSaving(true)
      const result = await gsdml.removeItem(itemId)
      setActionError(result.success ? null : result.error)
      await onReloadRepository()
      setIsSaving(false)
    },
    [gsdml, onReloadRepository],
  )

  const handleClearAll = useCallback(async () => {
    if (!gsdml) return
    setIsSaving(true)
    const result = await gsdml.clearRepository()
    setActionError(result.success ? null : result.error)
    setOutcome(null)
    await onReloadRepository()
    setIsSaving(false)
  }, [gsdml, onReloadRepository])

  const error = repositoryError ?? actionError

  return (
    <div className='flex flex-1 flex-col gap-4 overflow-hidden'>
      <div className='flex min-h-0 flex-1 flex-col rounded-lg border border-neutral-200 bg-white p-3 dark:border-neutral-800 dark:bg-neutral-900'>
        {error !== null && (
          <div className='mb-3 flex items-center justify-between rounded-md border border-red-200 bg-red-50 px-3 py-2 dark:border-red-800 dark:bg-red-900/20'>
            <p className='text-sm text-red-700 dark:text-red-300'>Failed to load repository: {error}</p>
            <button
              onClick={() => {
                setActionError(null)
                void onReloadRepository()
              }}
              className='text-xs text-red-600 hover:text-red-800 dark:text-red-400 dark:hover:text-red-300'
            >
              Retry
            </button>
          </div>
        )}

        <div className='flex min-h-0 flex-1 flex-col gap-4 overflow-auto'>
          <DescriptionDropzone
            label='Upload GSDML Files'
            accept='.xml,application/xml,text/xml'
            testIdPrefix='gsdml-import'
            ariaLabel='Upload GSDML files. Click or drag and drop.'
            isProcessing={isProcessing}
            onFiles={(files) => void handleFiles(files)}
          >
            {progress ? (
              <div className='w-full max-w-sm'>
                <ESIParseProgress
                  currentFile={progress.filename}
                  currentFileIndex={progress.index}
                  totalFiles={progress.total}
                  percentage={Math.round((progress.index / progress.total) * 100)}
                />
              </div>
            ) : (
              <div className='flex flex-col items-center gap-1'>
                <DropzoneIcon />
                <span className='text-sm text-neutral-600 dark:text-neutral-400'>
                  Drop GSDML files here or <span className='text-brand'>browse</span>
                </span>
                <span className='text-xs text-neutral-500 dark:text-neutral-400'>
                  Supports .xml GSDML files from the device vendor
                </span>
              </div>
            )}
          </DescriptionDropzone>

          {outcome !== null && (
            <>
              <GsdmlImportSummary outcome={outcome} onDismiss={() => setOutcome(null)} />
              <ImportErrors
                key={outcome.rejected.map((rejection) => rejection.filename).join('|')}
                errors={outcome.rejected}
                title={`${outcome.rejected.length} file(s) failed to parse`}
                testId='gsdml-import-errors'
                onDismiss={() => setOutcome({ ...outcome, rejected: [] })}
                defaultExpanded
              />
            </>
          )}

          <div className='flex min-h-48 flex-1 flex-col overflow-hidden'>
            <GsdmlRepositoryTable
              repository={repository}
              onRemoveItem={(itemId) => void handleRemove(itemId)}
              onClearAll={() => void handleClearAll()}
              isLoading={isProcessing}
            />
          </div>
        </div>
      </div>
    </div>
  )
}

export { RepositoryTab }

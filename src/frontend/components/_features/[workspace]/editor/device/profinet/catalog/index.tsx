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
import { useCallback, useEffect, useState } from 'react'

import { DescriptionDropzone, DropzoneIcon } from '../../description-import/dropzone'
import { ImportErrors } from '../../description-import/import-errors'
import { ESIParseProgress } from '../../ethercat/components/esi-parse-progress'
import { GsdmlCatalogTable } from './catalog-table'
import { GsdmlImportSummary } from './import-summary'

/**
 * The PROFINET device catalog: the GSDML files imported on this computer, the import action and its result.
 */
const ProfinetCatalogEditor = () => {
  const gsdml = useGsdml()
  const addLog = useOpenPLCStore((s) => s.consoleActions.addLog)
  const [items, setItems] = useState<GsdmlRepositoryItem[]>([])
  const [loadError, setLoadError] = useState<string | null>(null)
  const [isBusy, setIsBusy] = useState(false)
  const [progress, setProgress] = useState<GsdmlImportProgress | null>(null)
  const [outcome, setOutcome] = useState<GsdmlImportOutcome | null>(null)

  const reload = useCallback(async () => {
    if (!gsdml) return
    const result = await gsdml.loadRepository()
    if (result.success) {
      setItems(result.items)
      setLoadError(null)
    } else {
      setLoadError(result.error)
    }
  }, [gsdml])

  useEffect(() => {
    void reload()
  }, [reload])

  const handleFiles = useCallback(
    async (files: FileList) => {
      if (!gsdml) return
      setIsBusy(true)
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
      await reload()
      setIsBusy(false)
    },
    [gsdml, addLog, reload],
  )

  const handleRemove = useCallback(
    async (itemId: string) => {
      if (!gsdml) return
      setIsBusy(true)
      const result = await gsdml.removeItem(itemId)
      if (!result.success) setLoadError(result.error)
      await reload()
      setIsBusy(false)
    },
    [gsdml, reload],
  )

  const handleClear = useCallback(async () => {
    if (!gsdml) return
    setIsBusy(true)
    const result = await gsdml.clearRepository()
    if (!result.success) setLoadError(result.error)
    setOutcome(null)
    await reload()
    setIsBusy(false)
  }, [gsdml, reload])

  if (!gsdml) {
    return (
      <div className='flex h-full items-center justify-center text-sm text-neutral-500 dark:text-neutral-400'>
        The PROFINET device catalog is not available here.
      </div>
    )
  }

  return (
    <div data-testid='gsdml-catalog' className='flex min-h-0 flex-1 flex-col gap-4 overflow-auto p-4'>
      <div className='flex flex-col gap-1'>
        <h2 className='text-lg font-semibold text-neutral-1000 dark:text-neutral-100'>PROFINET Device Catalog</h2>
        <p className='text-sm text-neutral-600 dark:text-neutral-400'>
          GSDML files imported here are kept on this computer and are available in every project.
        </p>
      </div>

      <DescriptionDropzone
        label='Import GSDML file'
        accept='.xml,application/xml,text/xml'
        testIdPrefix='gsdml-import'
        ariaLabel='Import GSDML files. Click or drag and drop.'
        isProcessing={isBusy}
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

      {loadError !== null && (
        <div className='flex shrink-0 items-center justify-between rounded-md border border-red-200 bg-red-50 px-3 py-2 dark:border-red-800 dark:bg-red-900/20'>
          <p className='text-sm text-red-700 dark:text-red-300'>Failed to load the catalog: {loadError}</p>
          <button
            onClick={() => void reload()}
            className='text-xs text-red-600 hover:text-red-800 dark:text-red-400 dark:hover:text-red-300'
          >
            Retry
          </button>
        </div>
      )}

      {outcome !== null && (
        <>
          <GsdmlImportSummary outcome={outcome} onDismiss={() => setOutcome(null)} />
          <ImportErrors
            key={outcome.rejected.map((rejection) => rejection.filename).join('|')}
            errors={outcome.rejected}
            title={`${outcome.rejected.length} file(s) were not imported`}
            testId='gsdml-import-errors'
            onDismiss={() => setOutcome({ ...outcome, rejected: [] })}
            defaultExpanded
          />
        </>
      )}

      <div className='flex shrink-0 flex-col'>
        <GsdmlCatalogTable
          items={items}
          isBusy={isBusy}
          onRemove={(id) => void handleRemove(id)}
          onClearAll={() => void handleClear()}
        />
      </div>
    </div>
  )
}

export { ProfinetCatalogEditor }

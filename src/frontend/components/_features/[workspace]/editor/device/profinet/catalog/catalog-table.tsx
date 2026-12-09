import { ArrowIcon } from '@root/frontend/assets/icons/interface/Arrow'
import { cn } from '@root/frontend/utils/cn'
import type { GsdmlRepositoryItem } from '@root/middleware/shared/ports/gsdml-port'
import type { GsdmlCatalog, GsdmlUnsupportedProfile } from '@root/middleware/shared/ports/gsdml-types'
import { useGsdml } from '@root/middleware/shared/providers/platform-context'
import { groupGsdmlItems } from '@root/middleware/shared/utils/profinet/gsdml-import'
import { useEffect, useMemo, useState } from 'react'

type GsdmlCatalogTableProps = {
  items: GsdmlRepositoryItem[]
  isBusy: boolean
  onRemove: (itemId: string) => void
  onClearAll: () => void
}

const HEADER_CELL = 'px-2 py-2 text-left text-xs font-medium text-neutral-700 dark:text-neutral-300'

/** The imported GSDML files, the descriptions of one device together, each row expanding to its catalog. */
const GsdmlCatalogTable = ({ items, isBusy, onRemove, onClearAll }: GsdmlCatalogTableProps) => {
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const ordered = useMemo(() => groupGsdmlItems(items).flatMap((group) => group.items), [items])
  const deviceCount = useMemo(() => groupGsdmlItems(items).length, [items])

  if (items.length === 0) {
    return (
      <div
        data-testid='gsdml-catalog-empty'
        className='flex min-h-32 items-center justify-center rounded-lg border border-dashed border-neutral-300 p-8 dark:border-neutral-700'
      >
        <p className='text-sm text-neutral-500 dark:text-neutral-400'>
          No GSDML files imported. Import a file above to add its device to the catalog.
        </p>
      </div>
    )
  }

  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev)
      if (!next.delete(id)) next.add(id)
      return next
    })

  return (
    <div className='flex flex-col gap-2'>
      <div className='flex items-center justify-between'>
        <span data-testid='gsdml-catalog-count' className='text-xs font-medium text-neutral-700 dark:text-neutral-300'>
          Imported Files ({items.length}) - {deviceCount} device(s)
        </span>
        <button
          data-testid='gsdml-catalog-clear-all'
          onClick={onClearAll}
          disabled={isBusy}
          className='text-xs text-red-600 hover:text-red-700 disabled:cursor-not-allowed disabled:opacity-50 dark:text-red-400 dark:hover:text-red-300'
        >
          Clear All
        </button>
      </div>

      <div className='overflow-hidden rounded-lg border border-neutral-200 dark:border-neutral-800'>
        <table className='w-full table-fixed'>
          <thead className='bg-neutral-100 dark:bg-neutral-900'>
            <tr>
              <th className='w-8 px-2 py-2'></th>
              <th className={cn(HEADER_CELL, 'w-[28%]')}>Device</th>
              <th className={cn(HEADER_CELL, 'w-[32%]')}>File</th>
              <th className={cn(HEADER_CELL, 'w-[10%]')}>Schema</th>
              <th className={HEADER_CELL}>Contents</th>
              <th className='w-20 px-2 py-2 text-right text-xs font-medium text-neutral-700 dark:text-neutral-300'>
                Actions
              </th>
            </tr>
          </thead>
          <tbody>
            {ordered.map((item) => (
              <CatalogItemRows
                key={item.id}
                item={item}
                isExpanded={expanded.has(item.id)}
                isBusy={isBusy}
                onToggle={() => toggle(item.id)}
                onRemove={() => onRemove(item.id)}
              />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

type CatalogItemRowsProps = {
  item: GsdmlRepositoryItem
  isExpanded: boolean
  isBusy: boolean
  onToggle: () => void
  onRemove: () => void
}

const CatalogItemRows = ({ item, isExpanded, isBusy, onToggle, onRemove }: CatalogItemRowsProps) => (
  <>
    <tr
      data-testid='gsdml-catalog-row'
      data-filename={item.filename}
      className='border-b border-neutral-200 hover:bg-neutral-50 dark:border-neutral-800 dark:hover:bg-neutral-800/50'
    >
      <td className='px-2 py-2'>
        <button
          onClick={onToggle}
          aria-expanded={isExpanded}
          aria-label={`${isExpanded ? 'Collapse' : 'Expand'} ${item.filename}`}
          className='flex items-center justify-center'
        >
          <ArrowIcon
            direction='right'
            className={cn('h-4 w-4 stroke-brand-light transition-all', isExpanded && 'rotate-270 stroke-brand')}
          />
        </button>
      </td>
      <td className='px-2 py-2'>
        <span className='text-sm font-medium text-neutral-950 dark:text-neutral-100'>
          {item.vendorName || 'Unknown vendor'}
        </span>
        <span className='ml-1 font-mono text-xs text-neutral-500'>
          ({item.vendorId} / {item.deviceId})
        </span>
      </td>
      <td className='truncate px-2 py-2 text-sm text-neutral-700 dark:text-neutral-300' title={item.filename}>
        {item.filename}
      </td>
      <td className='px-2 py-2 text-sm text-neutral-700 dark:text-neutral-300'>{item.schemaVersion}</td>
      <td className='px-2 py-2 text-xs text-neutral-700 dark:text-neutral-300'>
        {item.deviceAccessPointCount} access point(s), {item.moduleCount} module(s)
        {item.unsupportedModuleCount > 0 && `, ${item.unsupportedModuleCount} not supported`}
      </td>
      <td className='px-2 py-2 text-right'>
        <button
          data-testid='gsdml-catalog-remove'
          onClick={onRemove}
          disabled={isBusy}
          className='text-xs text-red-600 hover:text-red-700 disabled:cursor-not-allowed disabled:opacity-50 dark:text-red-400 dark:hover:text-red-300'
        >
          Remove
        </button>
      </td>
    </tr>
    {isExpanded && (
      <tr className='border-b border-neutral-100 bg-neutral-50 dark:border-neutral-900 dark:bg-neutral-900/50'>
        <td></td>
        <td colSpan={5} className='px-2 py-2'>
          <CatalogDetails itemId={item.id} />
        </td>
      </tr>
    )}
  </>
)

type DetailRow = {
  key: string
  name: string
  orderNumber?: string
  identNumber: string
  unsupportedProfile: GsdmlUnsupportedProfile | null
}

type DetailSectionProps = {
  title: string
  testId: string
  rows: DetailRow[]
}

const DetailSection = ({ title, testId, rows }: DetailSectionProps) => {
  if (rows.length === 0) return null
  return (
    <div className='flex flex-col gap-1'>
      <span className='text-xs font-medium text-neutral-700 dark:text-neutral-300'>
        {title} ({rows.length})
      </span>
      <ul className='max-h-56 overflow-auto rounded border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-950'>
        {rows.map((row) => (
          <li
            key={row.key}
            data-testid={testId}
            data-name={row.name}
            aria-disabled={row.unsupportedProfile !== null}
            className={cn(
              'flex items-center gap-3 border-b border-neutral-100 px-2 py-1 last:border-b-0 dark:border-neutral-900',
              row.unsupportedProfile !== null && 'cursor-not-allowed opacity-50',
            )}
          >
            <span className='min-w-0 flex-1 truncate text-sm text-neutral-800 dark:text-neutral-200' title={row.name}>
              {row.name}
            </span>
            {row.unsupportedProfile !== null && (
              <span className='text-xs text-neutral-700 dark:text-neutral-300'>
                {row.unsupportedProfile}: not supported
              </span>
            )}
            {row.orderNumber !== undefined && row.orderNumber !== '' && (
              <span className='font-mono text-xs text-neutral-500 dark:text-neutral-400'>{row.orderNumber}</span>
            )}
            <span className='font-mono text-xs text-neutral-500 dark:text-neutral-400'>{row.identNumber}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** The device access points, modules, submodules and notices of one stored file, loaded when the row opens. */
const CatalogDetails = ({ itemId }: { itemId: string }) => {
  const gsdml = useGsdml()
  const [catalog, setCatalog] = useState<GsdmlCatalog | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void gsdml?.loadCatalog(itemId).then((result) => {
      if (cancelled) return
      if (result.success) setCatalog(result.catalog)
      else setError(result.error)
    })
    return () => {
      cancelled = true
    }
  }, [gsdml, itemId])

  if (error !== null) return <p className='text-xs text-red-600 dark:text-red-400'>{error}</p>
  if (catalog === null) return <p className='text-xs text-neutral-500 dark:text-neutral-400'>Loading...</p>

  return (
    <div data-testid='gsdml-catalog-details' className='flex flex-col gap-3'>
      <DetailSection
        title='Device access points'
        testId='gsdml-dap-row'
        rows={catalog.deviceAccessPoints.map((dap, index) => ({
          key: `${dap.id}-${index}`,
          name: dap.name || dap.id,
          orderNumber: dap.orderNumber,
          identNumber: dap.identNumber,
          unsupportedProfile: null,
        }))}
      />
      <DetailSection
        title='Modules'
        testId='gsdml-module-row'
        rows={catalog.modules.map((module, index) => ({
          key: `${module.id}-${index}`,
          name: module.name || module.id,
          orderNumber: module.orderNumber,
          identNumber: module.identNumber,
          unsupportedProfile: module.unsupportedProfile,
        }))}
      />
      <DetailSection
        title='Submodules'
        testId='gsdml-submodule-row'
        rows={catalog.submodules.map((submodule, index) => ({
          key: `${submodule.id}-${index}`,
          name: submodule.name || submodule.id,
          identNumber: submodule.identNumber,
          unsupportedProfile: submodule.unsupportedProfile,
        }))}
      />
      {catalog.notices.length > 0 && (
        <div className='flex flex-col gap-1'>
          <span className='text-xs font-medium text-neutral-700 dark:text-neutral-300'>
            Import log ({catalog.notices.length})
          </span>
          <ul
            data-testid='gsdml-notices'
            className='max-h-32 overflow-auto rounded border border-neutral-200 bg-white px-2 py-1 dark:border-neutral-800 dark:bg-neutral-950'
          >
            {catalog.notices.map((notice, index) => (
              <li key={index} className='py-0.5 text-xs text-neutral-600 dark:text-neutral-400'>
                {notice.message}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

export { GsdmlCatalogTable }

import type { GsdmlImportOutcome } from '@root/middleware/shared/utils/profinet/gsdml-import'

type GsdmlImportSummaryProps = {
  outcome: GsdmlImportOutcome
  onDismiss: () => void
}

/** What an import added: each device's identity and counts, the modules that cannot be used, and the duplicates. */
const GsdmlImportSummary = ({ outcome, onDismiss }: GsdmlImportSummaryProps) => {
  const withUnsupported = outcome.imported.filter((item) => item.unsupportedModuleCount > 0)
  if (outcome.imported.length === 0 && outcome.duplicates.length === 0) return null
  return (
    <div className='flex shrink-0 flex-col gap-2'>
      <div
        data-testid='gsdml-import-summary'
        className='flex max-h-40 items-start justify-between gap-3 overflow-auto rounded-md border border-neutral-200 bg-neutral-50 px-3 py-2 dark:border-neutral-800 dark:bg-neutral-900'
      >
        <div className='flex flex-col gap-1'>
          {outcome.imported.map((item) => (
            <p key={item.id} className='text-sm text-neutral-800 dark:text-neutral-200'>
              Imported <strong>{item.vendorName || item.filename}</strong>
              <span className='font-mono text-xs text-neutral-500 dark:text-neutral-400'>
                {' '}
                (vendor {item.vendorId}, device {item.deviceId})
              </span>
              : {item.moduleCount} module(s) recognised, {item.unsupportedModuleCount} unsupported item(s) logged.
            </p>
          ))}
          {outcome.duplicates.map((filename) => (
            <p key={filename} className='text-sm text-neutral-600 dark:text-neutral-400'>
              {filename} is already in the catalog.
            </p>
          ))}
        </div>
        <button
          onClick={onDismiss}
          className='text-xs text-neutral-500 hover:text-neutral-700 dark:text-neutral-400 dark:hover:text-neutral-200'
        >
          Dismiss
        </button>
      </div>

      {withUnsupported.length > 0 && (
        <div
          data-testid='gsdml-import-warning'
          className='max-h-32 overflow-auto rounded-md border border-yellow-200 bg-yellow-50 px-3 py-2 dark:border-yellow-800 dark:bg-yellow-900/20'
        >
          <p className='text-sm text-yellow-800 dark:text-yellow-300'>
            Some modules use a profile that is not supported. They were imported but cannot be used:
          </p>
          {withUnsupported.map((item) => (
            <p key={item.id} className='py-0.5 text-xs text-yellow-800 dark:text-yellow-300'>
              <strong>{item.filename}</strong>:{' '}
              {item.unsupportedModules.map((module) => `${module.name || module.id} (${module.profile})`).join(', ')}
              {item.unsupportedModuleCount > item.unsupportedModules.length &&
                ` and ${item.unsupportedModuleCount - item.unsupportedModules.length} more`}
            </p>
          ))}
        </div>
      )}
    </div>
  )
}

export { GsdmlImportSummary }

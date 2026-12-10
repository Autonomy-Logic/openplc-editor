import { useState } from 'react'

type ImportErrorsProps = {
  errors: ReadonlyArray<{ filename: string; error: string }>
  /** The collapsed line, such as `2 file(s) failed to parse`. */
  title: string
  testId: string
  onDismiss: () => void
  /** Show the list open from the start. */
  defaultExpanded?: boolean
}

/** A collapsible red panel listing the files an import did not add, each with its reason. */
const ImportErrors = ({ errors, title, testId, onDismiss, defaultExpanded = false }: ImportErrorsProps) => {
  const [expanded, setExpanded] = useState(defaultExpanded)
  if (errors.length === 0) return null
  return (
    <div
      data-testid={testId}
      className='shrink-0 rounded-md border border-red-200 bg-red-50 dark:border-red-800 dark:bg-red-900/20'
    >
      <div className='flex items-center justify-between px-3 py-2'>
        <button onClick={() => setExpanded((prev) => !prev)} className='flex items-center gap-2'>
          <svg className='h-4 w-4 text-red-500 dark:text-red-400' fill='none' viewBox='0 0 24 24' stroke='currentColor'>
            <path
              strokeLinecap='round'
              strokeLinejoin='round'
              strokeWidth={2}
              d='M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z'
            />
          </svg>
          <span className='text-sm text-red-700 dark:text-red-300'>{title}</span>
          <svg
            className={`h-3 w-3 text-red-500 transition-transform dark:text-red-400 ${expanded ? 'rotate-180' : ''}`}
            fill='none'
            viewBox='0 0 24 24'
            stroke='currentColor'
          >
            <path strokeLinecap='round' strokeLinejoin='round' strokeWidth={2} d='M19 9l-7 7-7-7' />
          </svg>
        </button>
        <button
          onClick={onDismiss}
          className='text-xs text-red-500 hover:text-red-700 dark:text-red-400 dark:hover:text-red-300'
        >
          Dismiss
        </button>
      </div>
      {expanded && (
        <div className='max-h-32 overflow-auto border-t border-red-200 px-3 py-2 dark:border-red-800'>
          {errors.map((error, index) => (
            <div key={`${error.filename}-${index}`} className='py-0.5 text-xs text-red-600 dark:text-red-400'>
              <strong>{error.filename || 'File'}</strong>: {error.error}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export { ImportErrors }

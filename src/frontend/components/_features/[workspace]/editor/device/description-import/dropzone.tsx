import { cn } from '@root/frontend/utils/cn'
import { type ReactNode, useCallback, useRef, useState } from 'react'

type DescriptionDropzoneProps = {
  /** The label above the zone. */
  label: string
  /** The `accept` of the file input. */
  accept: string
  /** Prefix of the test ids: `<prefix>-dropzone` and `<prefix>-input`. */
  testIdPrefix: string
  ariaLabel: string
  /** Blocks clicks and drops while files are being processed. */
  isProcessing: boolean
  onFiles: (files: FileList) => void
  /** What the zone shows; the caller swaps it for a progress display while processing. */
  children: ReactNode
}

/** A drop zone with a hidden multi-file input: click, keyboard or drag and drop hands the files to `onFiles`. */
const DescriptionDropzone = ({
  label,
  accept,
  testIdPrefix,
  ariaLabel,
  isProcessing,
  onFiles,
  children,
}: DescriptionDropzoneProps) => {
  const [isDragging, setIsDragging] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setIsDragging(true)
  }, [])

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setIsDragging(false)
  }, [])

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault()
      e.stopPropagation()
      setIsDragging(false)

      const files = e.dataTransfer.files
      if (files.length > 0) onFiles(files)
    },
    [onFiles],
  )

  const handleFileSelect = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = e.target.files
      if (files && files.length > 0) onFiles(files)
      e.target.value = ''
    },
    [onFiles],
  )

  const handleClick = useCallback(() => {
    fileInputRef.current?.click()
  }, [])

  return (
    <div className='flex flex-col gap-2'>
      <label className='text-xs font-medium text-neutral-950 dark:text-white'>{label}</label>

      <div
        data-testid={`${testIdPrefix}-dropzone`}
        role='button'
        tabIndex={isProcessing ? -1 : 0}
        onClick={handleClick}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            handleClick()
          }
        }}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        aria-label={ariaLabel}
        className={cn(
          'flex cursor-pointer flex-col items-center justify-center rounded-lg border-2 border-dashed p-6 transition-colors',
          isDragging
            ? 'bg-brand/10 dark:bg-brand/20 border-brand'
            : 'border-neutral-300 hover:border-brand hover:bg-neutral-50 dark:border-neutral-700 dark:hover:bg-neutral-800/50',
          isProcessing && 'pointer-events-none opacity-50',
        )}
      >
        <input
          data-testid={`${testIdPrefix}-input`}
          ref={fileInputRef}
          type='file'
          accept={accept}
          multiple
          onChange={handleFileSelect}
          className='hidden'
        />
        {children}
      </div>
    </div>
  )
}

/** The cloud-and-arrow icon of an idle drop zone. */
const DropzoneIcon = () => (
  <svg className='h-8 w-8 text-neutral-400 dark:text-neutral-500' fill='none' viewBox='0 0 24 24' stroke='currentColor'>
    <path
      strokeLinecap='round'
      strokeLinejoin='round'
      strokeWidth={1.5}
      d='M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12'
    />
  </svg>
)

export { DescriptionDropzone, DropzoneIcon }

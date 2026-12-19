import { useCallback, useRef, useState } from 'react'

import { ATTACHMENT_EXTENSIONS, MAX_ATTACHMENTS } from '../../../../services/ai-shell/attachments'

type AIChatInputProps = {
  onSend: (message: string, files: readonly File[]) => void
  onCancel: () => void
  isLoading: boolean
  disabled?: boolean
  disabledReason?: string
  /** Whether files can be attached to a message. */
  attachments?: boolean
}

const ACCEPTED_FILES = ATTACHMENT_EXTENSIONS.map((extension) => `.${extension}`).join(',')

const isAccepted = (file: File): boolean =>
  ATTACHMENT_EXTENSIONS.some((extension) => file.name.toLowerCase().endsWith(`.${extension}`))

/** A name for a pasted image, which the clipboard gives none or a generic one. */
function namedFile(file: File, taken: readonly File[]): File {
  if (file.name !== '' && file.name !== 'image.png') return file
  const extension = file.type === 'image/jpeg' ? 'jpg' : 'png'
  let name = `pasted-image.${extension}`
  for (let n = 2; taken.some((other) => other.name === name); n++) name = `pasted-image-${n}.${extension}`
  return new File([file], name, { type: file.type })
}

/**
 * Whether the clipboard holds text with a picture of it beside, as cells copied from a spreadsheet or text copied
 * from a word processor do: the text is then pasted as text and the picture is not attached.
 */
function isPictureOfText(clipboard: DataTransfer, files: readonly File[]): boolean {
  return clipboard.getData('text/plain') !== '' && files.every((file) => file.type.startsWith('image/'))
}

export const AIChatInput = ({
  onSend,
  onCancel,
  isLoading,
  disabled = false,
  disabledReason,
  attachments = false,
}: AIChatInputProps) => {
  const [input, setInput] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const [notice, setNotice] = useState<string | null>(null)
  const [isFocused, setIsFocused] = useState(false)
  const [isDragging, setIsDragging] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const canAttach = attachments && !disabled

  const addFiles = useCallback((added: readonly File[]) => {
    if (added.length === 0) return
    setFiles((current) => {
      const next = [...current]
      const skipped: string[] = []
      for (const file of added) {
        if (!isAccepted(file)) skipped.push(`${file.name || 'file'}: not a supported type`)
        else if (next.length >= MAX_ATTACHMENTS) skipped.push(`${file.name}: at most ${MAX_ATTACHMENTS} files`)
        else next.push(namedFile(file, next))
      }
      setNotice(skipped.length > 0 ? skipped.join('; ') : null)
      return next
    })
  }, [])

  const handleSubmit = useCallback(() => {
    const trimmed = input.trim()
    if ((!trimmed && files.length === 0) || isLoading || disabled) return
    onSend(trimmed, files)
    setInput('')
    setFiles([])
    setNotice(null)
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto'
    }
  }, [input, files, isLoading, disabled, onSend])

  const handlePaste = (e: React.ClipboardEvent) => {
    if (!canAttach) return
    const pasted = Array.from(e.clipboardData.files)
    if (pasted.length === 0) return
    if (isPictureOfText(e.clipboardData, pasted)) return
    e.preventDefault()
    addFiles(pasted)
  }

  const handleDrop = (e: React.DragEvent) => {
    if (!canAttach) return
    e.preventDefault()
    setIsDragging(false)
    addFiles(Array.from(e.dataTransfer.files))
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      handleSubmit()
    }
  }

  const handleTextareaInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setInput(e.target.value)
    const el = e.target
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`
  }

  const hasDraft = (input.trim().length > 0 || files.length > 0) && !disabled

  return (
    <div className='border-t border-neutral-100 px-3 pb-3 pt-2.5 dark:border-white/5'>
      <div
        onDragOver={(e) => {
          if (!canAttach) return
          e.preventDefault()
          setIsDragging(true)
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={handleDrop}
        className={`rounded-[10px] border px-2.5 pb-2 pt-2.5 transition-[box-shadow,border-color] duration-150 ${
          isFocused || isDragging
            ? 'border-[rgba(4,100,251,0.8)] bg-[#f6f8fb] shadow-[0_0_0_1px_rgba(4,100,251,0.8),0_0_0_4px_rgba(4,100,251,0.15)] dark:bg-[#111827]'
            : 'border-neutral-200 bg-[#f6f8fb] dark:border-[#1f2937] dark:bg-[#111827]'
        }`}
      >
        {files.length > 0 && (
          <ul className='mb-2 flex flex-wrap gap-1.5' aria-label='Attached files'>
            {files.map((file, index) => (
              <li
                key={`${file.name}-${index}`}
                className='flex max-w-full items-center gap-1 rounded-md border border-neutral-200 bg-white py-0.5 pl-2 pr-1 text-[11px] text-neutral-700 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200'
              >
                <span className='truncate'>{file.name}</span>
                <button
                  type='button'
                  title={`Remove ${file.name}`}
                  aria-label={`Remove ${file.name}`}
                  onClick={() => setFiles((current) => current.filter((_, at) => at !== index))}
                  className='grid h-4 w-4 shrink-0 cursor-pointer place-items-center rounded text-neutral-400 hover:bg-neutral-200/70 hover:text-neutral-700 dark:hover:bg-neutral-800 dark:hover:text-neutral-200'
                >
                  <svg width='8' height='8' viewBox='0 0 8 8' stroke='currentColor' strokeWidth='1.5' fill='none'>
                    <path d='M1 1l6 6M7 1L1 7' />
                  </svg>
                </button>
              </li>
            ))}
          </ul>
        )}
        {notice && <p className='mb-1.5 text-[11px] text-amber-600 dark:text-amber-400'>{notice}</p>}
        <textarea
          ref={textareaRef}
          value={input}
          onChange={handleTextareaInput}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          onFocus={() => setIsFocused(true)}
          onBlur={() => setIsFocused(false)}
          disabled={disabled}
          placeholder={
            disabled ? (disabledReason ?? 'AI is not available on this platform.') : 'Ask about your PLC code…'
          }
          rows={1}
          className='w-full resize-none border-none bg-transparent text-[13px] text-neutral-900 placeholder-neutral-400 outline-none dark:text-neutral-100 dark:placeholder-neutral-500'
        />
        <div className='mt-1.5 flex items-center gap-1.5'>
          <input
            ref={fileInputRef}
            type='file'
            multiple
            accept={ACCEPTED_FILES}
            aria-label='Attach files'
            className='hidden'
            onChange={(e) => {
              addFiles(Array.from(e.target.files ?? []))
              e.target.value = ''
            }}
          />
          <button
            type='button'
            title={`Attach files (${ATTACHMENT_EXTENSIONS.join(', ')})`}
            aria-label='Attach files'
            disabled={!canAttach}
            onClick={() => fileInputRef.current?.click()}
            className={`${canAttach ? 'grid cursor-pointer' : 'hidden'} h-6 w-6 place-items-center rounded text-neutral-400 transition-colors hover:bg-neutral-200/60 hover:text-neutral-700 dark:text-neutral-500 dark:hover:bg-neutral-800 dark:hover:text-neutral-200`}
          >
            <svg
              width='14'
              height='14'
              viewBox='0 0 24 24'
              fill='none'
              stroke='currentColor'
              strokeWidth='1.75'
              strokeLinecap='round'
              strokeLinejoin='round'
            >
              <path d='m21 12-8.5 8.5a6 6 0 0 1-8.5-8.5l9-9a4 4 0 0 1 5.7 5.7L9.5 18a2 2 0 0 1-2.8-2.8l8.5-8.5' />
            </svg>
          </button>
          {/* Hidden until shipped; kept in the tree but inert via disabled + tabIndex={-1} + aria-hidden. */}
          <button
            type='button'
            title='Mention file/variable'
            disabled
            aria-hidden='true'
            tabIndex={-1}
            className='hidden h-6 w-6 place-items-center rounded text-neutral-400 transition-colors hover:bg-neutral-200/60 hover:text-neutral-700 dark:text-neutral-500 dark:hover:bg-neutral-800 dark:hover:text-neutral-200'
          >
            <svg
              width='14'
              height='14'
              viewBox='0 0 24 24'
              fill='none'
              stroke='currentColor'
              strokeWidth='1.75'
              strokeLinecap='round'
              strokeLinejoin='round'
            >
              <circle cx='12' cy='12' r='4' />
              <path d='M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8' />
            </svg>
          </button>
          <span className='flex-1 text-center text-[10px] text-neutral-400 dark:text-neutral-500'>
            Shift+Enter for new line
          </span>
          {isLoading ? (
            <button
              type='button'
              onClick={onCancel}
              className='grid h-[26px] w-[26px] cursor-pointer place-items-center rounded-md bg-red-500 text-white transition-colors hover:bg-red-600'
              title='Stop generating'
            >
              <svg width='10' height='10' viewBox='0 0 10 10'>
                <rect width='10' height='10' rx='1' fill='currentColor' />
              </svg>
            </button>
          ) : (
            <button
              type='button'
              onClick={handleSubmit}
              disabled={!hasDraft}
              className={`grid h-[26px] w-[26px] place-items-center rounded-md transition-colors ${
                hasDraft
                  ? 'cursor-pointer bg-brand text-white hover:bg-brand-medium-dark'
                  : 'cursor-default border border-neutral-200 bg-neutral-100/60 text-neutral-400 dark:border-neutral-800 dark:bg-neutral-800/40 dark:text-neutral-500'
              }`}
              title='Send (Enter)'
            >
              <svg
                width='14'
                height='14'
                viewBox='0 0 24 24'
                fill='none'
                stroke='currentColor'
                strokeWidth='2'
                strokeLinecap='round'
                strokeLinejoin='round'
              >
                <path d='M12 19V5M6 11l6-6 6 6' />
              </svg>
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

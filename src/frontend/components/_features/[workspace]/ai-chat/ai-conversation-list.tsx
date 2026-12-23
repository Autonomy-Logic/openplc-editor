import * as Popover from '@radix-ui/react-popover'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'

import type { AgentConversationSummary, AgentHistoryStore } from '../../../../../middleware/shared/ports/agent-history'

type Props = {
  history: AgentHistoryStore
  /** Names the store's list in the query cache. */
  historyKey: string
  currentConversationId: string | null
  onSelect: (id: string) => void
  onNewChat: () => void
  /** A conversation left the history: one deleted, or all of them (`null`). */
  onRemoved?: (id: string | null) => void
}

/** The query key of a history store's conversation list. */
export const agentHistoryQueryKey = (historyKey: string) => ['agent-history', historyKey] as const

type Confirming = { kind: 'one'; conversation: AgentConversationSummary } | { kind: 'all' } | null

/** The conversation whose title is being edited in its row, and the title typed so far. */
type Renaming = { conversation: AgentConversationSummary; draft: string } | null

const TITLE_MAX_LENGTH = 200

function formatRelative(at: number): string {
  const diffMin = Math.floor((Date.now() - at) / 60_000)
  if (diffMin < 1) return 'just now'
  if (diffMin < 60) return `${diffMin}m ago`
  const diffH = Math.floor(diffMin / 60)
  if (diffH < 24) return `${diffH}h ago`
  const diffD = Math.floor(diffH / 24)
  if (diffD < 7) return `${diffD}d ago`
  return new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

const ICON_PROPS = {
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
} as const

export const AIConversationList = ({
  history,
  historyKey,
  currentConversationId,
  onSelect,
  onNewChat,
  onRemoved,
}: Props) => {
  const [open, setOpen] = useState(false)
  const [confirming, setConfirming] = useState<Confirming>(null)
  const [renaming, setRenaming] = useState<Renaming>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const queryClient = useQueryClient()
  const queryKey = agentHistoryQueryKey(historyKey)
  // Read on every open: a client store applies the plan's limits when its history is opened.
  const { data: conversations, isLoading } = useQuery({
    queryKey,
    // The conversation on screen is never removed by the limits.
    queryFn: () => history.list(currentConversationId ?? undefined),
    enabled: open,
  })

  const changeOpen = (next: boolean) => {
    setOpen(next)
    if (!next) {
      setConfirming(null)
      setRenaming(null)
      setFailure(null)
    }
  }

  const handleNewChat = () => {
    onNewChat()
    changeOpen(false)
  }

  const handleSelect = (id: string) => {
    onSelect(id)
    changeOpen(false)
  }

  /** Saves the title typed in the row being renamed; an empty or unchanged title renames nothing. */
  const saveRename = () => {
    if (!renaming) return
    setRenaming(null)
    const { conversation, draft } = renaming
    const trimmed = draft.trim().slice(0, TITLE_MAX_LENGTH)
    if (!trimmed || trimmed === conversation.title) return
    void history
      .rename(conversation.id, trimmed)
      .catch(() => setFailure('The conversation could not be renamed.'))
      .finally(() => void queryClient.invalidateQueries({ queryKey }))
  }

  const handleConfirm = async () => {
    const target = confirming
    if (!target) return
    setConfirming(null)
    try {
      if (target.kind === 'one') await history.remove(target.conversation.id)
      else await history.clear()
      setFailure(null)
      onRemoved?.(target.kind === 'one' ? target.conversation.id : null)
    } catch {
      setFailure(target.kind === 'one' ? 'The conversation could not be deleted.' : 'The history could not be cleared.')
    }
    await queryClient.invalidateQueries({ queryKey })
  }

  const hasConversations = !!conversations && conversations.length > 0

  return (
    <Popover.Root open={open} onOpenChange={changeOpen}>
      <Popover.Trigger
        aria-label='Conversation history'
        title='Conversation history'
        className='grid h-[26px] w-[26px] cursor-pointer place-items-center rounded text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-neutral-800 dark:text-neutral-400 dark:hover:bg-white/[0.06] dark:hover:text-white'
      >
        <svg width='15' height='15' strokeWidth='1.75' {...ICON_PROPS}>
          <path d='M3 6h18M3 12h18M3 18h12' />
        </svg>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          sideOffset={6}
          align='end'
          onEscapeKeyDown={(event) => {
            if (!renaming) return
            event.preventDefault()
            setRenaming(null)
          }}
          className='z-50 w-72 rounded-lg border border-neutral-200 bg-white p-2 shadow-lg dark:border-neutral-700 dark:bg-neutral-900'
        >
          {confirming ? (
            <div role='alertdialog' aria-label='Confirm' className='flex flex-col gap-2 p-1'>
              <p className='text-[12px] leading-[1.5] text-neutral-700 dark:text-neutral-200'>
                {confirming.kind === 'one'
                  ? `Delete "${confirming.conversation.title}"? This cannot be undone.`
                  : 'Clear the history of this project? Every conversation is deleted. This cannot be undone.'}
              </p>
              <div className='flex justify-end gap-1.5'>
                <button
                  type='button'
                  onClick={() => setConfirming(null)}
                  className='cursor-pointer rounded px-2 py-1 text-[12px] text-neutral-600 transition-colors hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-white/[0.06]'
                >
                  Cancel
                </button>
                <button
                  type='button'
                  onClick={() => void handleConfirm()}
                  className='cursor-pointer rounded bg-red-600 px-2 py-1 text-[12px] font-medium text-white transition-colors hover:bg-red-700'
                >
                  {confirming.kind === 'one' ? 'Delete' : 'Clear history'}
                </button>
              </div>
            </div>
          ) : (
            <>
              <button
                type='button'
                onClick={handleNewChat}
                className='flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] font-medium text-neutral-800 transition-colors hover:bg-neutral-100 dark:text-neutral-100 dark:hover:bg-white/[0.06]'
              >
                <svg width='13' height='13' strokeWidth='1.75' {...ICON_PROPS}>
                  <path d='M12 5v14M5 12h14' />
                </svg>
                New chat
              </button>

              <div className='my-1 border-t border-neutral-100 dark:border-white/5' />

              <div className='mb-1 flex items-center justify-between px-2'>
                <span className='text-[10px] font-semibold uppercase tracking-wider text-neutral-400 dark:text-neutral-500'>
                  Recent
                </span>
                {hasConversations && (
                  <button
                    type='button'
                    onClick={() => setConfirming({ kind: 'all' })}
                    className='cursor-pointer rounded px-1 text-[10px] text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-red-600 dark:text-neutral-400 dark:hover:bg-white/[0.06]'
                  >
                    Clear history
                  </button>
                )}
              </div>

              {failure && (
                <div role='alert' className='px-2 py-1 text-[11px] text-red-600 dark:text-red-400'>
                  {failure}
                </div>
              )}

              {isLoading ? (
                <div className='px-2 py-1.5 text-[11px] text-neutral-500 dark:text-neutral-400'>Loading…</div>
              ) : !hasConversations ? (
                <div className='px-2 py-1.5 text-[11px] text-neutral-500 dark:text-neutral-400'>
                  No conversations yet for this project.
                </div>
              ) : (
                <ul className='max-h-72 overflow-y-auto'>
                  {conversations.map((c) => {
                    const isActive = c.id === currentConversationId
                    if (renaming?.conversation.id === c.id) {
                      return (
                        <li key={c.id} className='px-1 py-1'>
                          <input
                            type='text'
                            aria-label='Conversation title'
                            value={renaming.draft}
                            maxLength={TITLE_MAX_LENGTH}
                            autoFocus
                            onFocus={(event) => event.currentTarget.select()}
                            onChange={(event) => setRenaming({ conversation: c, draft: event.target.value })}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter') {
                                event.preventDefault()
                                saveRename()
                              } else if (event.key === 'Escape') {
                                event.preventDefault()
                                setRenaming(null)
                              }
                            }}
                            onBlur={() => setRenaming(null)}
                            className='w-full rounded-md border border-brand bg-white px-2 py-1 text-[12px] font-medium text-neutral-800 outline-none dark:bg-neutral-950 dark:text-neutral-100'
                          />
                        </li>
                      )
                    }
                    return (
                      <li key={c.id} className='group relative'>
                        <button
                          type='button'
                          onClick={() => handleSelect(c.id)}
                          // The row's rename and delete controls overlay the right end; the title makes room for them.
                          className={`flex w-full cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors group-focus-within:pr-12 group-hover:pr-12 ${
                            isActive
                              ? 'bg-brand/10 dark:bg-brand/15 text-brand dark:text-brand-light'
                              : 'text-neutral-700 hover:bg-neutral-100 dark:text-neutral-200 dark:hover:bg-white/[0.06]'
                          }`}
                        >
                          <div className='min-w-0 flex-1'>
                            <div className='truncate text-[12px] font-medium leading-tight'>{c.title}</div>
                            <div className='mt-0.5 text-[10px] text-neutral-400 dark:text-neutral-500'>
                              {formatRelative(c.updatedAt)}
                            </div>
                          </div>
                        </button>
                        <div className='absolute right-1 top-1 flex gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100'>
                          <RowAction
                            title='Rename'
                            onClick={(e) => {
                              e.stopPropagation()
                              setFailure(null)
                              setRenaming({ conversation: c, draft: c.title })
                            }}
                          >
                            <svg width='11' height='11' strokeWidth='2' {...ICON_PROPS}>
                              <path d='M11 4H4v16h16v-7' />
                              <path d='M18.5 2.5a2.121 2.121 0 1 1 3 3L12 15l-4 1 1-4 9.5-9.5Z' />
                            </svg>
                          </RowAction>
                          <RowAction
                            title='Delete'
                            onClick={(e) => {
                              e.stopPropagation()
                              setConfirming({ kind: 'one', conversation: c })
                            }}
                          >
                            <svg width='11' height='11' strokeWidth='2' {...ICON_PROPS}>
                              <path d='M3 6h18M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2' />
                            </svg>
                          </RowAction>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
            </>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}

function RowAction({
  children,
  title,
  onClick,
}: {
  children: React.ReactNode
  title: string
  onClick: (e: React.MouseEvent) => void
}) {
  return (
    <button
      type='button'
      title={title}
      aria-label={title}
      onClick={onClick}
      className='grid h-5 w-5 cursor-pointer place-items-center rounded text-neutral-400 hover:bg-neutral-200 hover:text-neutral-700 dark:text-neutral-500 dark:hover:bg-white/[0.08] dark:hover:text-neutral-200'
    >
      {children}
    </button>
  )
}

import { useEffect, useMemo, useState } from 'react'

import { AgentShellSession, agentShellSession } from '../../../../../services/ai-shell/session'
import { useOpenPLCStore, useOpenPLCStoreApi } from '../../../../../store'
import type { AgentTextChange } from '../../../../../store/slices/ai-shell'
import { cn } from '../../../../../utils/cn'
import { FileDiffView } from '../diff-viewer/file-diff-view'

const BUTTON =
  'cursor-pointer rounded-md px-2 py-1 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50 transition-colors'
const ACCEPT = `${BUTTON} bg-brand text-white hover:bg-brand-medium-dark`
const REJECT = `${BUTTON} border border-neutral-300 text-neutral-700 hover:bg-neutral-100 dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800`

function hunkLabel(type: string, startLine: number, endLine: number): string {
  const lines = endLine <= startLine ? `line ${startLine}` : `lines ${startLine}–${endLine}`
  return `${type === 'removed' ? 'Removed near' : type === 'added' ? 'Added at' : 'Changed at'} ${lines}`
}

function FileReview({ change, busy, run }: { change: AgentTextChange; busy: boolean; run: Runner }) {
  const hunks = useMemo(() => AgentShellSession.hunks(change.live, change.agent), [change.live, change.agent])
  const isDark = document.documentElement.classList.contains('dark')
  const [view, setView] = useState<'diagram' | 'text'>('diagram')
  // An FBD line can name an element another change adds, so its changes are taken as one.
  const wholeFile = change.path.endsWith('.fbd')
  const diagram = view === 'diagram' ? change.diagram : undefined
  return (
    <div className='flex min-h-0 flex-1 flex-col'>
      <div className='flex shrink-0 flex-wrap items-center gap-2 border-b border-neutral-200 px-3 py-2 dark:border-neutral-800'>
        <p className='flex-1 truncate font-mono text-xs text-neutral-600 dark:text-neutral-400'>{change.path}</p>
        {change.diagram && (
          <div className='flex overflow-hidden rounded-md border border-neutral-300 text-xs dark:border-neutral-700'>
            {(['diagram', 'text'] as const).map((option) => (
              <button
                key={option}
                type='button'
                aria-pressed={view === option}
                className={cn(
                  'cursor-pointer px-2 py-1 capitalize text-neutral-700 dark:text-neutral-300',
                  view === option && 'bg-neutral-200 dark:bg-neutral-800',
                )}
                onClick={() => setView(option)}
              >
                {option}
              </button>
            ))}
          </div>
        )}
        {change.conflict && (
          <span className='rounded bg-yellow-500/10 px-2 py-0.5 text-xs text-yellow-600'>
            You changed this file after the agent wrote it
          </span>
        )}
        <button
          type='button'
          className={ACCEPT}
          disabled={busy || Boolean(change.conflict)}
          onClick={() => run((session) => session.acceptFile(change.path))}
        >
          Accept file
        </button>
        <button
          type='button'
          className={REJECT}
          disabled={busy}
          onClick={() => run((session) => session.rejectFile(change.path))}
        >
          Reject file
        </button>
      </div>
      <div className='flex shrink-0 flex-col gap-1 border-b border-neutral-200 px-3 py-2 dark:border-neutral-800'>
        {hunks.map((hunk, index) => (
          <div
            key={`${hunk.startLine}-${hunk.type}-${index}`}
            className='flex items-center gap-2 text-xs text-neutral-700 dark:text-neutral-300'
          >
            <span className='flex-1'>{hunkLabel(hunk.type, hunk.startLine, hunk.endLine)}</span>
            {wholeFile ? null : (
              <>
                <button
                  type='button'
                  className={ACCEPT}
                  disabled={busy || Boolean(change.conflict)}
                  onClick={() => run((session) => session.acceptHunk(change.path, index))}
                >
                  Accept
                </button>
                <button
                  type='button'
                  className={REJECT}
                  disabled={busy}
                  onClick={() => run((session) => session.rejectHunk(change.path, index))}
                >
                  Reject
                </button>
              </>
            )}
          </div>
        ))}
      </div>
      <div className='min-h-0 flex-1'>
        {diagram ? (
          <FileDiffView filePath={change.path} original={diagram.live} current={diagram.agent} isDark={isDark} />
        ) : (
          // The text form is not the saved file: shown as plain text, not routed to the diagram view.
          <FileDiffView
            filePath={change.diagram ? `${change.path}.txt` : change.path}
            original={change.live ?? ''}
            current={change.agent}
            isDark={isDark}
          />
        )}
      </div>
    </div>
  )
}

type Runner = (task: (session: AgentShellSession) => Promise<boolean>) => void

/** The review of the agent's pending changes: code as diffs, structure and configuration as a list. */
export function AgentReviewEditor() {
  const store = useOpenPLCStoreApi()
  const { running, textChanges, changeItems, failures, error } = useOpenPLCStore((s) => s.aiShell)
  const [selected, setSelected] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!textChanges.some((change) => change.path === selected)) setSelected(textChanges[0]?.path ?? null)
  }, [textChanges, selected])

  const run: Runner = (task) => {
    setBusy(true)
    task(agentShellSession(store))
      .catch((reason: unknown) => store.getState().aiShellActions.setError(String(reason)))
      .finally(() => setBusy(false))
  }

  const locked = busy || running
  const selectedChange = textChanges.find((change) => change.path === selected)
  const empty = textChanges.length === 0 && changeItems.length === 0

  return (
    <div className='flex h-full w-full flex-col p-2'>
      <div className='flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border-2 border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-950'>
        <div className='flex shrink-0 items-center gap-2 border-b border-neutral-200 px-3 py-2 dark:border-neutral-800'>
          <p className='flex-1 text-sm font-medium text-neutral-850 dark:text-neutral-200'>
            Agent changes{running ? ' (the agent is working…)' : ''}
          </p>
          <button
            type='button'
            className={ACCEPT}
            disabled={locked || empty}
            onClick={() => run((session) => session.acceptAll())}
          >
            Accept all
          </button>
          <button
            type='button'
            className={REJECT}
            disabled={locked || empty}
            onClick={() => run((session) => session.rejectAll())}
          >
            Reject all
          </button>
        </div>
        {error && <p className='shrink-0 bg-red-500/10 px-3 py-1 text-xs text-red-600'>{error}</p>}
        {failures.map((failure) => (
          <p key={failure} className='shrink-0 bg-yellow-500/10 px-3 py-1 text-xs text-yellow-700'>
            No longer applies: {failure}
          </p>
        ))}
        {empty && <p className='p-4 text-xs text-neutral-500 dark:text-neutral-400'>No changes waiting for review.</p>}
        {changeItems.length > 0 && (
          <ul className='flex shrink-0 flex-col gap-1 border-b border-neutral-200 px-3 py-2 dark:border-neutral-800'>
            {changeItems.map((item, index) => (
              <li key={item.id} className='flex items-center gap-2 text-xs text-neutral-700 dark:text-neutral-300'>
                <span className='flex-1'>{item.summary}</span>
                <button
                  type='button'
                  className={ACCEPT}
                  disabled={locked || index > 0}
                  title={index > 0 ? 'Changes are accepted in the order the agent made them' : undefined}
                  onClick={() => run((session) => session.acceptItem(item.id))}
                >
                  Accept
                </button>
                <button
                  type='button'
                  className={REJECT}
                  disabled={locked}
                  onClick={() => run((session) => session.rejectItem(item.id))}
                >
                  Reject
                </button>
              </li>
            ))}
          </ul>
        )}
        {textChanges.length > 0 && (
          <div className='flex min-h-0 flex-1'>
            <ul className='w-56 shrink-0 overflow-y-auto border-r border-neutral-200 py-1 dark:border-neutral-800'>
              {textChanges.map((change) => (
                <li key={change.path}>
                  <button
                    type='button'
                    onClick={() => setSelected(change.path)}
                    className={cn(
                      'w-full cursor-pointer truncate px-3 py-1 text-left font-mono text-xs text-neutral-700 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-900',
                      change.path === selected && 'bg-neutral-100 dark:bg-neutral-900',
                    )}
                  >
                    {change.conflict ? '! ' : ''}
                    {change.path}
                  </button>
                </li>
              ))}
            </ul>
            {selectedChange && <FileReview change={selectedChange} busy={locked} run={run} />}
          </div>
        )}
      </div>
    </div>
  )
}

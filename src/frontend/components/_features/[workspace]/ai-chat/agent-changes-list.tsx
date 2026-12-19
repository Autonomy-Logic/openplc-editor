import { openAgentChange } from '../../../../services/ai-shell/session'
import { pouOfPath } from '../../../../services/pou-diff/pou-diff'
import { useOpenPLCStore, useOpenPLCStoreApi } from '../../../../store'
import type { AgentTextChange } from '../../../../store/slices/ai-shell'
import { ACCEPT_BUTTON, REJECT_BUTTON, ReviewWorking, useReviewRunner } from '../editor/agent-review/pou-review'

/** Lines the agent added and removed in a file, counted line by line. */
function lineCounts(change: AgentTextChange): { added: number; removed: number } {
  const before = new Map<string, number>()
  for (const line of (change.live ?? '').split('\n')) before.set(line, (before.get(line) ?? 0) + 1)
  let added = 0
  for (const line of change.agent.split('\n')) {
    const left = before.get(line) ?? 0
    if (left > 0) before.set(line, left - 1)
    else added += 1
  }
  let removed = 0
  for (const left of before.values()) removed += left
  return { added, removed }
}

/**
 * The agent's pending changes, in the chat: every changed file, and every structure or configuration change. A POU
 * opens in its editor with the changes drawn in place; any other file opens as a text diff.
 */
export function AgentChangesList() {
  const store = useOpenPLCStoreApi()
  const { textChanges, changeItems, failures, error, running } = useOpenPLCStore((state) => state.aiShell)
  const { busy, reviewing, run } = useReviewRunner(store)
  if (textChanges.length === 0 && changeItems.length === 0 && failures.length === 0) return null
  const total = textChanges.length + changeItems.length

  return (
    <section
      aria-label='Agent changes'
      className='flex max-h-[45%] shrink-0 flex-col border-t border-neutral-100 bg-white dark:border-white/5 dark:bg-neutral-950'
    >
      <header className='flex shrink-0 items-center gap-2 px-3.5 py-2'>
        <p className='flex-1 text-[12px] font-medium text-neutral-800 dark:text-neutral-200'>
          {total} {total === 1 ? 'change' : 'changes'} to review{running ? ' (the agent is working…)' : ''}
        </p>
        {reviewing === 'all' ? (
          <ReviewWorking label='Applying changes…' />
        ) : (
          <>
            <button
              type='button'
              className={REJECT_BUTTON}
              disabled={busy || total === 0}
              onClick={() => run((session) => session.rejectAll(), 'all')}
            >
              Reject all
            </button>
            <button
              type='button'
              className={ACCEPT_BUTTON}
              disabled={busy || total === 0}
              onClick={() => run((session) => session.acceptAll(), 'all')}
            >
              Accept all
            </button>
          </>
        )}
      </header>
      {error && <p className='shrink-0 bg-red-500/10 px-3.5 py-1 text-[11px] text-red-600'>{error}</p>}
      {failures.length > 0 && (
        <div className='flex shrink-0 items-start gap-2 bg-yellow-500/10 px-3.5 py-1 text-[11px] text-yellow-700'>
          <div className='min-w-0 flex-1'>
            {failures.map((failure) => (
              <p key={failure}>No longer applies: {failure}</p>
            ))}
          </div>
          <button
            type='button'
            aria-label='Dismiss the changes that no longer apply'
            className={REJECT_BUTTON}
            disabled={busy}
            onClick={() => run((session) => session.dismissFailures())}
          >
            Dismiss
          </button>
        </div>
      )}
      <ul className='min-h-0 flex-1 overflow-y-auto pb-1.5'>
        {changeItems.map((item, index) => (
          <li
            key={item.id}
            className='flex items-center gap-2 px-3.5 py-1 text-[12px] text-neutral-700 dark:text-neutral-300'
          >
            <span className='min-w-0 flex-1 truncate' title={item.summary}>
              {item.summary}
            </span>
            {reviewing === `item:${item.id}` ? (
              <ReviewWorking />
            ) : (
              <>
                <button
                  type='button'
                  className={REJECT_BUTTON}
                  disabled={busy}
                  onClick={() => run((session) => session.rejectItem(item.id), `item:${item.id}`)}
                >
                  Reject
                </button>
                <button
                  type='button'
                  className={ACCEPT_BUTTON}
                  disabled={busy || index > 0}
                  title='Changes are accepted in the order the agent made them'
                  onClick={() => run((session) => session.acceptItem(item.id), `item:${item.id}`)}
                >
                  Accept
                </button>
              </>
            )}
          </li>
        ))}
        {textChanges.map((change) => {
          const { added, removed } = lineCounts(change)
          const name = change.path.split('/').pop() ?? change.path
          return (
            <li key={change.path} className='group flex items-center gap-2 px-3.5 py-0.5'>
              <button
                type='button'
                title={
                  pouOfPath(change.path) === undefined
                    ? `${change.path}: open the text diff`
                    : `${change.path}: open with its changes`
                }
                className='flex min-w-0 flex-1 cursor-pointer items-baseline gap-2 rounded px-1 py-1 text-left hover:bg-neutral-100 dark:hover:bg-white/[0.06]'
                onClick={() => openAgentChange(store, change.path)}
              >
                <span className='truncate font-mono text-[12px] text-neutral-800 dark:text-neutral-200'>
                  {change.conflict ? '! ' : ''}
                  {name}
                </span>
                <span className='truncate text-[11px] text-neutral-400 dark:text-neutral-500'>
                  {change.path.slice(0, Math.max(0, change.path.length - name.length - 1))}
                </span>
                <span className='ml-auto shrink-0 font-mono text-[11px]'>
                  {change.live === undefined && <span className='mr-1.5 text-green-600'>new</span>}
                  <span className='text-green-600'>+{added}</span> <span className='text-red-500'>−{removed}</span>
                </span>
              </button>
              {change.command ? (
                <span
                  className='max-w-[45%] shrink-0 truncate text-[11px] text-neutral-500 dark:text-neutral-400'
                  title={`Preview: accept or reject '${change.command.summary}'`}
                >
                  from: {change.command.summary}
                </span>
              ) : reviewing === `file:${change.path}` ? (
                <ReviewWorking />
              ) : (
                <>
                  <button
                    type='button'
                    aria-label={`Reject ${change.path}`}
                    className={REJECT_BUTTON}
                    disabled={busy}
                    onClick={() => run((session) => session.rejectFile(change.path), `file:${change.path}`)}
                  >
                    Reject
                  </button>
                  <button
                    type='button'
                    aria-label={`Accept ${change.path}`}
                    className={ACCEPT_BUTTON}
                    disabled={busy || Boolean(change.conflict)}
                    onClick={() => run((session) => session.acceptFile(change.path), `file:${change.path}`)}
                  >
                    Accept
                  </button>
                </>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

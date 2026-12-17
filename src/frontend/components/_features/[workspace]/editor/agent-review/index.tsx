import { pouOfPath } from '../../../../../services/ai-shell/pou-review'
import { useOpenPLCStore, useOpenPLCStoreApi } from '../../../../../store'
import { FileDiffView } from '../diff-viewer/file-diff-view'
import { GraphicalEditor } from '../graphical'
import { MonacoEditor } from '../monaco'
import { ACCEPT_BUTTON, AgentPouReviewBar, AgentPouReviewBoundary, REJECT_BUTTON, useReviewRunner } from './pou-review'

const GRAPHICAL = ['ld', 'fbd', 'sfc'] as const
const TEXTUAL = ['il', 'st', 'python', 'cpp'] as const

/** A POU the agent created, drawn by the editor of its language against the agent's version of the project. */
function NewPouReview({ name }: { name: string }) {
  return (
    <AgentPouReviewBoundary name={name}>
      {(review) => {
        if (!review) return null
        const graphical = GRAPHICAL.find((language) => language === review.language)
        const textual = TEXTUAL.find((language) => language === review.language)
        return (
          <div className='flex h-full min-h-0 flex-col'>
            <AgentPouReviewBar />
            <div className='min-h-0 flex-1'>
              {graphical ? (
                <GraphicalEditor name={name} language={graphical} />
              ) : textual ? (
                <MonacoEditor name={name} language={textual} path={`/data/pous/agent-review/${name}`} />
              ) : null}
            </div>
          </div>
        )
      }}
    </AgentPouReviewBoundary>
  )
}

/**
 * The review tab: one changed file that has no editor to show its changes in place, as a text diff; a POU the agent
 * created is drawn by its editor. The list of changes lives in the chat panel.
 */
export function AgentReviewEditor() {
  const store = useOpenPLCStoreApi()
  const { textChanges, selectedPath, error } = useOpenPLCStore((state) => state.aiShell)
  const pous = useOpenPLCStore((state) => state.project.data.pous)
  const { busy, run } = useReviewRunner(store)
  const change = textChanges.find((candidate) => candidate.path === selectedPath) ?? textChanges[0]
  const isDark = document.documentElement.classList.contains('dark')

  if (!change) {
    return <p className='p-4 text-xs text-neutral-500 dark:text-neutral-400'>No changes waiting for review.</p>
  }
  const pouName = pouOfPath(change.path)
  const isNewPou = pouName !== undefined && !pous.some((pou) => pou.name === pouName)

  return (
    <div className='flex h-full w-full flex-col p-2'>
      <div className='flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border-2 border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-950'>
        {isNewPou && pouName !== undefined ? (
          <NewPouReview name={pouName} />
        ) : (
          <>
            <div className='flex shrink-0 flex-wrap items-center gap-2 border-b border-neutral-200 px-3 py-2 dark:border-neutral-800'>
              <p className='flex-1 truncate font-mono text-xs text-neutral-600 dark:text-neutral-400'>{change.path}</p>
              {change.conflict && (
                <span className='rounded bg-yellow-500/10 px-2 py-0.5 text-xs text-yellow-600'>
                  You changed this file after the agent wrote it
                </span>
              )}
              <button
                type='button'
                className={ACCEPT_BUTTON}
                disabled={busy || Boolean(change.conflict)}
                onClick={() => run((session) => session.acceptFile(change.path))}
              >
                Accept file
              </button>
              <button
                type='button'
                className={REJECT_BUTTON}
                disabled={busy}
                onClick={() => run((session) => session.rejectFile(change.path))}
              >
                Reject file
              </button>
            </div>
            {error && <p className='shrink-0 bg-red-500/10 px-3 py-1 text-xs text-red-600'>{error}</p>}
            <div className='min-h-0 flex-1'>
              {/* A diagram file is shown in its text form here, not routed to the diagram view. */}
              <FileDiffView
                filePath={change.diagram ? `${change.path}.txt` : change.path}
                original={change.live ?? ''}
                current={change.agent}
                isDark={isDark}
              />
            </div>
          </>
        )}
      </div>
    </div>
  )
}

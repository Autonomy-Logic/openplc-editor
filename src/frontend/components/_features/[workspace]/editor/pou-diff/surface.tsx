import type { PouDiff } from '../../../../../services/pou-diff/pou-diff'
import { VariablesEditor } from '../../../../_organisms/variables-editor'
import { GraphicalEditor } from '../graphical'
import { MonacoEditor } from '../monaco'

const GRAPHICAL = ['ld', 'fbd', 'sfc'] as const
const TEXTUAL = ['il', 'st', 'python', 'cpp'] as const

/**
 * The POU of the diff this is drawn under, by the editor of its language: its declarations as text when they changed,
 * and its body below them.
 */
export function PouDiffSurface({ diff }: { diff: PouDiff }) {
  const graphical = GRAPHICAL.find((language) => language === diff.language)
  const textual = TEXTUAL.find((language) => language === diff.language)
  return (
    <div className='flex h-full min-h-0 w-full flex-col gap-2'>
      {diff.variablesText.before !== diff.variablesText.after && (
        <div className='h-1/4 max-h-64 min-h-28 shrink-0'>
          <VariablesEditor name={diff.pouName} />
        </div>
      )}
      <div className='min-h-0 flex-1'>
        {graphical ? (
          <GraphicalEditor name={diff.pouName} language={graphical} />
        ) : textual ? (
          <MonacoEditor name={diff.pouName} language={textual} path={`/data/pous/diff/${diff.pouName}`} />
        ) : null}
      </div>
    </div>
  )
}

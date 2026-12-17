import { useOpenPLCStore } from '../../../../../store'
import { TextDiffView } from '../diff-viewer/text-diff-view'
import { usePouDiff } from './context'

/** The variable declarations of the POU under a diff, as text, with what changed in them marked. */
export function VariablesDiff() {
  const context = usePouDiff()
  const isDark = useOpenPLCStore((state) => state.workspace.systemConfigs.shouldUseDarkMode)
  if (!context) return null
  const { before, after } = context.diff.variablesText
  return (
    <section
      aria-label='Changed variables'
      className='flex h-full min-h-0 w-full flex-col overflow-hidden rounded-md border border-neutral-200 dark:border-neutral-800'
    >
      <p className='shrink-0 border-b border-neutral-200 px-3 py-1 text-xs font-medium text-neutral-700 dark:border-neutral-800 dark:text-neutral-300'>
        Variables
      </p>
      <div className='min-h-0 flex-1'>
        <TextDiffView original={before} modified={after} language='st' isDark={isDark} foldUnchanged />
      </div>
    </section>
  )
}

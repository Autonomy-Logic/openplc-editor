/**
 * FileDiffView — single entry point for rendering a before/after diff of one
 * project file. Routes graphical POUs (.ld/.fbd) to the POU's own editor
 * and everything else to Monaco's DiffEditor. Shared by the history page and
 * the source-control diff tab so both surfaces render diffs identically.
 */

import { PouFileDiffView } from '../pou-diff'
import { TextDiffView } from './text-diff-view'

/** True for a Ladder or FBD POU file. */
export function isGraphicalFile(path: string): boolean {
  const ext = path.split('.').pop()?.toLowerCase()
  return ext === 'ld' || ext === 'fbd'
}

/** Map a file path to the Monaco language id used for syntax highlighting. */
export function getLanguageFromPath(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase()
  switch (ext) {
    case 'json':
      return 'json'
    case 'st':
    case 'il':
    case 'sfc':
      return 'st'
    case 'py':
      return 'python'
    case 'c':
      return 'c'
    case 'cpp':
      return 'cpp'
    default:
      return 'plaintext'
  }
}

/**
 * For graphical files (.ld/.fbd) shown in the textual diff, the embedded JSON
 * flow blob is noise — collapse it to a placeholder so the textual diff stays
 * focused on the variable declarations. Non-graphical files pass through
 * untouched. (Graphical files normally route to the POU's own editor, but this
 * keeps the helper safe if it is ever used on the textual side.)
 */
export function formatContentForDisplay(path: string, content: string): string {
  const ext = path.split('.').pop()?.toLowerCase()
  if (ext !== 'ld' && ext !== 'fbd') return content

  const endMatch = content.match(/\b(END_PROGRAM|END_FUNCTION_BLOCK|END_FUNCTION)\b/i)
  if (!endMatch || endMatch.index === undefined) return content

  const endKeyword = endMatch[0]
  const beforeEnd = content.slice(0, endMatch.index)

  const endVarIdx = beforeEnd.lastIndexOf('END_VAR')
  if (endVarIdx === -1) return content

  const declaration = beforeEnd.slice(0, endVarIdx + 'END_VAR'.length)
  return `${declaration}\n\n(* ${ext.toUpperCase()} graphical data omitted *)\n\n${endKeyword}`
}

type FileDiffViewProps = {
  filePath: string
  /** Original (e.g. HEAD / previous-commit) content. Empty string for added files. */
  original: string
  /** Current (e.g. working-tree / commit) content. Empty string for deleted files. */
  current: string
  isDark: boolean
}

export function FileDiffView({ filePath, original, current, isDark }: FileDiffViewProps) {
  if (isGraphicalFile(filePath)) {
    return <PouFileDiffView filePath={filePath} original={original} current={current} />
  }

  return (
    <TextDiffView
      original={formatContentForDisplay(filePath, original)}
      modified={formatContentForDisplay(filePath, current)}
      language={getLanguageFromPath(filePath)}
      isDark={isDark}
    />
  )
}

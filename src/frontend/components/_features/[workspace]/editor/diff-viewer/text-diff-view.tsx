import { DiffEditor } from '@monaco-editor/react'

import { ensureOpenplcThemes } from '../monaco/theme-utils'
import { useDiffEditorTeardown, useDiffModelPaths } from './use-diff-editor-teardown'

type TextDiffViewProps = {
  original: string
  modified: string
  /** Monaco language id used for syntax highlighting. */
  language: string
  isDark: boolean
  /** Folds the lines that did not change, for a view too small to show the whole text. */
  foldUnchanged?: boolean
}

/** A read-only before/after diff of two texts. */
export function TextDiffView({ original, modified, language, isDark, foldUnchanged = false }: TextDiffViewProps) {
  const editorRef = useDiffEditorTeardown()
  const modelPaths = useDiffModelPaths()

  return (
    <DiffEditor
      original={original}
      modified={modified}
      language={language}
      // `setTheme` is global to every Monaco on the page, so a built-in theme here
      // replaced the app's for the POU editor too and left its ST highlighting dead
      // until the user toggled dark mode.
      theme={isDark ? 'openplc-dark' : 'openplc-light'}
      beforeMount={ensureOpenplcThemes}
      originalModelPath={modelPaths.original}
      modifiedModelPath={modelPaths.modified}
      keepCurrentOriginalModel
      keepCurrentModifiedModel
      onMount={(editor) => {
        editorRef.current = editor
      }}
      options={{
        readOnly: true,
        minimap: { enabled: false },
        fontSize: 12,
        scrollBeyondLastLine: false,
        domReadOnly: true,
        renderSideBySide: true,
        originalEditable: false,
        hideUnchangedRegions: { enabled: foldUnchanged, contextLineCount: 2, minimumLineCount: 2 },
      }}
    />
  )
}

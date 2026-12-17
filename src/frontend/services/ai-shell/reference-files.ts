import type { SystemLibrary, SystemLibraryPou } from '../../../middleware/shared/ports/library-types'
import type { OpenPLCStore } from '../../store'

/** Read-only folders: library signatures and the current board's vendor package definitions. */
export const LIBRARIES_ROOT = '/libraries'
export const PACKAGES_ROOT = '/packages'
export const READ_ONLY_ROOTS = [LIBRARIES_ROOT, PACKAGES_ROOT] as const

const KEYWORDS: Record<string, [string, string]> = {
  function: ['FUNCTION', 'END_FUNCTION'],
  'function-block': ['FUNCTION_BLOCK', 'END_FUNCTION_BLOCK'],
  program: ['PROGRAM', 'END_PROGRAM'],
}

const SECTION: Record<string, string> = {
  input: 'VAR_INPUT',
  output: 'VAR_OUTPUT',
  inOut: 'VAR_IN_OUT',
  local: 'VAR',
}

/** The declaration of a library POU, without its body. */
export function librarySignature(pou: SystemLibraryPou): string {
  const [open, close] = KEYWORDS[pou.type] ?? ['FUNCTION_BLOCK', 'END_FUNCTION_BLOCK']
  const lines: string[] = []
  if (pou.documentation.trim()) lines.push(`(* ${pou.documentation.trim().replace(/\*\)/g, '* )')} *)`)
  const returned = pou.variables.find((v) => v.class === 'output' && v.name === 'OUT' && pou.type === 'function')
  lines.push(
    pou.type === 'function' && returned ? `${open} ${pou.name} : ${returned.type.value}` : `${open} ${pou.name}`,
  )
  for (const [variableClass, keyword] of Object.entries(SECTION)) {
    const variables = pou.variables.filter((v) => v.class === variableClass && v !== returned)
    if (variables.length === 0) continue
    lines.push(`  ${keyword}`)
    for (const variable of variables) lines.push(`    ${variable.name} : ${variable.type.value};`)
    lines.push('  END_VAR')
  }
  lines.push(close, '')
  return lines.join('\n')
}

const isEnabled = (library: SystemLibrary, store: OpenPLCStore): boolean => {
  const state = store.getState()
  return (
    state.bundledLibraryNames.includes(library.name) ||
    (state.project.data.libraries ?? []).some((ref) => ref.name === library.name)
  )
}

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`

/** Absolute path → content of every read-only reference file for the project in `store`. */
export function referenceFiles(store: OpenPLCStore): Map<string, string> {
  const files = new Map<string, string>()
  const state = store.getState()
  const enabled: string[] = []
  for (const library of state.libraries.system) {
    if (!isEnabled(library, store)) continue
    enabled.push(library.name)
    for (const pou of library.pous) files.set(`${LIBRARIES_ROOT}/${library.name}/${pou.name}.st`, librarySignature(pou))
  }
  const missing = (state.project.data.libraries ?? [])
    .filter((ref) => !state.libraries.system.some((library) => library.name === ref.name))
    .map((ref) => ref.name)
  files.set(
    `${LIBRARIES_ROOT}/README`,
    [
      'Libraries the project can use (read-only signatures).',
      `Enabled: ${enabled.join(', ') || 'none'}`,
      `Referenced but not installed: ${missing.join(', ') || 'none'}`,
      '',
    ].join('\n'),
  )

  const board = state.deviceDefinitions.configuration.deviceBoard
  const vpp = state.deviceAvailableOptions.availableBoards.get(board)?.vpp
  if (vpp) {
    const root = `${PACKAGES_ROOT}/${vpp.packageId}`
    const { screens, moduleSystem, ...metadata } = vpp
    files.set(`${root}/package.json`, json(metadata))
    for (const [name, screen] of Object.entries(screens)) files.set(`${root}/screens/${name}.json`, json(screen))
    if (moduleSystem) files.set(`${root}/modules.json`, json(moduleSystem))
  }
  return files
}

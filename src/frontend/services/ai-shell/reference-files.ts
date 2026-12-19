import type { SystemLibrary, SystemLibraryPou } from '../../../middleware/shared/ports/library-types'
import type { OpenPLCStore } from '../../store'
import { libraryStatus } from './commands/library-commands'
import { SKILLS_ROOT } from './skills'

/** Read-only folders: library signatures and the current board's vendor package definitions. */
export const LIBRARIES_ROOT = '/libraries'
export const PACKAGES_ROOT = '/packages'
/** Read-only folder of facts about this editor build: commands, text forms, schemas. */
export const REFERENCE_ROOT = '/reference'
export const READ_ONLY_ROOTS = [LIBRARIES_ROOT, PACKAGES_ROOT, REFERENCE_ROOT, SKILLS_ROOT] as const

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

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`

const isSafeName = (name: string): boolean => name !== '' && !/[\\/]|^\.\.?$/.test(name)

/** The structures and enumerations a library declares, as IEC type declarations. */
export function libraryTypesText(library: SystemLibrary): string {
  const blocks: string[] = []
  for (const struct of library.structs ?? []) {
    blocks.push(
      [
        `TYPE ${struct.name} :`,
        '  STRUCT',
        ...struct.fields.map((field) => `    ${field.name} : ${field.type.value};`),
        '  END_STRUCT',
        'END_TYPE',
      ].join('\n'),
    )
  }
  for (const enumeration of library.enums ?? []) {
    const members = enumeration.members.map((member) => `${member.name} := ${member.value}`).join(', ')
    blocks.push(`TYPE ${enumeration.name} : (${members});\nEND_TYPE`)
  }
  return blocks.length === 0 ? '' : `${blocks.join('\n\n')}\n`
}

/** Absolute path → content of every read-only reference file for the project in `store`. */
export function referenceFiles(store: OpenPLCStore): Map<string, string> {
  const files = new Map<string, string>()
  const state = store.getState()
  const status = libraryStatus(store)
  const usable = [...status.bundled, ...status.added]
  const withSource: string[] = []
  for (const library of usable) {
    const root = `${LIBRARIES_ROOT}/${library.name}`
    for (const pou of library.pous) files.set(`${root}/${pou.name}.st`, librarySignature(pou))
    const types = libraryTypesText(library)
    if (types !== '') files.set(`${root}/TYPES.st`, types)
    const sources = (state.librarySources[library.name] ?? []).filter((file) => isSafeName(file.fileName))
    if (sources.length > 0) withSource.push(library.name)
    for (const file of sources) files.set(`${root}/src/${file.fileName}`, file.source)
  }
  const names = (libraries: readonly SystemLibrary[]): string => libraries.map((l) => l.name).join(', ') || 'none'
  files.set(
    `${LIBRARIES_ROOT}/README`,
    [
      'Libraries the project can use (read-only).',
      '',
      '<library>/<Block>.st   the declaration of a block: its pins and their types',
      '<library>/TYPES.st     the structures and enumerations the library declares',
      '<library>/src/         the source the library was built from, when it ships it; one file may hold many blocks,',
      '                       so find a block with: grep -rn "FUNCTION_BLOCK <name>" /libraries',
      '',
      `Always on: ${names(status.bundled)}`,
      `Added to this project: ${names(status.added)}`,
      `Installed, not added (openplc library add <name>): ${names(status.available)}`,
      `Listed by the project but not installed: ${status.missing.join(', ') || 'none'}`,
      `With source: ${withSource.join(', ') || 'none'}`,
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

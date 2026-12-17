import type { OpenPLCStore } from '../../../store'
import { librariesUsedByProject } from '../../../utils/library-usage'
import type { ParsedArgs } from './args'
import { built, type BuiltCommand, refuse, usage } from './command-kit'

export const LIBRARY_HELP = ['openplc library list', 'openplc library add <name>', 'openplc library remove <name>']

const help = (): string => LIBRARY_HELP.join('\n  ')

/** The installed libraries, split by what the open project does with them. */
export function libraryStatus(store: OpenPLCStore) {
  const state = store.getState()
  const bundled = new Set(state.bundledLibraryNames)
  const listed = new Set((state.project.data.libraries ?? []).map((ref) => ref.name))
  const installed = state.libraries.system
  return {
    bundled: installed.filter((library) => bundled.has(library.name)),
    added: installed.filter((library) => !bundled.has(library.name) && listed.has(library.name)),
    available: installed.filter((library) => !bundled.has(library.name) && !listed.has(library.name)),
    missing: [...listed].filter((name) => !installed.some((library) => library.name === name)),
  }
}

/** Answers `openplc library list`; undefined for a verb that changes something. */
export function describeLibraries(store: OpenPLCStore, verb: string): string | undefined {
  if (verb !== 'list') return undefined
  const status = libraryStatus(store)
  const row = (library: { name: string; version: string; pous: readonly unknown[] }): string =>
    `  ${library.name} ${library.version} (${library.pous.length} blocks)`
  const section = (title: string, rows: string[]): string[] => [title, ...(rows.length > 0 ? rows : ['  none'])]
  return [
    ...section('Always on (pre-installed):', status.bundled.map(row)),
    ...section('Added to this project:', status.added.map(row)),
    ...section('Installed, not added (openplc library add <name>):', status.available.map(row)),
    ...section(
      'Listed by the project but not installed on this computer:',
      status.missing.map((name) => `  ${name}`),
    ),
    '',
  ].join('\n')
}

export function buildLibraryCommand(verb: string, args: ParsedArgs): BuiltCommand {
  const [name] = args.positional
  if (!name || args.positional.length !== 1) return usage(help())
  if (verb === 'add') {
    return built(`Add library ${name}`, (store) => {
      const status = libraryStatus(store)
      if (status.bundled.some((library) => library.name === name)) return refuse(`${name} is always on`)
      if (status.added.some((library) => library.name === name)) return refuse(`${name} is already added`)
      if (!status.available.some((library) => library.name === name)) {
        const names = status.available.map((library) => library.name).join(', ') || 'none'
        return refuse(
          `${name} is not installed on this computer (installed, not added: ${names}); the user installs libraries in the Library Manager`,
        )
      }
      store.getState().libraryActions.enableLibrary(name)
      return { ok: true }
    })
  }
  if (verb === 'remove') {
    return built(`Remove library ${name}`, (store) => {
      const state = store.getState()
      if (state.bundledLibraryNames.includes(name)) return refuse(`${name} is always on and cannot be removed`)
      if (!(state.project.data.libraries ?? []).some((ref) => ref.name === name)) {
        return refuse(`${name} is not added to this project`)
      }
      const used = librariesUsedByProject(state.project.data.pous, state.libraries.system, state.bundledLibraryNames)
      if (used.includes(name)) return refuse(`${name} is in use: a POU declares a variable of one of its blocks`)
      state.libraryActions.disableLibrary(name)
      return { ok: true }
    })
  }
  return usage(help())
}

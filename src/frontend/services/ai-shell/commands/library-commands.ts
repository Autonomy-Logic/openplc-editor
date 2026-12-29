import { librariesUsedByProject } from '../../../utils/library-usage'
import type { ParsedArgs } from './args'
import { built, type BuiltCommand, refuse, usage } from './command-kit'
import { LIBRARY_QUERY_HELP, libraryStatus } from './library-catalog'

export const LIBRARY_HELP = [
  ...Object.values(LIBRARY_QUERY_HELP),
  'openplc library add <name>',
  'openplc library remove <name>',
]

const help = (): string => LIBRARY_HELP.join('\n  ')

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

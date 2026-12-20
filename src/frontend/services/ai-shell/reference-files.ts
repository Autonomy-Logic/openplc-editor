import type { OpenPLCStore } from '../../store'
import { SKILLS_ROOT } from './skills'

/** Read-only folder of the current board's vendor package definitions. */
export const PACKAGES_ROOT = '/packages'
/** Read-only folder of facts about this editor build: commands, text forms, schemas. */
export const REFERENCE_ROOT = '/reference'
export const READ_ONLY_ROOTS = [PACKAGES_ROOT, REFERENCE_ROOT, SKILLS_ROOT] as const

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`

/** Absolute path → content of every read-only reference file for the project in `store`. */
export function referenceFiles(store: OpenPLCStore): Map<string, string> {
  const files = new Map<string, string>()
  const state = store.getState()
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

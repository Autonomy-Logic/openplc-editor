import { getHmiChecker } from '../../../../middleware/shared/ports/hmi-checker'
import type {
  HmiDiagnostic,
  HmiPreviewBuild,
  HmiPreviewRequest,
} from '../../../../middleware/shared/ports/hmi-preview-types'
import { hmiLibraryBlocks, hmiPlcVariables } from '../../../../middleware/shared/utils/hmi/plc-variables'
import { projectLibraryNames } from '../../../../middleware/shared/utils/library/project-libraries'
import type { OpenPLCStore } from '../../../store'
import { hmiPlcDeclarations } from '../../../utils/PLC/hmi-plc-declarations'
import { loadHmiPlcLibraries } from '../../hmi-code/plc-libraries'

export const HMI_CHECK_HELP = [
  'openplc hmi check (builds the HMI with the pending changes, as the preview does, and reports what does not compile)',
]

export type HmiCheck =
  /** The project has no screen and no widget. */
  | { kind: 'none' }
  /** This editor cannot build the HMI here. */
  | { kind: 'unavailable' }
  | { kind: 'ok'; summary: string; warnings: string[] }
  | { kind: 'failed'; errors: string[]; warnings: string[] }

const plural = (count: number, one: string): string => `${count} ${one}${count === 1 ? '' : 's'}`

const line = (diagnostic: HmiDiagnostic): string =>
  `${diagnostic.file}${diagnostic.line === undefined ? '' : `:${diagnostic.line}`}: ${diagnostic.message}`

/**
 * Builds the HMI of `store`, pending changes included, into a preview module and reports its diagnostics. With
 * screens, one build covers them and the widgets they use; with widgets only, each widget is built on its own.
 */
export async function checkHmi(store: OpenPLCStore): Promise<HmiCheck> {
  const state = store.getState()
  const project = state.projectActions.getCompileReadyProjectData()
  const hmi = project.hmi
  if (!hmi || (hmi.screens.length === 0 && hmi.widgets.length === 0)) return { kind: 'none' }
  const checker = getHmiChecker()
  if (!checker) return { kind: 'unavailable' }

  const libraries = projectLibraryNames(state.bundledLibraryNames, state.enabledLibraries)
  const archives = (await loadHmiPlcLibraries(checker.stlibSource)).filter((archive) =>
    libraries.includes(archive.name),
  )
  const request: HmiPreviewRequest = {
    screens: hmi.screens,
    widgets: hmi.widgets,
    settings: hmi.settings,
    plcVariables: hmiPlcVariables(project, hmiLibraryBlocks(archives)),
    plcDeclarations: hmiPlcDeclarations(project),
    projectNames: [...project.pous.map((pou) => pou.name), ...project.dataTypes.map((type) => type.name)],
    libraries,
  }
  const requests =
    hmi.screens.length > 0 ? [request] : hmi.widgets.map((widget) => ({ ...request, widgetPreview: widget.name }))

  const errors: string[] = []
  const warnings: string[] = []
  for (const each of requests) {
    let build: HmiPreviewBuild
    try {
      build = await checker.build(each)
    } catch (error) {
      errors.push(`HMI: the build failed: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    warnings.push(...build.warnings.map(line))
    if (!build.ok) errors.push(...build.errors.map(line))
  }
  const unique = (lines: string[]): string[] => [...new Set(lines)]
  if (errors.length > 0) return { kind: 'failed', errors: unique(errors), warnings: unique(warnings) }
  const summary = `The HMI compiles: ${plural(hmi.screens.length, 'screen')}, ${plural(hmi.widgets.length, 'widget')}.`
  return { kind: 'ok', summary, warnings: unique(warnings) }
}

interface CommandOutput {
  stdout: string
  stderr: string
  exitCode: number
}

const warningText = (warnings: string[]): string => warnings.map((warning) => `warning: ${warning}\n`).join('')

/** Runs `openplc hmi check`. */
export async function runHmiCheckCommand(store: OpenPLCStore): Promise<CommandOutput> {
  const check = await checkHmi(store)
  switch (check.kind) {
    case 'none':
      return { stdout: 'The project has no HMI screens or widgets.\n', stderr: '', exitCode: 0 }
    case 'unavailable':
      return { stdout: '', stderr: 'openplc hmi: unavailable: this editor cannot build the HMI here\n', exitCode: 1 }
    case 'ok':
      return { stdout: `${check.summary}\n`, stderr: warningText(check.warnings), exitCode: 0 }
    case 'failed':
      return {
        stdout: '',
        stderr: `openplc hmi: the HMI does not compile\n${check.errors.join('\n')}\n${warningText(check.warnings)}`,
        exitCode: 1,
      }
  }
}

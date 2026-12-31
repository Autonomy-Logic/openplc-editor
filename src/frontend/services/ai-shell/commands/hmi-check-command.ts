import { getHmiChecker } from '../../../../middleware/shared/ports/hmi-checker'
import type {
  HmiDiagnostic,
  HmiPreviewBuild,
  HmiPreviewRequest,
} from '../../../../middleware/shared/ports/hmi-preview-types'
import { hmiLibraryBlocks, hmiPlcListing } from '../../../../middleware/shared/utils/hmi/plc-variables'
import { newHmiScreenSource } from '../../../../middleware/shared/utils/hmi/project-files'
import { projectLibraryNames } from '../../../../middleware/shared/utils/library/project-libraries'
import type { OpenPLCStore } from '../../../store'
import { hmiPlcDeclarations } from '../../../utils/PLC/hmi-plc-declarations'
import { loadHmiPlcLibraries } from '../../hmi-code/plc-libraries'
import { isCancelled, unlessCancelled } from './cancel'

export const HMI_CHECK_HELP = [
  'openplc hmi check <screen|widget> (builds that one preview with the pending changes and reports what does not compile)',
]

export type HmiCheck =
  /** The project has no screen or widget of that name; `names` are the ones it has. */
  | { kind: 'unknown'; names: string[] }
  /** This editor cannot build the HMI here. */
  | { kind: 'unavailable' }
  | { kind: 'ok'; summary: string; warnings: string[] }
  | { kind: 'failed'; errors: string[]; warnings: string[] }

const line = (diagnostic: HmiDiagnostic): string =>
  `${diagnostic.file}${diagnostic.line === undefined ? '' : `:${diagnostic.line}`}: ${diagnostic.message}`

const same = (a: string, b: string): boolean => a.toUpperCase() === b.toUpperCase()

/**
 * Builds the preview of one screen or one widget of `store`, pending changes included, and reports its diagnostics.
 * The other screens go in as empty stand-ins, so their names still resolve and their code is not compiled.
 */
export async function checkHmi(store: OpenPLCStore, name: string, signal?: AbortSignal): Promise<HmiCheck> {
  const state = store.getState()
  const project = state.projectActions.getCompileReadyProjectData()
  const hmi = project.hmi
  const screen = hmi?.screens.find((each) => same(each.name, name))
  const widget = screen ? undefined : hmi?.widgets.find((each) => same(each.name, name))
  if (!hmi || (!screen && !widget)) {
    return { kind: 'unknown', names: [...(hmi?.screens ?? []), ...(hmi?.widgets ?? [])].map((each) => each.name) }
  }
  const checker = getHmiChecker()
  if (!checker) return { kind: 'unavailable' }

  const libraries = projectLibraryNames(state.bundledLibraryNames, state.enabledLibraries)
  const archives = (await unlessCancelled(signal, loadHmiPlcLibraries(checker.stlibSource))).filter((archive) =>
    libraries.includes(archive.name),
  )
  const listing = hmiPlcListing(project, hmiLibraryBlocks(archives))
  const request: HmiPreviewRequest = {
    screens: hmi.screens.map((each) =>
      each === screen ? each : { name: each.name, source: newHmiScreenSource(each.name) },
    ),
    widgets: hmi.widgets,
    settings: hmi.settings,
    plcVariables: listing.variables,
    plcCuts: listing.cuts,
    plcDeclarations: hmiPlcDeclarations(project),
    projectNames: [...project.pous.map((pou) => pou.name), ...project.dataTypes.map((type) => type.name)],
    libraries,
    ...(widget ? { widgetPreview: widget.name } : {}),
  }
  let build: HmiPreviewBuild
  try {
    build = await unlessCancelled(signal, checker.build(request))
  } catch (error) {
    if (isCancelled(error)) throw error
    const message = error instanceof Error ? error.message : String(error)
    return { kind: 'failed', errors: [`HMI: the build failed: ${message}`], warnings: [] }
  }
  const warnings = build.warnings.map(line)
  if (!build.ok) return { kind: 'failed', errors: build.errors.map(line), warnings }
  const what = screen ? `Screen ${screen.name}` : `Widget ${widget?.name ?? name}`
  return { kind: 'ok', summary: `${what} compiles.`, warnings }
}

interface CommandOutput {
  stdout: string
  stderr: string
  exitCode: number
}

const warningText = (warnings: string[]): string => warnings.map((warning) => `warning: ${warning}\n`).join('')

/** Runs `openplc hmi check <name>`. */
export async function runHmiCheckCommand(
  store: OpenPLCStore,
  args: string[],
  signal?: AbortSignal,
): Promise<CommandOutput> {
  const fail = (message: string, exitCode: number): CommandOutput => ({
    stdout: '',
    stderr: `openplc hmi: ${message}\n`,
    exitCode,
  })
  const [name] = args
  if (args.length !== 1 || name.startsWith('-')) return fail('usage: openplc hmi check <screen|widget>', 2)
  const check = await checkHmi(store, name, signal)
  switch (check.kind) {
    case 'unknown':
      return fail(
        check.names.length === 0
          ? `no screen or widget '${name}': the project has no HMI`
          : `no screen or widget '${name}'; the project has: ${check.names.join(', ')}`,
        1,
      )
    case 'unavailable':
      return fail('unavailable: this editor cannot build the HMI here', 1)
    case 'ok':
      return { stdout: `${check.summary}\n`, stderr: warningText(check.warnings), exitCode: 0 }
    case 'failed':
      return fail(`${name} does not compile\n${check.errors.join('\n')}\n${warningText(check.warnings)}`.trimEnd(), 1)
  }
}

import type { ProgramCheck, UnitTestFile, UnitTestRun } from '../../../../middleware/shared/ports/compiler-port'
import { getProgramChecker } from '../../../../middleware/shared/ports/program-checker'
import { getUnitTestRunner } from '../../../../middleware/shared/ports/unit-test-runner'
import { allElements, isSfcChart } from '../../../../middleware/shared/utils/sfc-layout/model'
import type { OpenPLCStore } from '../../../store'
import { parseSfcPouFromString } from '../../../utils/PLC/sfc-pou-text'
import type { IFileSystem } from '../../../vendor/just-bash/browser'
import { applyCodeText } from '../apply-code-text'
import type { AgentOverlay } from '../overlay'
import { normalizePath, PROJECT_ROOT, SCRATCH_ROOT } from '../project-fs'
import { createShadowStore } from '../shadow-store'
import { isCancelled, unlessCancelled } from './cancel'
import { fromResponse } from './command-kit'
import { type CommandOutput } from './test-command'

export const SCRATCH_HELP = [
  `openplc scratch test [FILE...] (builds throwaway POUs and runs their tests on a copy of the project; default: every file under ${SCRATCH_ROOT}. Nothing reaches the project)`,
]

const MAX_FILES = 30
const MAX_BYTES = 256 * 1024

const POU_TYPE = { PROGRAM: 'program', FUNCTION_BLOCK: 'function-block', FUNCTION: 'function' } as const
const LANGUAGES = ['st', 'il', 'ld', 'fbd', 'sfc'] as const
type Language = (typeof LANGUAGES)[number]

interface ScratchPou {
  path: string
  name: string
  type: (typeof POU_TYPE)[keyof typeof POU_TYPE]
  language: Language
  content: string
}

const failure = (message: string, exitCode = 1): CommandOutput => ({
  stdout: '',
  stderr: `openplc scratch: ${message}\n`,
  exitCode,
})

/** The text without the comments and blank space before its first word. */
const withoutLead = (source: string): string => source.replace(/^(?:\s+|\(\*[\s\S]*?\*\)|\/\/[^\n]*\n)*/, '')

const isTestFile = (source: string): boolean => /^(?:TEST|SETUP|TEARDOWN)\b/i.test(withoutLead(source))

const languageOf = (path: string): Language | undefined => {
  const extension = /\.([a-z]+)$/i.exec(path)?.[1]?.toLowerCase()
  return LANGUAGES.find((language) => language === extension)
}

/** The POU a scratch file declares, or why it is not one. */
function pouOf(path: string, content: string): ScratchPou | string {
  const language = languageOf(path)
  if (language === undefined) return `${path}: a scratch POU file ends in ${LANGUAGES.map((l) => `.${l}`).join(', ')}`
  const header = /^(PROGRAM|FUNCTION_BLOCK|FUNCTION)\s+([A-Za-z_]\w*)/i.exec(withoutLead(content))
  const keyword = header?.[1]?.toUpperCase()
  const name = header?.[2]
  if (name === undefined || (keyword !== 'PROGRAM' && keyword !== 'FUNCTION_BLOCK' && keyword !== 'FUNCTION')) {
    return `${path}: starts with neither a POU header (PROGRAM, FUNCTION_BLOCK, FUNCTION) nor TEST`
  }
  if (language === 'sfc') {
    const problem = scratchChartProblem(path, keyword, content)
    if (problem !== undefined) return problem
  }
  return { path, name, type: POU_TYPE[keyword], language, content }
}

/** Why a scratch SFC file cannot be built: an SFC function, or a chart that calls a block (a scratch file has none). */
function scratchChartProblem(path: string, keyword: keyof typeof POU_TYPE, content: string): string | undefined {
  if (keyword === 'FUNCTION') return `${path}: SFC is for a PROGRAM or a FUNCTION_BLOCK`
  let calls: string[] = []
  try {
    const chart = parseSfcPouFromString(content, POU_TYPE[keyword]).body.value
    if (isSfcChart(chart)) {
      calls = allElements(chart).flatMap((element) => {
        if (element.kind === 'transition' && element.type === 'block') return [`${element.condition}()`]
        if (element.kind !== 'step') return []
        return element.actions.filter((action) => action.type === 'block').map((action) => `${action.text}()`)
      })
    }
  } catch {
    return undefined
  }
  if (calls.length === 0) return undefined
  return (
    `${path}: a scratch chart cannot call action or transition blocks (${calls.join(', ')}): the scratchpad has no ` +
    'block files. Use a variable, inline code { ... } or a := condition; instead'
  )
}

async function collect(fs: IFileSystem, dir: string, into: string[]): Promise<void> {
  for (const name of (await fs.readdir(dir)).sort()) {
    const path = `${dir}/${name}`
    if ((await fs.stat(path)).isDirectory) await collect(fs, path, into)
    else into.push(path)
  }
}

interface ScratchFiles {
  pous: ScratchPou[]
  tests: UnitTestFile[]
}

/** The scratch files sorted into POUs and tests, or why they cannot be used. */
async function scratchFiles(fs: IFileSystem, cwd: string, args: string[]): Promise<ScratchFiles | string> {
  const paths: string[] = []
  if (args.length === 0) {
    if (await fs.exists(SCRATCH_ROOT)) await collect(fs, SCRATCH_ROOT, paths)
    if (paths.length === 0) return `no files: write POUs and TEST cases under ${SCRATCH_ROOT}`
  } else {
    for (const arg of args) paths.push(normalizePath(arg.startsWith('/') ? arg : `${cwd}/${arg}`))
  }
  if (paths.length > MAX_FILES) return `too many files (${paths.length}; at most ${MAX_FILES})`
  const files: ScratchFiles = { pous: [], tests: [] }
  let bytes = 0
  for (const path of paths) {
    if (path === PROJECT_ROOT || path.startsWith(`${PROJECT_ROOT}/`)) {
      return `${path}: scratch files live outside the project, in ${SCRATCH_ROOT}`
    }
    if (!(await fs.exists(path)) || (await fs.stat(path)).isDirectory) return `${path}: no such file`
    const content = await fs.readFile(path)
    bytes += content.length
    if (bytes > MAX_BYTES) return `the scratch files are too large (at most ${MAX_BYTES / 1024} KiB)`
    if (isTestFile(content)) {
      files.tests.push({ fileName: path, source: content })
      continue
    }
    const pou = pouOf(path, content)
    if (typeof pou === 'string') return pou
    files.pous.push(pou)
  }
  return files
}

/** Adds the scratch POUs to `store`, a throwaway copy; returns why one was refused. */
function addPous(store: OpenPLCStore, pous: readonly ScratchPou[]): string | undefined {
  for (const pou of pous) {
    const taken = store.getState().project.data.pous.some((each) => each.name.toUpperCase() === pou.name.toUpperCase())
    if (taken) return `${pou.path}: the project already has a POU named ${pou.name}; give the scratch POU another name`
    const created = fromResponse(
      store.getState().pouActions.create({ type: pou.type, name: pou.name, language: pou.language }),
      `POU ${pou.name} not created`,
    )
    if (!created.ok) return `${pou.path}: ${created.reason}`
  }
  // Applied after all exist, so one scratch POU can use another whatever the file order.
  for (const pou of pous) {
    const applied = applyCodeText(
      store,
      { kind: 'pou', name: pou.name, language: pou.language, editable: true },
      pou.content,
    )
    if (!applied.ok) return `${pou.path}: ${applied.reason}`
  }
  return undefined
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * Runs `openplc scratch test`: adds the scratch POUs to a throwaway copy of the project as the overlay has it, then
 * runs the scratch tests, or only compiles when there are none. The project and its pending changes stay as they are.
 */
export async function runScratchCommand(
  overlay: AgentOverlay,
  fs: IFileSystem,
  cwd: string,
  args: string[],
  signal?: AbortSignal,
): Promise<CommandOutput> {
  const [verb, ...rest] = args
  if (verb !== 'test') return failure(`usage: ${SCRATCH_HELP[0]}`, 2)
  const files = await unlessCancelled(signal, scratchFiles(fs, cwd, rest))
  if (typeof files === 'string') return failure(files, 2)
  const store = createShadowStore(await unlessCancelled(signal, overlay.shadowStore()))
  const refused = addPous(store, files.pous)
  if (refused !== undefined) return failure(refused)
  const projectData = store.getState().projectActions.getCompileReadyProjectData()
  const names = files.pous.map((pou) => pou.name).join(', ')

  if (files.tests.length === 0) {
    const checker = getProgramChecker()
    if (!checker) return failure('unavailable: this editor cannot compile here')
    let check: ProgramCheck
    try {
      check = await unlessCancelled(signal, checker({ projectData }))
    } catch (error) {
      if (isCancelled(error)) throw error
      return failure(`the check failed: ${errorText(error)}`)
    }
    if (!check.ok) return failure(`the scratch POUs do not compile with the project\n${check.output.trimEnd()}`)
    return { stdout: `scratch compiles (${names}); no TEST file was given, so nothing ran\n`, stderr: '', exitCode: 0 }
  }

  const runner = getUnitTestRunner()
  if (!runner) return failure('unavailable: this editor cannot build unit tests yet; no tests ran')
  let run: UnitTestRun
  try {
    run = await unlessCancelled(signal, runner({ projectData, tests: files.tests }))
  } catch (error) {
    if (isCancelled(error)) throw error
    return failure(`the test build failed: ${errorText(error)}; no tests ran`)
  }
  if (!run.ok) {
    const stage = run.stage === 'program' ? 'the scratch POUs do not compile with the project' : `${run.stage} failed`
    return failure(`${stage}; no tests ran\n${run.output.trimEnd()}`)
  }
  return { stdout: run.stdout, stderr: run.stderr, exitCode: run.exitCode }
}

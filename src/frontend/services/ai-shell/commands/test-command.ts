import type { ProgramCheck, UnitTestFile, UnitTestRun } from '../../../../middleware/shared/ports/compiler-port'
import { getProgramChecker } from '../../../../middleware/shared/ports/program-checker'
import { getUnitTestRunner } from '../../../../middleware/shared/ports/unit-test-runner'
import type { IFileSystem } from '../../../vendor/just-bash/browser'
import type { AgentOverlay } from '../overlay'
import { normalizePath, PROJECT_ROOT, TESTS_ROOT } from '../project-fs'
import { isCancelled, unlessCancelled } from './cancel'

export const BUILD_HELP = [
  'build --check               compile the project with the pending changes, without building for a device (HMI: openplc hmi check)',
]

export const TEST_HELP = [
  `test [FILE...]              compile the project with the pending changes and run the STruC++ tests (default: every .st file under ${TESTS_ROOT})`,
]

const MAX_TEST_FILES = 50
const MAX_TEST_BYTES = 512 * 1024

export interface CommandOutput {
  stdout: string
  stderr: string
  exitCode: number
}

const failure = (message: string, exitCode = 1): CommandOutput => ({
  stdout: '',
  stderr: `openplc test: ${message}\n`,
  exitCode,
})

async function collect(fs: IFileSystem, dir: string, into: string[]): Promise<void> {
  for (const name of (await fs.readdir(dir)).sort()) {
    const path = `${dir}/${name}`
    if ((await fs.stat(path)).isDirectory) await collect(fs, path, into)
    else if (/\.st$/i.test(name)) into.push(path)
  }
}

/** The name a test file goes by: its path under the tests root, or its whole path when it is elsewhere. */
const testFileName = (path: string): string =>
  path.startsWith(`${TESTS_ROOT}/`) ? path.slice(TESTS_ROOT.length + 1) : path

/** The test files to run, or why they cannot be read. */
async function testFiles(fs: IFileSystem, cwd: string, args: string[]): Promise<UnitTestFile[] | string> {
  const paths: string[] = []
  if (args.length === 0) {
    if (await fs.exists(TESTS_ROOT)) await collect(fs, TESTS_ROOT, paths)
    if (paths.length === 0) return `no test files: write STruC++ TEST cases in ${TESTS_ROOT}/<name>.st`
  } else {
    for (const arg of args) paths.push(normalizePath(arg.startsWith('/') ? arg : `${cwd}/${arg}`))
  }
  if (paths.length > MAX_TEST_FILES) return `too many test files (${paths.length}; at most ${MAX_TEST_FILES})`
  const files: UnitTestFile[] = []
  let bytes = 0
  for (const path of paths) {
    if (path === PROJECT_ROOT || path.startsWith(`${PROJECT_ROOT}/`)) {
      return `${path}: tests live outside the project, in ${TESTS_ROOT}`
    }
    if (!(await fs.exists(path)) || (await fs.stat(path)).isDirectory) return `${path}: no such file`
    const source = await fs.readFile(path)
    bytes += source.length
    if (bytes > MAX_TEST_BYTES) return `the test files are too large (at most ${MAX_TEST_BYTES / 1024} KiB)`
    files.push({ fileName: testFileName(path), source })
  }
  return files
}

const STAGE_MESSAGE: Record<Exclude<UnitTestRun, { ok: true }>['stage'], string> = {
  unsupported: 'this project cannot be unit tested; no tests ran',
  program: 'the project does not compile; no tests ran',
  tests: 'the tests do not compile; no tests ran',
  toolchain: 'the test build failed; no tests ran',
}

/** Names the cause of the test build failures that come from what a test may not declare, ahead of the compiler's text. */
export function testBuildNotes(output: string): string {
  const notes: string[] = []
  const program = /no matching constructor for initialization of 'Program_(\w+)'/.exec(output)?.[1]
  if (program !== undefined) {
    notes.push(
      `A test cannot create an instance of program ${program}: it declares VAR_EXTERNAL, and a test cannot give a ` +
        'program its globals. Test the function blocks and functions it calls, read its compiled logic with ' +
        'openplc pou st, or copy the part in question into a scratch function block (openplc scratch test).',
    )
  }
  const block = /unknown type name 'IEC_(\w+)'/.exec(output)?.[1]
  if (block !== undefined) {
    notes.push(
      `A test cannot declare ${block} in its own VAR: only blocks of the project and of the scratchpad can be ` +
        `declared there. Put the ${block} instance in a function block (a scratch one will do) and test that.`,
    )
  }
  return notes.map((note) => `${note}\n`).join('')
}

/**
 * Runs `openplc test`: builds the project as the overlay has it, pending changes included, with the given test files,
 * and runs them on the editor's WebAssembly toolchain. The runner's output and exit code come back unchanged.
 */
export async function runTestCommand(
  overlay: AgentOverlay,
  fs: IFileSystem,
  cwd: string,
  args: string[],
  signal?: AbortSignal,
): Promise<CommandOutput> {
  const runner = getUnitTestRunner()
  if (!runner) return failure('unavailable: this editor cannot build unit tests yet; no tests ran')
  const tests = await unlessCancelled(signal, testFiles(fs, cwd, args))
  if (typeof tests === 'string') return failure(tests, 2)
  const shadow = await unlessCancelled(signal, overlay.shadowStore())
  const projectData = shadow.getState().projectActions.getCompileReadyProjectData()
  let run: UnitTestRun
  try {
    run = await unlessCancelled(signal, runner({ projectData, tests }))
  } catch (error) {
    if (isCancelled(error)) throw error
    return failure(`the test build failed: ${error instanceof Error ? error.message : String(error)}; no tests ran`)
  }
  if (!run.ok) {
    const stderr = `openplc test: ${STAGE_MESSAGE[run.stage]}\n${testBuildNotes(run.output)}${run.output.trimEnd()}\n`
    return { stdout: '', stderr, exitCode: 1 }
  }
  return { stdout: run.stdout, stderr: `${standInNote(run.standIns)}${run.stderr}`, exitCode: run.exitCode }
}

/** Says which blocks the build left empty, so a passing run is not read as a test of them. */
const standInNote = (standIns: string[] | undefined): string =>
  standIns === undefined || standIns.length === 0
    ? ''
    : `note: C/C++ and Python blocks are not built here; they ran as empty stand-ins whose outputs keep their initial values (${standIns.join(', ')}). Verify them in a debug session.\n`

/**
 * Runs `openplc build --check`: compiles the project as the overlay has it, pending changes included, and reports
 * the compiler's errors. Nothing is built for a device and nothing is uploaded.
 */
export async function runBuildCommand(
  overlay: AgentOverlay,
  args: string[],
  signal?: AbortSignal,
): Promise<CommandOutput> {
  const fail = (message: string, exitCode: number): CommandOutput => ({
    stdout: '',
    stderr: `openplc build: ${message}\n`,
    exitCode,
  })
  if (args.length !== 1 || args[0] !== '--check') {
    return fail('usage: openplc build --check (building for a device and uploading are done by the user)', 2)
  }
  const checker = getProgramChecker()
  if (!checker) return fail('unavailable: this editor cannot compile the project here', 1)
  const shadow = await unlessCancelled(signal, overlay.shadowStore())
  const projectData = shadow.getState().projectActions.getCompileReadyProjectData()
  let check: ProgramCheck
  try {
    check = await unlessCancelled(signal, checker({ projectData }))
  } catch (error) {
    if (isCancelled(error)) throw error
    return fail(`the check failed: ${error instanceof Error ? error.message : String(error)}`, 1)
  }
  if (!check.ok) {
    const reason = check.stage === 'program' ? 'the project does not compile' : 'this project cannot be checked'
    return fail(`${reason}\n${check.output.trimEnd()}`, 1)
  }
  const hmi = projectData.hmi
  const hmiNote =
    hmi && hmi.screens.length + hmi.widgets.length > 0
      ? 'note: HMI screens and widgets are not compiled here; check each one you changed with openplc hmi check <name>.\n'
      : ''
  return { stdout: 'The project compiles.\n', stderr: `${standInNote(check.standIns)}${hmiNote}`, exitCode: 0 }
}

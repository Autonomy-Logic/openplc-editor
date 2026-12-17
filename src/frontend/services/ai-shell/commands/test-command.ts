import type { UnitTestFile, UnitTestRun } from '../../../../middleware/shared/ports/compiler-port'
import { getUnitTestRunner } from '../../../../middleware/shared/ports/unit-test-runner'
import type { IFileSystem } from '../../../vendor/just-bash/browser'
import type { AgentOverlay } from '../overlay'
import { normalizePath, PROJECT_ROOT, TESTS_ROOT } from '../project-fs'

export const TEST_HELP = [
  `test [FILE...]              compile the project with the pending changes and run the STruC++ tests (default: every .st file under ${TESTS_ROOT})`,
]

const MAX_TEST_FILES = 50
const MAX_TEST_BYTES = 512 * 1024

interface CommandOutput {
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

/**
 * Runs `openplc test`: builds the project as the overlay has it, pending changes included, with the given test files,
 * and runs them on the editor's WebAssembly toolchain. The runner's output and exit code come back unchanged.
 */
export async function runTestCommand(
  overlay: AgentOverlay,
  fs: IFileSystem,
  cwd: string,
  args: string[],
): Promise<CommandOutput> {
  const runner = getUnitTestRunner()
  if (!runner) return failure('unavailable: this editor cannot build unit tests yet; no tests ran')
  const tests = await testFiles(fs, cwd, args)
  if (typeof tests === 'string') return failure(tests, 2)
  const projectData = (await overlay.shadowStore()).getState().projectActions.getCompileReadyProjectData()
  let run: UnitTestRun
  try {
    run = await runner({ projectData, tests })
  } catch (error) {
    return failure(`the test build failed: ${error instanceof Error ? error.message : String(error)}; no tests ran`)
  }
  if (!run.ok)
    return { stdout: '', stderr: `openplc test: ${STAGE_MESSAGE[run.stage]}\n${run.output.trimEnd()}\n`, exitCode: 1 }
  return { stdout: run.stdout, stderr: run.stderr, exitCode: run.exitCode }
}

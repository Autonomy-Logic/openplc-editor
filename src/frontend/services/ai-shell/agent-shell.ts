import { Bash, type CustomCommand } from '../../vendor/just-bash/browser'
import { createOpenplcCommand } from './commands/openplc-command'
import type { AgentOverlay } from './overlay'
import { PROJECT_ROOT, ProjectFs } from './project-fs'
import { installedSkillBundle, type SkillBundle, skillFiles } from './skills'
import { staticReferenceFiles } from './static-references'

export interface ShellResult {
  stdout: string
  stderr: string
  exitCode: number
}

export interface AgentShellOptions {
  /** Characters of stdout and of stderr returned to the model; the rest is cut with a note. */
  maxOutput?: number
  customCommands?: CustomCommand[]
  /** The skills served under /skills; the installed bundle when left out. */
  skills?: SkillBundle
  /** Milliseconds one command may run before it is stopped; {@link COMMAND_TIME_LIMIT_MS} when left out. */
  timeLimitMs?: number
}

/**
 * The longest one command may run. The slowest step a command waits for is the debugger opening, which builds
 * the project first and is given 11 minutes; a trace of 60 s and the 60 s to close it follow in the same command.
 */
export const COMMAND_TIME_LIMIT_MS = 15 * 60_000

/** The exit code of a command that was cancelled or ran out of time, as `timeout` gives it. */
export const STOPPED_EXIT_CODE = 124

const CWD_MARKER = '__OPENPLC_CWD__'
const DEFAULT_MAX_OUTPUT = 30_000

const cut = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max)}\n[output cut: ${text.length - max} more characters]\n`

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const CANCELLED = 'openplc: the command was cancelled before it ended; what it had already changed stays\n'
const NOT_STARTED = 'openplc: the command was cancelled before it started\n'

function duration(ms: number): string {
  if (ms >= 60_000) return `${Math.round(ms / 60_000)} min`
  return ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`
}

/**
 * The agent's shell: an emulated bash over the project as files. Commands run one at a time in
 * arrival order; filesystem state persists between them, shell state does not, except the cwd.
 */
export class AgentShell {
  readonly fs: ProjectFs
  /** The skills this shell started with; a bundle installed later goes to the next shell. */
  readonly skills: SkillBundle
  private readonly bash: Bash
  private readonly maxOutput: number
  private readonly timeLimitMs: number
  private running: AbortController | undefined
  private cancels = 0
  private cwd = PROJECT_ROOT
  private queue: Promise<unknown> = Promise.resolve()
  private ready: Promise<void>

  constructor(overlay: AgentOverlay, options: AgentShellOptions = {}) {
    overlay.markAllRead()
    this.skills = options.skills ?? installedSkillBundle()
    this.fs = new ProjectFs(overlay, new Map([...staticReferenceFiles(), ...skillFiles(this.skills)]))
    this.maxOutput = options.maxOutput ?? DEFAULT_MAX_OUTPUT
    this.timeLimitMs = options.timeLimitMs ?? COMMAND_TIME_LIMIT_MS
    this.bash = new Bash({
      fs: this.fs,
      cwd: PROJECT_ROOT,
      env: { HOME: '/tmp', PWD: PROJECT_ROOT },
      python: false,
      javascript: false,
      executionLimits: { maxExecutionTimeMs: this.timeLimitMs },
      customCommands: [createOpenplcCommand(overlay, this.fs), ...(options.customCommands ?? [])],
    })
    this.ready = this.fs.sync()
  }

  run(command: string): Promise<ShellResult> {
    const cancels = this.cancels
    return this.enqueue(() => this.execute(command, cancels !== this.cancels))
  }

  /**
   * Stops the command that is running and the commands waiting behind it: each ends with exit code
   * {@link STOPPED_EXIT_CODE} and the shell takes the next command. Tasks queued with {@link enqueue} still run.
   */
  cancel(): void {
    this.cancels++
    this.running?.abort()
  }

  /** Writes files outside the project, such as the text of the user's attachments, before the next command runs. */
  putFiles(files: readonly { path: string; content: string }[]): Promise<void> {
    return this.enqueue(async () => {
      await this.ready
      for (const file of files) {
        this.fs.mkdirSync(file.path.slice(0, file.path.lastIndexOf('/')) || '/', { recursive: true })
        this.fs.writeFileSync(file.path, file.content)
      }
    })
  }

  /** Runs `task` after every command and task queued before it, and before any queued after. */
  enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task)
    this.queue = next.catch(() => undefined)
    return next
  }

  private async execute(command: string, cancelled: boolean): Promise<ShellResult> {
    if (cancelled) return { stdout: '', stderr: NOT_STARTED, exitCode: STOPPED_EXIT_CODE }
    const controller = new AbortController()
    this.running = controller
    await this.ready
    await this.fs.sync()
    const started = Date.now()
    const script = `${command}\n__rc=$?\nprintf '\\n${CWD_MARKER}%s\\n' "$PWD"\nexit $__rc`
    let stdout = ''
    let stderr = ''
    let exitCode = 1
    try {
      if (!controller.signal.aborted) {
        const result = await this.bash.exec(script, { cwd: this.cwd, rawScript: true, signal: controller.signal })
        stdout = result.stdout
        stderr = result.stderr
        exitCode = result.exitCode
      }
    } catch (error) {
      stderr = `bash: ${errorText(error)}\n`
    } finally {
      this.running = undefined
    }
    if (controller.signal.aborted) {
      stderr = CANCELLED
      exitCode = STOPPED_EXIT_CODE
    } else if (exitCode === STOPPED_EXIT_CODE && Date.now() - started >= this.timeLimitMs) {
      stderr = `openplc: the command ran longer than ${duration(this.timeLimitMs)} and was stopped; what it had already changed stays\n`
    }
    const at = stdout.lastIndexOf(`\n${CWD_MARKER}`)
    if (at >= 0) {
      this.cwd = stdout.slice(at + 1 + CWD_MARKER.length).trim() || this.cwd
      stdout = stdout.slice(0, at)
    }
    await this.fs.reconcile()
    const notes = this.fs.takeNotes()
    if (notes.length > 0) {
      stderr += notes.map((note) => `openplc: ${note}\n`).join('')
      if (exitCode === 0) exitCode = 1
    }
    stderr += this.fs
      .takeRemarks()
      .map((remark) => `openplc: ${remark}\n`)
      .join('')
    return { stdout: cut(stdout, this.maxOutput), stderr: cut(stderr, this.maxOutput), exitCode }
  }
}

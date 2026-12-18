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
}

const CWD_MARKER = '__OPENPLC_CWD__'
const DEFAULT_MAX_OUTPUT = 30_000

const cut = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max)}\n[output cut: ${text.length - max} more characters]\n`

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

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
  private cwd = PROJECT_ROOT
  private queue: Promise<unknown> = Promise.resolve()
  private ready: Promise<void>

  constructor(overlay: AgentOverlay, options: AgentShellOptions = {}) {
    overlay.markAllRead()
    this.skills = options.skills ?? installedSkillBundle()
    this.fs = new ProjectFs(overlay, new Map([...staticReferenceFiles(), ...skillFiles(this.skills)]))
    this.maxOutput = options.maxOutput ?? DEFAULT_MAX_OUTPUT
    this.bash = new Bash({
      fs: this.fs,
      cwd: PROJECT_ROOT,
      env: { HOME: '/tmp', PWD: PROJECT_ROOT },
      python: false,
      javascript: false,
      customCommands: [createOpenplcCommand(overlay, this.fs), ...(options.customCommands ?? [])],
    })
    this.ready = this.fs.sync()
  }

  run(command: string): Promise<ShellResult> {
    return this.enqueue(() => this.execute(command))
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

  private async execute(command: string): Promise<ShellResult> {
    await this.ready
    await this.fs.sync()
    const script = `${command}\n__rc=$?\nprintf '\\n${CWD_MARKER}%s\\n' "$PWD"\nexit $__rc`
    let stdout = ''
    let stderr = ''
    let exitCode = 1
    try {
      const result = await this.bash.exec(script, { cwd: this.cwd, rawScript: true })
      stdout = result.stdout
      stderr = result.stderr
      exitCode = result.exitCode
    } catch (error) {
      stderr = `bash: ${errorText(error)}\n`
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

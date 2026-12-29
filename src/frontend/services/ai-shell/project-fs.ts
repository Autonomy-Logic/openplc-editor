import {
  type CpOptions,
  type CreateExclusiveOptions,
  type FileContent,
  InMemoryFs,
  type MkdirOptions,
  type RmOptions,
} from '../../vendor/just-bash/browser'
import { takeApplyNotes } from './apply-code-text'
import type { AgentOverlay } from './overlay'
import { isTextEditable, type ProjectFileKind } from './project-files'
import { hideStoredSecrets } from './project-secrets'
import { READ_ONLY_ROOTS } from './reference-files'

/** Where the agent keeps its unit tests: outside the project, never reviewed, kept for the whole conversation. */
export const TESTS_ROOT = '/tests'
/** Where the agent writes throwaway POUs and tests; never part of the project. */
export const SCRATCH_ROOT = '/scratch'
/** The text of the files the user attached to a message. */
export const ATTACHMENTS_ROOT = '/attachments'

type WriteOptions = Parameters<InMemoryFs['writeFile']>[2]
type ReadOptions = Parameters<InMemoryFs['readFile']>[1]

export const PROJECT_ROOT = '/project'

/** Collapses `.`, `..` and repeated slashes of an absolute path. */
export function normalizePath(path: string): string {
  const parts: string[] = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return `/${parts.join('/')}`
}

/** Error carrying a POSIX code, so the shell prints its standard message for it. */
class RefusedError extends Error {
  readonly code = 'EACCES'
}

/**
 * The agent's filesystem: the project under {@link PROJECT_ROOT} plus free scratch space elsewhere.
 * Element creation, deletion and renaming in the project, and writes to configuration files, are
 * refused on the spot. Code files are written freely during a command and validated after it
 * ({@link ProjectFs.reconcile}), since a shell write may pass through intermediate content.
 */
export class ProjectFs extends InMemoryFs {
  private synced = new Map<string, string>()
  private kinds = new Map<string, ProjectFileKind>()
  private tracking = true
  private references = new Set<string>()
  private notes: string[] = []
  private remarks: string[] = []

  /** `fixed` holds read-only files that do not depend on the project, by absolute path. */
  constructor(
    private readonly overlay: AgentOverlay,
    fixed: ReadonlyMap<string, string> = new Map(),
  ) {
    super()
    this.mkdirSync(PROJECT_ROOT, { recursive: true })
    this.mkdirSync('/tmp', { recursive: true })
    this.mkdirSync(TESTS_ROOT, { recursive: true })
    this.mkdirSync(SCRATCH_ROOT, { recursive: true })
    this.mkdirSync(ATTACHMENTS_ROOT, { recursive: true })
    for (const [path, content] of fixed) {
      this.mkdirSync(path.slice(0, path.lastIndexOf('/')) || '/', { recursive: true })
      this.writeFileSync(path, content)
    }
  }

  /** Deletes everything the agent keeps outside the project: tests, scratch files, attachments and /tmp. */
  async clearWorkFiles(): Promise<void> {
    for (const root of [TESTS_ROOT, SCRATCH_ROOT, ATTACHMENTS_ROOT, '/tmp']) {
      await super.rm(root, { recursive: true, force: true })
      this.mkdirSync(root, { recursive: true })
    }
  }

  private relative(path: string): string | undefined {
    const normalized = normalizePath(path)
    if (normalized === PROJECT_ROOT) return ''
    return normalized.startsWith(`${PROJECT_ROOT}/`) ? normalized.slice(PROJECT_ROOT.length + 1) : undefined
  }

  private refusal(path: string, reason: string): RefusedError {
    this.notes.push(`${path}: ${reason}`)
    return new RefusedError(`EACCES: ${reason}, '${path}'`)
  }

  private refuse(path: string, reason: string): never {
    throw this.refusal(path, reason)
  }

  private isProjectDirectory(rel: string): boolean {
    return rel === '' || [...this.synced.keys()].some((file) => file.startsWith(`${rel}/`))
  }

  /** Reasons for refusals since the last call, one line each. */
  takeNotes(): string[] {
    const notes = this.notes
    this.notes = []
    return notes
  }

  /** What accepted writes did differently from what was asked since the last call, one line each. */
  takeRemarks(): string[] {
    const remarks = this.remarks
    this.remarks = []
    return remarks
  }

  /** Replaces the project tree with the files the agent currently sees, stored credentials hidden. */
  async sync(): Promise<void> {
    const files = await this.overlay.files()
    const store = await this.overlay.shadowStore()
    for (const rel of this.synced.keys()) {
      if (!files.has(rel)) await super.rm(`${PROJECT_ROOT}/${rel}`, { force: true })
    }
    this.synced = new Map()
    this.kinds = new Map()
    for (const [rel, file] of files) {
      const content = hideStoredSecrets(store, rel, file.content)
      this.writeFileSync(`${PROJECT_ROOT}/${rel}`, content)
      this.synced.set(rel, content)
      this.kinds.set(rel, file.kind)
    }
    await this.pruneEmptyDirectories()
    await this.syncReferences()
  }

  private async syncReferences(): Promise<void> {
    const files = await this.overlay.references()
    for (const path of this.references) {
      if (files.has(path)) continue
      await super.rm(path, { force: true })
      await this.removeEmptiedFolders(path)
    }
    for (const [path, content] of files) this.writeFileSync(path, content)
    this.references = new Set(files.keys())
  }

  /** Removes the folders a deleted reference file left empty, up to its read-only root. */
  private async removeEmptiedFolders(path: string): Promise<void> {
    let folder = path.slice(0, path.lastIndexOf('/'))
    while (folder.lastIndexOf('/') > 0 && (await super.exists(folder))) {
      if ((await super.readdir(folder)).length > 0) return
      await super.rm(folder, { force: true, recursive: true })
      folder = folder.slice(0, folder.lastIndexOf('/'))
    }
  }

  private isReadOnly(path: string): boolean {
    const normalized = normalizePath(path)
    return READ_ONLY_ROOTS.some((root) => normalized === root || normalized.startsWith(`${root}/`))
  }

  /** Removes project folders left without files, deepest first; the project root stays. */
  private async pruneEmptyDirectories(): Promise<void> {
    const directories = this.getAllPaths()
      .filter((path) => {
        const rel = this.relative(path)
        return rel !== undefined && rel !== '' && !this.isProjectDirectory(rel) && !this.synced.has(rel)
      })
      .sort((a, b) => b.length - a.length)
    for (const path of directories) {
      if (!(await super.stat(path)).isDirectory) continue
      if ((await super.readdir(path)).length === 0) await super.rm(path, { force: true })
    }
  }

  /** Validates every project file a command changed, keeps the valid ones and reverts the rest. */
  async reconcile(): Promise<void> {
    this.tracking = false
    try {
      await this.reconcileFiles()
    } finally {
      this.tracking = true
    }
  }

  private async reconcileFiles(): Promise<void> {
    for (const [rel, before] of this.synced) {
      const path = `${PROJECT_ROOT}/${rel}`
      const now = (await super.exists(path)) ? await super.readFile(path) : undefined
      if (now === before) continue
      const kind = this.kinds.get(rel)
      if (now === undefined) {
        this.notes.push(`${path}: deleting is refused; use openplc commands`)
      } else if (!kind || !isTextEditable(kind)) {
        this.notes.push(
          `${path}: ${kind?.kind === 'config' ? 'configuration changes only through openplc commands' : 'read-only'}`,
        )
      } else {
        const result = await this.overlay.writeText(rel, now)
        if (!result.ok) this.notes.push(`${path}: write refused: ${result.reason}`)
        else if (kind.kind === 'pou') {
          const remarks = takeApplyNotes(await this.overlay.shadowStore())
          this.remarks.push(...remarks.map((remark) => `${path}: note: ${remark}`))
        }
      }
    }
    for (const path of this.getAllPaths()) {
      const rel = this.relative(path)
      if (rel === undefined || this.synced.has(rel) || (await super.stat(path)).isDirectory) continue
      this.notes.push(`${path}: creating files in the project is refused; use openplc commands`)
      await super.rm(path, { force: true })
    }
    await this.sync()
  }

  private noteRead(path: string): void {
    const rel = this.relative(path)
    if (this.tracking && rel !== undefined && this.synced.has(rel)) this.overlay.markRead(rel)
  }

  override async readFile(path: string, options?: ReadOptions): Promise<string> {
    this.noteRead(path)
    return super.readFile(path, options)
  }

  override async readFileBuffer(path: string): Promise<Uint8Array> {
    this.noteRead(path)
    return super.readFileBuffer(path)
  }

  override async readFileBytes(path: string): ReturnType<InMemoryFs['readFileBytes']> {
    this.noteRead(path)
    return super.readFileBytes(path)
  }

  private guardWrite(path: string): void {
    if (this.isReadOnly(path)) this.refuse(path, 'read-only')
    const rel = this.relative(path)
    if (rel === undefined) return
    if (!this.synced.has(rel)) this.refuse(path, 'creating files in the project is refused; use openplc commands')
    const kind = this.kinds.get(rel)
    if (kind?.kind === 'config') this.refuse(path, 'configuration changes only through openplc commands')
    if (!kind || !isTextEditable(kind)) this.refuse(path, 'read-only')
  }

  override async writeFile(path: string, content: FileContent, options?: WriteOptions): Promise<void> {
    this.guardWrite(path)
    return super.writeFile(path, content, options)
  }

  override async appendFile(path: string, content: FileContent, options?: WriteOptions): Promise<void> {
    this.guardWrite(path)
    return super.appendFile(path, content, options)
  }

  override async rm(path: string, options?: RmOptions): Promise<void> {
    if (this.isReadOnly(path)) this.refuse(path, 'read-only')
    if (this.relative(path) !== undefined) this.refuse(path, 'deleting is refused; use openplc commands')
    return super.rm(path, options)
  }

  override async mv(src: string, dest: string): Promise<void> {
    if (this.isReadOnly(src) || this.isReadOnly(dest)) this.refuse(src, 'read-only')
    if (this.relative(src) !== undefined) this.refuse(src, 'renaming is refused; use openplc commands')
    if (this.relative(dest) !== undefined)
      this.refuse(dest, 'creating files in the project is refused; use openplc commands')
    return super.mv(src, dest)
  }

  override async cp(src: string, dest: string, options?: CpOptions): Promise<void> {
    this.guardWrite(dest)
    return super.cp(src, dest, options)
  }

  override async mkdir(path: string, options?: MkdirOptions): Promise<void> {
    if (this.isReadOnly(path) && !(await super.exists(path))) this.refuse(path, 'read-only')
    const rel = this.relative(path)
    if (rel !== undefined && !this.isProjectDirectory(rel)) {
      this.refuse(path, 'creating folders in the project is refused; use openplc commands')
    }
    return super.mkdir(path, options)
  }

  override async createExclusive(path: string, options: CreateExclusiveOptions): Promise<void> {
    if (this.isReadOnly(path)) this.refuse(path, 'read-only')
    if (this.relative(path) !== undefined)
      this.refuse(path, 'creating files in the project is refused; use openplc commands')
    return super.createExclusive(path, options)
  }

  override symlink(_target: string, linkPath: string): Promise<void> {
    return Promise.reject(this.refusal(linkPath, 'links are not supported'))
  }

  override link(_existingPath: string, newPath: string): Promise<void> {
    return Promise.reject(this.refusal(newPath, 'links are not supported'))
  }

  override async chmod(path: string, mode: number): Promise<void> {
    if (this.isReadOnly(path)) this.refuse(path, 'read-only')
    if (this.relative(path) !== undefined) this.refuse(path, 'permissions of project files are fixed')
    return super.chmod(path, mode)
  }
}

import type { OpenPLCStore } from '../../store'
import { applyCodeText, type ApplyResult } from './apply-code-text'
import { isTextEditable, type ProjectFile, snapshotProject } from './project-files'
import { referenceFiles } from './reference-files'
import { copyProjectState, createShadowStore } from './shadow-store'

/** A project change made through an openplc command: replayable on any store holding the project. */
export interface ChangeCommand {
  id: string
  /** One line for the review list, written by the editor from the command's effect. */
  summary: string
  apply: (store: OpenPLCStore) => ApplyResult | Promise<ApplyResult>
}

type TextOp = {
  type: 'text'
  path: string
  content: string
  /** The live file's content when the agent wrote; accepting is refused once the user changes it. */
  baseLive: string | undefined
}
type CommandOp = { type: 'command'; command: ChangeCommand }
export type OverlayOp = TextOp | CommandOp

export interface TextChange {
  path: string
  live: string | undefined
  shadow: string
  /** Set when the user changed the file after the agent wrote it. */
  conflict?: string
  /** Both sides as saved, for a file the agent reads in another form (a Ladder POU). */
  saved?: { live: string; shadow: string }
}

const refuse = (reason: string): ApplyResult => ({ ok: false, reason })

/**
 * Agent changes kept apart from the live project. The project the agent sees is the live project with
 * every pending operation replayed on a shadow store, so user edits to other files show through.
 * Every public method runs alone, in call order.
 */
export class AgentOverlay {
  private ops: OverlayOp[] = []
  private readonly shadow: OpenPLCStore
  private builtFrom: unknown = undefined
  private readonly readBase = new Map<string, string | undefined>()
  private failed = new Map<number, string>()
  private lock: Promise<unknown> = Promise.resolve()

  constructor(private readonly live: OpenPLCStore) {
    this.shadow = createShadowStore(live)
  }

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const next = this.lock.then(task)
    this.lock = next.catch(() => undefined)
    return next
  }

  private async current(): Promise<OpenPLCStore> {
    if (this.builtFrom !== this.live.getState()) await this.rebuild()
    return this.shadow
  }

  private async rebuild(): Promise<void> {
    copyProjectState(this.live, this.shadow)
    this.failed = new Map()
    for (const [index, op] of this.ops.entries()) {
      const result = await this.applyOp(this.shadow, op)
      if (!result.ok) this.failed.set(index, result.reason)
    }
    this.builtFrom = this.live.getState()
  }

  private async applyOp(store: OpenPLCStore, op: OverlayOp): Promise<ApplyResult> {
    if (op.type === 'command') return op.command.apply(store)
    const file = snapshotProject(store).get(op.path)
    if (!file) return refuse(`${op.path} no longer exists`)
    return applyCodeText(store, file.kind, op.content)
  }

  private liveContent(path: string): string | undefined {
    return snapshotProject(this.live).get(path)?.content
  }

  /** The shadow store with every pending change applied; read it, never write to it. */
  shadowStore(): Promise<OpenPLCStore> {
    return this.exclusive(() => this.current())
  }

  /** The project files the agent sees. */
  files(): Promise<Map<string, ProjectFile>> {
    return this.exclusive(async () => snapshotProject(await this.current()))
  }

  /** The read-only reference files (library signatures, vendor package definitions). */
  references(): Promise<Map<string, string>> {
    return this.exclusive(async () => referenceFiles(await this.current()))
  }

  /** Records that the agent has seen the current live content of `path`. */
  markRead(path: string): void {
    this.readBase.set(path, this.liveContent(path))
  }

  /** Records every live file as seen; called when a conversation starts. */
  markAllRead(): void {
    for (const [path, file] of snapshotProject(this.live)) this.readBase.set(path, file.content)
  }

  /** Validates and records an agent write to a code file. */
  writeText(path: string, content: string): Promise<ApplyResult> {
    return this.exclusive(async () => {
      const shadow = await this.current()
      const file = snapshotProject(shadow).get(path)
      if (!file) return refuse(`${path} is not a project file; create elements with openplc commands`)
      if (!isTextEditable(file.kind)) {
        return file.kind.kind === 'config'
          ? refuse(`${path} is configuration; change it with openplc commands`)
          : refuse(`${path} is read-only for now`)
      }
      const liveContent = this.liveContent(path)
      if (this.readBase.has(path) && this.readBase.get(path) !== liveContent) {
        return refuse(`${path} was changed by the user since you last read it; read it again`)
      }
      const result = applyCodeText(shadow, file.kind, content)
      if (!result.ok) {
        await this.rebuild()
        return result
      }
      const last = this.lastTextOp(path)
      const baseLive = last ? last.op.baseLive : liveContent
      const replaceable = last !== undefined && this.ops.slice(last.index + 1).every((op) => op.type === 'text')
      if (last && replaceable) this.ops.splice(last.index, 1)
      // Writing the live content back leaves nothing to review for this file.
      if (content !== liveContent || (last && !replaceable)) this.ops.push({ type: 'text', path, content, baseLive })
      this.builtFrom = this.live.getState()
      return { ok: true }
    })
  }

  private lastTextOp(path: string): { op: TextOp; index: number } | undefined {
    let found: { op: TextOp; index: number } | undefined
    this.ops.forEach((op, index) => {
      if (op.type === 'text' && op.path === path) found = { op, index }
    })
    return found
  }

  /** Runs an openplc command on the shadow project and records it for review. */
  runCommand(command: ChangeCommand): Promise<ApplyResult> {
    return this.exclusive(async () => {
      const shadow = await this.current()
      const result = await command.apply(shadow)
      if (!result.ok) {
        await this.rebuild()
        return result
      }
      this.ops.push({ type: 'command', command })
      this.builtFrom = this.live.getState()
      return { ok: true }
    })
  }

  hasPending(): boolean {
    return this.ops.length > 0
  }

  pendingCommands(): ChangeCommand[] {
    return this.ops.flatMap((op) => (op.type === 'command' ? [op.command] : []))
  }

  /** Code files whose agent content differs from the live project. */
  textChanges(): Promise<TextChange[]> {
    return this.exclusive(async () => {
      const shadowFiles = snapshotProject(await this.current())
      const liveFiles = snapshotProject(this.live)
      const changes: TextChange[] = []
      for (const [path, file] of shadowFiles) {
        if (!isTextEditable(file.kind)) continue
        const live = liveFiles.get(path)?.content
        if (live === file.content) continue
        const op = this.lastTextOp(path)?.op
        const conflict =
          op && op.baseLive !== undefined && op.baseLive !== live
            ? 'changed by the user after the agent wrote it'
            : undefined
        const liveSaved = liveFiles.get(path)?.saved
        const saved = file.saved !== undefined ? { live: liveSaved ?? '', shadow: file.saved } : undefined
        changes.push({
          path,
          live,
          shadow: file.content,
          ...(conflict ? { conflict } : {}),
          ...(saved ? { saved } : {}),
        })
      }
      return changes
    })
  }

  /** Puts `content` into the live project for a code file; what still differs stays pending. */
  acceptText(path: string, content: string): Promise<ApplyResult> {
    return this.exclusive(async () => {
      const shadowFile = snapshotProject(await this.current()).get(path)
      const liveFile = snapshotProject(this.live).get(path)
      if (!shadowFile || shadowFile.content === liveFile?.content) return refuse(`${path} has no pending change`)
      if (!liveFile) return refuse(`${path} exists only in pending changes; accept its creation first`)
      const op = this.lastTextOp(path)?.op
      if (op && op.baseLive !== undefined && op.baseLive !== liveFile.content) {
        return refuse(`${path} was changed by the user after the agent wrote it; reject it or ask the agent to redo it`)
      }
      const result = applyCodeText(this.live, liveFile.kind, content)
      if (!result.ok) return result
      const accepted = this.liveContent(path)
      if (content === shadowFile.content) {
        this.ops = this.ops.filter((o) => !(o.type === 'text' && o.path === path))
      } else {
        for (const o of this.ops) if (o.type === 'text' && o.path === path) o.baseLive = accepted
      }
      await this.rebuild()
      return { ok: true }
    })
  }

  /** Replaces the agent's pending text for `path`; the live content rejects the change. */
  setPendingText(path: string, content: string): Promise<void> {
    return this.exclusive(async () => {
      const live = this.liveContent(path)
      this.ops = this.ops.flatMap((op) => {
        if (op.type !== 'text' || op.path !== path) return [op]
        return content === live ? [] : [{ ...op, content }]
      })
      await this.rebuild()
    })
  }

  /** Applies a pending command to the live project; commands are accepted in the order they ran. */
  acceptCommand(id: string): Promise<ApplyResult> {
    return this.exclusive(async () => {
      const index = this.ops.findIndex((op) => op.type === 'command' && op.command.id === id)
      const op = this.ops[index]
      if (!op || op.type !== 'command') return refuse(`change ${id} is not pending`)
      const earlier = this.ops.slice(0, index).find((o): o is CommandOp => o.type === 'command')
      if (earlier) return refuse(`accept or reject "${earlier.command.summary}" first; changes apply in order`)
      const result = await op.command.apply(this.live)
      if (!result.ok) return result
      this.ops.splice(index, 1)
      await this.rebuild()
      return { ok: true }
    })
  }

  /** Drops a command and every later change that no longer applies without it. */
  rejectCommand(id: string): Promise<void> {
    return this.exclusive(async () => {
      this.ops = this.ops.filter((op) => !(op.type === 'command' && op.command.id === id))
      await this.rebuild()
      this.ops = this.ops.filter((_, index) => !this.failed.has(index))
      await this.rebuild()
    })
  }

  rejectAll(): Promise<void> {
    return this.exclusive(async () => {
      this.ops = []
      await this.rebuild()
    })
  }

  /** Pending changes that no longer apply on the current live project, with the reason. */
  failures(): Promise<string[]> {
    return this.exclusive(async () => {
      await this.current()
      return [...this.failed.values()]
    })
  }
}

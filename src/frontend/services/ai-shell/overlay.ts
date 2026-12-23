import type { OpenPLCStore } from '../../store'
import { withoutOpeningEditors } from '../../store/quiet-open'
import { applyPouText, listProjectFiles } from '../save-actions'
import { applyCodeText, type ApplyResult } from './apply-code-text'
import { applyUpdatingBlocks } from './block-sync'
import { isTextEditable, type ProjectFile, type ProjectFileKind, snapshotProject } from './project-files'
import { referenceFiles } from './reference-files'
import { copyProjectState, createShadowStore } from './shadow-store'

/** A project change made through an openplc command: replayable on any store holding the project. */
export interface ChangeCommand {
  id: string
  /** One line for the review list, written by the editor from the command's effect. */
  summary: string
  apply: (store: OpenPLCStore) => ApplyResult | Promise<ApplyResult>
  /**
   * Commands run one after another with the same key are reviewed as one change: `summary` names it from how many
   * commands it holds.
   */
  group?: { key: string; summary: (commands: number) => string }
}

type TextOp = {
  type: 'text'
  path: string
  content: string
  /** The live file's content when the agent wrote; accepting is refused once the user changes it. */
  baseLive: string | undefined
  /** Other files the write changed on the shadow project, as saved: diagrams using a block whose pins it changed. */
  touched?: ReadonlySet<string>
}
/** One command of a change, with the paths whose content it changed on the shadow project when it ran. */
type CommandPart = { command: ChangeCommand; touched: ReadonlySet<string> }
type CommandOp = {
  type: 'command'
  command: ChangeCommand
  /** Paths whose content the command changed on the shadow project when it ran. */
  touched: ReadonlySet<string>
  /** The commands of one group, in the order they ran; absent for a single command. */
  parts?: readonly CommandPart[]
}
export type OverlayOp = TextOp | CommandOp

export interface TextChange {
  path: string
  live: string | undefined
  shadow: string
  /** Set when the user changed the file after the agent wrote it. */
  conflict?: string
  /** Both sides as saved, for a file the agent reads in another form (a Ladder POU). */
  saved?: { live: string; shadow: string }
  /** Set when no agent write made the change: it is the effect of this pending command, and settles with it. */
  command?: { id: string; summary: string }
}

type Snapshot = Map<string, ProjectFile>

/** Paths whose content differs between two snapshots, created and deleted files included. */
function changedPaths(before: Snapshot, after: Snapshot): string[] {
  const paths = new Set([...before.keys(), ...after.keys()])
  return [...paths].filter((path) => before.get(path)?.content !== after.get(path)?.content)
}

/** The file as stored: a diagram's JSON, any other file's content. */
const storedForm = (file: ProjectFile | undefined): string | undefined => file?.saved ?? file?.content

/** Every project file as stored, by path, without the text forms the agent reads. */
const storedFiles = (store: OpenPLCStore): Map<string, string> =>
  new Map(listProjectFiles(store).map((spec) => [spec.path, spec.content]))

/** Paths whose stored form differs between two snapshots; a diagram can change while its text form does not. */
function changedFiles(before: Snapshot, after: Snapshot): string[] {
  const paths = new Set([...before.keys(), ...after.keys()])
  return [...paths].filter((path) => storedForm(before.get(path)) !== storedForm(after.get(path)))
}

const GRAPHICAL_LANGUAGES: ReadonlySet<string> = new Set(['ld', 'fbd'])

/** The name of the editor tab that shows a project file. */
function tabName(kind: ProjectFileKind): string {
  if (kind.kind === 'resource-globals') return 'Resource'
  if (kind.kind === 'config') return 'Configuration'
  return kind.name
}

const withPath = (path: string, reason: string): string => (reason.startsWith(path) ? reason : `${path}: ${reason}`)

const refuse = (reason: string): ApplyResult => ({ ok: false, reason })

const CLOSED = 'the project was closed'

/** The commands of one group as one change: applying it runs each in order and stops at the first that fails. */
function groupOp(id: string, group: NonNullable<ChangeCommand['group']>, parts: readonly CommandPart[]): CommandOp {
  return {
    type: 'command',
    command: {
      id,
      summary: group.summary(parts.length),
      group,
      apply: async (store) => {
        for (const part of parts) {
          const result = await part.command.apply(store)
          if (!result.ok) return result
        }
        return { ok: true }
      },
    },
    touched: new Set(parts.flatMap((part) => [...part.touched])),
    parts,
  }
}

/** The names the project has files for; an element the store creates is registered here before its tab opens. */
const fileNames = (store: OpenPLCStore): Set<string> => new Set(Object.keys(store.getState().files))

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
  private disposed = false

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
      if (result.ok) continue
      this.failed.set(
        index,
        op.type === 'text' ? withPath(op.path, result.reason) : `${op.command.summary}: ${result.reason}`,
      )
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

  /**
   * Ends the overlay: the pending changes are dropped and nothing more is applied to the live store, an accept that
   * is running included.
   */
  dispose(): void {
    this.disposed = true
    this.ops = []
    this.failed = new Map()
  }

  /** The store of the project the user sees, without the pending changes. */
  liveStore(): OpenPLCStore {
    return this.live
  }

  /** The shadow store with every pending change applied; read it, never write to it. */
  shadowStore(): Promise<OpenPLCStore> {
    return this.exclusive(() => this.current())
  }

  /** The project files the agent sees. */
  files(): Promise<Map<string, ProjectFile>> {
    return this.exclusive(async () => snapshotProject(await this.current()))
  }

  /** The read-only reference files (the vendor package definitions of the current board). */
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
      if (this.disposed) return refuse(CLOSED)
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
      const before = storedFiles(shadow)
      const result = applyCodeText(shadow, file.kind, content)
      if (!result.ok) {
        await this.rebuild()
        return result
      }
      const after = storedFiles(shadow)
      const others = [...after.keys()].filter(
        (changed) => changed !== path && after.get(changed) !== before.get(changed),
      )
      const last = this.lastTextOp(path)
      const baseLive = last ? last.op.baseLive : liveContent
      const replaceable = last !== undefined && this.ops.slice(last.index + 1).every((op) => op.type === 'text')
      const liveFiles = storedFiles(this.live)
      const touched = new Set(
        [...(last && replaceable ? (last.op.touched ?? []) : []), ...others].filter(
          (changed) => after.get(changed) !== liveFiles.get(changed),
        ),
      )
      if (last && replaceable) this.ops.splice(last.index, 1)
      // Writing the live content back leaves nothing to review for this file.
      if (content !== liveContent || (last && !replaceable) || touched.size > 0) {
        this.ops.push({ type: 'text', path, content, baseLive, ...(touched.size > 0 ? { touched } : {}) })
      }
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
      if (this.disposed) return refuse(CLOSED)
      const shadow = await this.current()
      const before = snapshotProject(shadow)
      const result = await command.apply(shadow)
      if (!result.ok) {
        await this.rebuild()
        return result
      }
      if (this.disposed) return refuse(CLOSED)
      const touched = new Set(changedPaths(before, snapshotProject(shadow)))
      const last = this.ops[this.ops.length - 1]
      const group = command.group
      if (group && last?.type === 'command' && last.command.group?.key === group.key) {
        const earlier = last.parts ?? [{ command: last.command, touched: last.touched }]
        this.ops[this.ops.length - 1] = groupOp(last.command.id, group, [...earlier, { command, touched }])
      } else {
        this.ops.push({ type: 'command', command, touched })
      }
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
        const followsWrite = this.touchedByWrite(path)
        if (live === file.content && !(followsWrite && storedForm(liveFiles.get(path)) !== storedForm(file))) continue
        const op = this.lastTextOp(path)?.op
        const conflict =
          op && op.baseLive !== undefined && op.baseLive !== live
            ? 'changed by the user after the agent wrote it'
            : undefined
        const command = op || followsWrite ? undefined : this.commandBehind(path)
        const liveSaved = liveFiles.get(path)?.saved
        const saved = file.saved !== undefined ? { live: liveSaved ?? '', shadow: file.saved } : undefined
        changes.push({
          path,
          live,
          shadow: file.content,
          ...(conflict ? { conflict } : {}),
          ...(saved ? { saved } : {}),
          ...(command ? { command: { id: command.id, summary: command.summary } } : {}),
        })
      }
      return changes
    })
  }

  /** True when an agent write to another file changed `path` too. */
  private touchedByWrite(path: string): boolean {
    return this.ops.some((op) => op.type === 'text' && op.touched?.has(path) === true)
  }

  /** The pending command a change to `path` comes from, for a path no agent write touched. */
  private commandBehind(path: string): ChangeCommand | undefined {
    const commands = this.ops.flatMap((op) => (op.type === 'command' ? [op] : []))
    return (commands.find((op) => op.touched.has(path)) ?? commands[0])?.command
  }

  private isConflict(op: TextOp, live: string | undefined): boolean {
    return op.baseLive !== undefined && op.baseLive !== live
  }

  /** Flags the accepted file's tab and the workspace as unsaved, as an edit made by the user does. */
  private markUnsaved(kind: ProjectFileKind): void {
    const state = this.live.getState()
    const name = tabName(kind)
    if (state.fileActions.getFile({ name }).file) {
      state.sharedWorkspaceActions.handleFileAndWorkspaceSavedState(name)
    } else if (state.workspace.editingState !== 'unsaved') {
      state.workspaceActions.setEditingState('unsaved')
    }
  }

  /** Puts the shadow's version of a file into the live project: a diagram as stored, anything else as text. */
  private applyShadowFile(shadowFile: ProjectFile, liveFile: ProjectFile): ApplyResult {
    const { kind, saved } = shadowFile
    const isDiagram =
      kind.kind === 'pou' &&
      GRAPHICAL_LANGUAGES.has(kind.language) &&
      liveFile.kind.kind === 'pou' &&
      liveFile.kind.language === kind.language
    if (!isDiagram || kind.kind !== 'pou' || saved === undefined) {
      return applyCodeText(this.live, liveFile.kind, shadowFile.content)
    }
    return applyUpdatingBlocks(this.live, kind.name, () =>
      applyPouText(this.live, kind.name, saved).success
        ? { ok: true }
        : refuse(`POU ${kind.name} could not be applied`),
    ).result
  }

  /** Follows the files an accepted write changed besides `path` (the diagrams using a block it changed). */
  private followOtherChanges(before: Snapshot, path: string): void {
    const after = snapshotProject(this.live)
    for (const changed of changedFiles(before, after)) {
      const file = after.get(changed)
      if (changed !== path && file) this.markUnsaved(file.kind)
    }
    this.rebase(before, after, path)
  }

  private dropTextOps(path: string): void {
    this.ops = this.ops.filter((op) => !(op.type === 'text' && op.path === path))
  }

  /** Drops the agent writes of every path whose pending content already equals the live content. */
  private async dropSettledText(): Promise<void> {
    const shadowFiles = snapshotProject(await this.current())
    const liveFiles = snapshotProject(this.live)
    const failedPaths = new Set<string>()
    const paths = new Set<string>()
    this.ops.forEach((op, index) => {
      if (op.type !== 'text') return
      paths.add(op.path)
      if (this.failed.has(index)) failedPaths.add(op.path)
    })
    const settled = [...paths].filter((path) => {
      const shadow = shadowFiles.get(path)
      return shadow !== undefined && !failedPaths.has(path) && shadow.content === liveFiles.get(path)?.content
    })
    if (settled.length === 0) return
    for (const path of settled) this.dropTextOps(path)
    await this.rebuild()
  }

  private async acceptTextNow(path: string, content: string): Promise<ApplyResult> {
    const shadowFile = snapshotProject(await this.current()).get(path)
    if (this.disposed) return refuse(CLOSED)
    const liveFile = snapshotProject(this.live).get(path)
    const unchanged = shadowFile?.content === liveFile?.content && storedForm(shadowFile) === storedForm(liveFile)
    if (!shadowFile || unchanged) return refuse(`${path} has no pending change`)
    const op = this.lastTextOp(path)?.op
    const command = op || this.touchedByWrite(path) ? undefined : this.commandBehind(path)
    if (command) return refuse(`accept or reject '${command.summary}'`)
    if (!liveFile) return refuse(`${path} exists only in pending changes; accept its creation first`)
    if (op && this.isConflict(op, liveFile.content)) {
      return refuse(`${path} was changed by the user after the agent wrote it; reject it or ask the agent to redo it`)
    }
    const whole = content === shadowFile.content
    const before = snapshotProject(this.live)
    const result = whole ? this.applyShadowFile(shadowFile, liveFile) : applyCodeText(this.live, liveFile.kind, content)
    if (!result.ok) return result
    this.markUnsaved(liveFile.kind)
    this.followOtherChanges(before, path)
    const accepted = this.liveContent(path)
    this.readBase.set(path, accepted)
    if (whole) {
      this.dropTextOps(path)
    } else {
      for (const o of this.ops) if (o.type === 'text' && o.path === path) o.baseLive = accepted
    }
    await this.rebuild()
    await this.dropSettledText()
    return { ok: true }
  }

  /** Puts `content` into the live project for a code file; what still differs stays pending. */
  acceptText(path: string, content: string): Promise<ApplyResult> {
    return this.exclusive(() => this.acceptTextNow(path, content))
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

  /** Follows a live change made by an accepted change, so it does not read as a user edit; `except` is left alone. */
  private rebase(before: Snapshot, after: Snapshot, except?: string): void {
    for (const path of changedPaths(before, after)) {
      if (path === except) continue
      const from = before.get(path)?.content
      const to = after.get(path)?.content
      for (const op of this.ops) if (op.type === 'text' && op.path === path && op.baseLive === from) op.baseLive = to
      if (this.readBase.has(path) && this.readBase.get(path) === from) this.readBase.set(path, to)
    }
  }

  /**
   * Runs `task` on the live project without opening an editor for what it creates: accepting a change changes the
   * project and leaves the open tabs as they are. A tab for anything that existed before the task still opens.
   */
  private withTabsKept<T>(task: () => T | Promise<T>): Promise<T> {
    const before = fileNames(this.live)
    const created = (name: string): boolean => !before.has(name) && this.live.getState().files[name] !== undefined
    return withoutOpeningEditors(this.live, created, task)
  }

  /**
   * Applies the parts of a grouped change to the live project in order. When a part after the first fails, the parts
   * before it stay applied and the rest stays pending as a change of its own, under the same id.
   */
  private async acceptPartsAt(index: number, op: CommandOp, parts: readonly CommandPart[]): Promise<ApplyResult> {
    const before = snapshotProject(this.live)
    let applied = 0
    let failure: string | undefined
    for (const part of parts) {
      const result = await this.withTabsKept(() => part.command.apply(this.live))
      if (this.disposed) return refuse(CLOSED)
      if (!result.ok) {
        failure = result.reason
        break
      }
      applied++
    }
    if (applied === 0) return refuse(failure ?? 'the change is empty')
    const group = op.command.group
    const rest = parts.slice(applied)
    if (rest.length > 0 && group) this.ops[index] = groupOp(op.command.id, group, rest)
    else this.ops.splice(index, 1)
    this.rebase(before, snapshotProject(this.live))
    await this.rebuild()
    if (failure === undefined) return { ok: true }
    return refuse(
      `${applied} of its ${parts.length} steps were applied and stay in the project; step ${applied + 1} failed ` +
        `(${failure}). The other ${rest.length} stay pending: reject them or ask the agent to redo them`,
    )
  }

  /** Applies the command at `index` to the live project and drops it from the pending changes. */
  private async acceptCommandAt(index: number): Promise<ApplyResult> {
    if (this.disposed) return refuse(CLOSED)
    const op = this.ops[index]
    if (!op || op.type !== 'command') return refuse('the change is not pending')
    if (op.parts) return this.acceptPartsAt(index, op, op.parts)
    const before = snapshotProject(this.live)
    const result = await this.withTabsKept(() => op.command.apply(this.live))
    if (this.disposed) return refuse(CLOSED)
    if (!result.ok) return result
    this.ops.splice(index, 1)
    this.rebase(before, snapshotProject(this.live))
    await this.rebuild()
    return { ok: true }
  }

  /** Applies the agent write at `index` alone, as it was written; later changes to the file stay pending. */
  private async acceptTextOpAt(index: number): Promise<ApplyResult> {
    if (this.disposed) return refuse(CLOSED)
    const op = this.ops[index]
    if (!op || op.type !== 'text') return refuse('the change is not pending')
    const failure = this.failed.get(index)
    if (failure !== undefined) return refuse(failure)
    const liveFile = snapshotProject(this.live).get(op.path)
    if (!liveFile) return refuse(`${op.path} no longer exists`)
    if (this.isConflict(op, liveFile.content)) {
      return refuse(
        `${op.path} was changed by the user after the agent wrote it; reject it or ask the agent to redo it`,
      )
    }
    const before = snapshotProject(this.live)
    const result = applyCodeText(this.live, liveFile.kind, op.content)
    if (!result.ok) return refuse(withPath(op.path, result.reason))
    this.followOtherChanges(before, op.path)
    const accepted = this.liveContent(op.path)
    this.ops.splice(index, 1)
    for (const later of this.ops) {
      if (later.type === 'text' && later.path === op.path && later.baseLive === op.baseLive) later.baseLive = accepted
    }
    this.readBase.set(op.path, accepted)
    await this.rebuild()
    return { ok: true }
  }

  /**
   * Applies a pending command to the live project. Changes are accepted in the order the agent made them: an earlier
   * command, or an earlier write to a file the review still lists, must be settled first. An earlier write to a file
   * the review no longer lists (renamed or deleted since) is accepted with the command.
   */
  acceptCommand(id: string): Promise<ApplyResult> {
    return this.exclusive(async () => {
      await this.dropSettledText()
      if (this.disposed) return refuse(CLOSED)
      const index = this.ops.findIndex((op) => op.type === 'command' && op.command.id === id)
      const op = this.ops[index]
      if (!op || op.type !== 'command') return refuse(`change ${id} is not pending`)
      const earlier = this.ops.slice(0, index)
      const command = earlier.find((o): o is CommandOp => o.type === 'command')
      if (command) return refuse(`accept or reject "${command.command.summary}" first; changes apply in order`)
      const listed = snapshotProject(await this.current())
      const text = earlier.find(
        (o, position): o is TextOp => o.type === 'text' && listed.has(o.path) && !this.failed.has(position),
      )
      if (text) return refuse(`accept or reject the changes to ${text.path} first; changes apply in order`)
      for (let left = earlier.length; left > 0; left--) {
        const result = await this.acceptTextOpAt(0)
        if (!result.ok) return result
      }
      return this.acceptCommandAt(0)
    })
  }

  /** Accepts the first pending change, as the agent made it. */
  private async acceptFirst(): Promise<ApplyResult> {
    const [op] = this.ops
    if (this.disposed || !op) return refuse(CLOSED)
    if (op.type === 'command') {
      const result = await this.acceptCommandAt(0)
      return result.ok || this.disposed ? result : refuse(`${op.command.summary}: ${result.reason}`)
    }
    if (this.failed.has(0) || this.ops.some((later) => later.type === 'command')) return this.acceptTextOpAt(0)
    const shadowFile = snapshotProject(await this.current()).get(op.path)
    if (this.disposed) return refuse(CLOSED)
    if (!shadowFile) return refuse(`${op.path} no longer exists`)
    if (shadowFile.content === this.liveContent(op.path)) {
      this.dropTextOps(op.path)
      await this.rebuild()
      return { ok: true }
    }
    const result = await this.acceptTextNow(op.path, shadowFile.content)
    return result.ok || this.disposed ? result : refuse(withPath(op.path, result.reason))
  }

  /** Accepts every pending change in the order the agent made them; stops at the first that does not apply. */
  acceptAll(): Promise<ApplyResult> {
    return this.exclusive(async () => {
      await this.dropSettledText()
      while (!this.disposed && this.ops.length > 0) {
        const result = await this.acceptFirst()
        if (!result.ok) return result
        // Lets the page draw between changes: a long list would otherwise freeze it until the last one.
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
      }
      return this.disposed ? refuse(CLOSED) : { ok: true }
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

  /** Drops the pending changes that no longer apply. */
  discardFailed(): Promise<void> {
    return this.exclusive(async () => {
      await this.current()
      while (this.failed.size > 0) {
        this.ops = this.ops.filter((_, index) => !this.failed.has(index))
        await this.rebuild()
      }
    })
  }
}

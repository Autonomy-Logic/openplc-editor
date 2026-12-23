import type { OpenPLCStore } from '../../store'
import { hasPendingAgentChanges, setAgentSessionEnder } from '../../store/slices/ai-shell'
import type { TabsProps } from '../../store/slices/tabs'
import { CreateEditorObjectFromTab } from '../../store/slices/tabs/utils'
import { selectIsEditingLocked } from '../../store/slices/workspace/selectors'
import { applyAcceptedHunks, computeHunks, type DiffHunk } from '../../utils/ai-diff-review'
import { buildPouDiff, type PouDiff, pouOfPath, withRungFrom } from '../pou-diff/pou-diff'
import { listProjectFiles } from '../save-actions'
import { AgentShell, type ShellResult } from './agent-shell'
import type { ApplyResult } from './apply-code-text'
import { AgentOverlay } from './overlay'
import { createShadowStore } from './shadow-store'

const REPUBLISH_DELAY_MS = 250

const CLOSED: ShellResult = { stdout: '', stderr: 'openplc: the project was closed\n', exitCode: 1 }

/** Why a review action is refused while the project is locked for editing, as during a debug session. */
export const REVIEW_LOCKED =
  'the project is locked while the debugger is open; accept or reject the agent changes after it closes'

const settlesWithCommand = (command: { summary: string }): ApplyResult => ({
  ok: false,
  reason: `accept or reject '${command.summary}'`,
})

/**
 * The agent's shell for one open project, and the review of what it changed. Every change is
 * published to the `aiShell` slice as soon as a command ends, so the review shows it live.
 */
export class AgentShellSession {
  readonly overlay: AgentOverlay
  readonly shell: AgentShell
  private timer: ReturnType<typeof setTimeout> | undefined
  private shadow: OpenPLCStore | undefined
  private readonly reviews = new Map<string, PouDiff | undefined>()
  private readonly unsubscribe: () => void
  private disposed = false

  constructor(private readonly store: OpenPLCStore) {
    this.overlay = new AgentOverlay(store)
    this.shell = new AgentShell(this.overlay)
    this.unsubscribe = store.subscribe(
      (state) => state.project,
      () => this.schedulePublish(),
    )
  }

  private schedulePublish(): void {
    if (this.disposed || !this.overlay.hasPending()) return
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.publish()
    }, REPUBLISH_DELAY_MS)
  }

  /** Runs one agent command; its changes are published when it ends. A finished session runs nothing. */
  async run(command: string): Promise<ShellResult> {
    if (this.disposed) return CLOSED
    const actions = this.store.getState().aiShellActions
    actions.setRunning(true)
    try {
      const result = await this.shell.run(command)
      return this.disposed ? CLOSED : result
    } finally {
      if (!this.disposed) {
        actions.setRunning(false)
        const hadChanges = hasPendingAgentChanges(this.store.getState())
        await this.publish()
        if (!hadChanges && hasPendingAgentChanges(this.store.getState()))
          this.store.getState().aiActions.setChatOpen(true)
      }
    }
  }

  /** Writes the pending changes to the `aiShell` slice. A finished session publishes nothing. */
  async publish(): Promise<void> {
    if (this.disposed) return
    const [changes, failures, shadow] = await Promise.all([
      this.overlay.textChanges(),
      this.overlay.failures(),
      this.overlay.shadowStore(),
    ])
    if (this.disposed) return
    this.shadow = shadow
    this.reviews.clear()
    this.store.getState().aiShellActions.setReview({
      textChanges: changes.map(({ path, live, shadow, conflict, saved, command }) => ({
        path,
        live,
        agent: shadow,
        ...(conflict ? { conflict } : {}),
        ...(saved ? { diagram: { live: saved.live, agent: saved.shadow } } : {}),
        ...(command ? { command } : {}),
      })),
      changeItems: this.overlay.pendingCommands().map(({ id, summary }) => ({ id, summary })),
      failures,
    })
  }

  /** Empties the agent's own folders (tests, scratchpad, attachments, /tmp), as a new conversation starts. */
  clearWorkFiles(): Promise<void> {
    return this.shell.enqueue(async () => {
      if (!this.disposed) await this.shell.fs.clearWorkFiles()
    })
  }

  /** Stops the shell command that is running and those waiting behind it; review actions already asked for still run. */
  cancelCommands(): void {
    this.shell.cancel()
  }

  /**
   * Runs a review action after the shell commands already queued, then publishes what is left to review. Refused,
   * leaving the project and the pending changes as they are, while the project is locked for editing.
   */
  private review(task: () => Promise<ApplyResult | void>): Promise<boolean> {
    return this.shell.enqueue(async () => {
      if (this.disposed) return false
      const actions = this.store.getState().aiShellActions
      if (selectIsEditingLocked(this.store.getState())) {
        actions.setError(REVIEW_LOCKED)
        return false
      }
      actions.setError(null)
      try {
        const result = await task()
        if (result && !result.ok) {
          if (!this.disposed) actions.setError(result.reason)
          return false
        }
        return true
      } finally {
        await this.publish()
      }
    })
  }

  private async change(path: string) {
    return (await this.overlay.textChanges()).find((change) => change.path === path)
  }

  /**
   * The review of the POU `pouName` as last published: the agent's version in a store of its own, with what changed
   * marked. Undefined when the POU has no pending change.
   */
  reviewOf(pouName: string): PouDiff | undefined {
    if (this.reviews.has(pouName)) return this.reviews.get(pouName)
    const change = this.store.getState().aiShell.textChanges.find((candidate) => pouOfPath(candidate.path) === pouName)
    const review = change && this.shadow ? buildPouDiff(this.store, this.shadow, change) : undefined
    this.reviews.set(pouName, review)
    return review
  }

  /** Accepts the agent's version of one Ladder rung, with the POU's declarations as the agent has them. */
  acceptRung(path: string, rungId: string): Promise<boolean> {
    return this.review(async () => {
      const change = await this.change(path)
      if (!change) return { ok: false, reason: `${path} has no pending change` }
      if (change.command) return settlesWithCommand(change.command)
      return this.overlay.acceptText(path, withRungFrom(change.live ?? '', change.shadow, rungId, true))
    })
  }

  /** Puts one Ladder rung of the agent's version back as the project has it; the other rungs stay pending. */
  rejectRung(path: string, rungId: string): Promise<boolean> {
    return this.review(async () => {
      const change = await this.change(path)
      if (!change) return { ok: false, reason: `${path} has no pending change` }
      if (change.command) return settlesWithCommand(change.command)
      await this.overlay.setPendingText(path, withRungFrom(change.shadow, change.live ?? '', rungId, false))
    })
  }

  /** The file of textual POU `pouName` in `base` with its body replaced. */
  private fileWithBody(base: OpenPLCStore, path: string, pouName: string, body: string): string | undefined {
    const scratch = createShadowStore(base)
    const pou = scratch.getState().project.data.pous.find((candidate) => candidate.name === pouName)
    if (!pou || typeof pou.body.value !== 'string') return undefined
    scratch
      .getState()
      .projectActions.updatePou({ name: pouName, content: { language: pou.body.language, value: body } })
    return listProjectFiles(scratch).find((spec) => spec.path === path)?.content
  }

  /** The hunks between the live and the agent body of a textual POU, as its editor shows them. */
  bodyHunks(pouName: string): DiffHunk[] {
    const body = this.reviewOf(pouName)?.body
    return body ? computeHunks(body.live, body.agent) : []
  }

  /** Accepts the hunk at `index` of `bodyHunks(pouName)` into the project; declarations stay as they are. */
  acceptBodyHunk(pouName: string, index: number): Promise<boolean> {
    return this.review(async () => {
      const review = this.reviewOf(pouName)
      const hunks = this.bodyHunks(pouName)
      const hunk = index >= 0 ? hunks[index] : undefined
      if (!review?.body || !hunk) return { ok: false, reason: `${pouName} changed; review it again` }
      const command = (await this.change(review.path))?.command
      if (command) return settlesWithCommand(command)
      const body = applyAcceptedHunks(review.body.live, review.body.agent, hunks, new Set([hunk.id]))
      const content = this.fileWithBody(this.store, review.path, pouName, body)
      if (content === undefined) return { ok: false, reason: `${pouName} has no text body` }
      return this.overlay.acceptText(review.path, content)
    })
  }

  /** Drops the hunk at `index` of `bodyHunks(pouName)` from the agent's version; the other hunks stay pending. */
  rejectBodyHunk(pouName: string, index: number): Promise<boolean> {
    return this.review(async () => {
      const review = this.reviewOf(pouName)
      const hunks = this.bodyHunks(pouName)
      if (!review?.body || !this.shadow || index < 0 || index >= hunks.length) {
        return { ok: false, reason: `${pouName} changed; review it again` }
      }
      const command = (await this.change(review.path))?.command
      if (command) return settlesWithCommand(command)
      const kept = new Set(hunks.filter((_, position) => position !== index).map((hunk) => hunk.id))
      const body = applyAcceptedHunks(review.body.live, review.body.agent, hunks, kept)
      const content = this.fileWithBody(this.shadow, review.path, pouName, body)
      if (content === undefined) return { ok: false, reason: `${pouName} has no text body` }
      await this.overlay.setPendingText(review.path, content)
    })
  }

  /** Accepts the agent's version of a file; a change that is the effect of a command is refused. */
  acceptFile(path: string): Promise<boolean> {
    return this.review(async () => {
      const change = await this.change(path)
      if (!change) return { ok: false, reason: `${path} has no pending change` }
      if (change.command) return settlesWithCommand(change.command)
      return this.overlay.acceptText(path, change.shadow)
    })
  }

  /** Drops the agent's writes to a file; a change that is the effect of a command is refused. */
  rejectFile(path: string): Promise<boolean> {
    return this.review(async () => {
      const change = await this.change(path)
      if (change?.command) return settlesWithCommand(change.command)
      if (change) await this.overlay.setPendingText(path, change.live ?? '')
    })
  }

  acceptItem(id: string): Promise<boolean> {
    return this.review(() => this.overlay.acceptCommand(id))
  }

  rejectItem(id: string): Promise<boolean> {
    return this.review(() => this.overlay.rejectCommand(id))
  }

  /** Accepts every change in the order the agent made them; stops at the first that does not apply. */
  acceptAll(): Promise<boolean> {
    return this.review(() => this.overlay.acceptAll())
  }

  /** Rejects every pending change; accepted changes stay. */
  rejectAll(): Promise<boolean> {
    return this.review(() => this.overlay.rejectAll())
  }

  /** Drops the pending changes that no longer apply to the project. */
  dismissFailures(): Promise<boolean> {
    return this.review(() => this.overlay.discardFailed())
  }

  /** Ends the session: its pending changes are dropped and it runs and publishes nothing from here on. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.unsubscribe()
    this.overlay.dispose()
    this.shell.cancel()
    this.store.getState().aiShellActions.reset()
  }
}

const sessions = new WeakMap<OpenPLCStore, AgentShellSession>()

/** The agent shell session of the project open in `store`, created on first use. */
export function agentShellSession(store: OpenPLCStore): AgentShellSession {
  let session = sessions.get(store)
  if (!session) {
    session = new AgentShellSession(store)
    sessions.set(store, session)
    setAgentSessionEnder(store, () => endAgentShellSession(store))
  }
  return session
}

/** Stops what the agent's shell is running for `store`; does nothing where no session was started. */
export function cancelAgentCommands(store: OpenPLCStore): void {
  sessions.get(store)?.cancelCommands()
}

/**
 * Ends the session and drops its pending changes. The project open and close flow calls it through
 * `aiShellActions.endSession`.
 */
export function endAgentShellSession(store: OpenPLCStore): void {
  sessions.get(store)?.dispose()
  sessions.delete(store)
  setAgentSessionEnder(store, undefined)
}

export const AGENT_REVIEW_TAB = 'Agent changes'

const POU_TAB_LANGUAGES = ['il', 'st', 'ld', 'sfc', 'fbd', 'python', 'cpp'] as const

function openTab(store: OpenPLCStore, tab: TabsProps): void {
  const state = store.getState()
  state.tabsActions.updateTabs(tab)
  const model = state.editorActions.getEditorFromEditors(tab.name) ?? CreateEditorObjectFromTab(tab)
  state.editorActions.addModel(model)
  state.editorActions.setEditor(model)
}

/**
 * Shows one changed file: a POU of the project opens in its own editor, which draws the changes in place; any other
 * file, a POU the agent created, or `view: 'text'`, opens the review tab on that file.
 */
export function openAgentChange(store: OpenPLCStore, path: string, view: 'editor' | 'text' = 'editor'): void {
  const state = store.getState()
  const pouName = pouOfPath(path)
  const pou = state.project.data.pous.find((candidate) => candidate.name === pouName)
  const language = POU_TAB_LANGUAGES.find((candidate) => candidate === pou?.body.language)
  if (view === 'editor' && pou && language) {
    openTab(store, {
      name: pou.name,
      path: `/data/pous/${pou.pouType}/${pou.name}`,
      elementType: { type: pou.pouType, language },
    })
    return
  }
  state.aiShellActions.selectPath(path)
  openTab(store, { name: AGENT_REVIEW_TAB, elementType: { type: 'agent-review' } })
}

/** Opens the first pending change, as the changes list does when it is clicked. */
export function openAgentReview(store: OpenPLCStore): void {
  const first = store.getState().aiShell.textChanges[0]
  if (first) openAgentChange(store, first.path)
}

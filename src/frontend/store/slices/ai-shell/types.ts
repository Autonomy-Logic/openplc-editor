/** A code file whose agent version differs from the live project. */
export type AgentTextChange = {
  path: string
  /** Live content; undefined while the file exists only in pending changes. */
  live: string | undefined
  agent: string
  /** Set when the user changed the file after the agent wrote it; accepting is refused. */
  conflict?: string
  /** A Ladder POU's diagrams as saved, live and agent, for the graphical diff. */
  diagram?: { live: string; agent: string }
  /** Set when the change is the effect of this pending command: a preview, accepted or rejected with the command. */
  command?: AgentChangeItem
}

/** A structure or configuration change made with an openplc command, described by the editor. */
export type AgentChangeItem = {
  id: string
  summary: string
}

export type AIShellSlice = {
  aiShell: {
    /** True while the agent's shell runs a command. */
    running: boolean
    /**
     * The review action (accept, reject) being applied to the project, or null: `all`, `item:<id>` for a command,
     * `file:<path>` for a file, `other` for a part of a file.
     */
    reviewing: string | null
    textChanges: AgentTextChange[]
    changeItems: AgentChangeItem[]
    /** Pending changes that no longer apply to the live project, with the reason. */
    failures: string[]
    /** Last review error shown to the user, cleared by the next review action. */
    error: string | null
    /** Counts the published reviews: what is derived from a review is rebuilt when it changes. */
    revision: number
    /** The changed file the review tab shows, for files with no editor of their own. */
    selectedPath: string | null
  }
  aiShellActions: AIShellActions
}

export type AIShellActions = {
  setRunning: (running: boolean) => void
  setReviewing: (reviewing: string | null) => void
  setReview: (review: { textChanges: AgentTextChange[]; changeItems: AgentChangeItem[]; failures: string[] }) => void
  setError: (error: string | null) => void
  selectPath: (path: string | null) => void
  reset: () => void
  /** Ends the agent session of this store's project, dropping its pending changes, and tells `onAgentSessionEnd`. */
  endSession: () => void
}

export const hasPendingAgentChanges = (state: AIShellSlice): boolean =>
  state.aiShell.running || state.aiShell.textChanges.length > 0 || state.aiShell.changeItems.length > 0

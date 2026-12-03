import type {
  Architecture,
  DebugTreeNode,
  FbInstanceInfo,
  Platform,
  PLCInstance,
  PlcLogs,
  PLCPou,
} from '../../../../middleware/shared/ports/types'

export type PlcFilters = {
  levels: {
    debug: boolean
    info: boolean
    warning: boolean
    error: boolean
  }
  searchTerm: string
  timestampFormat: 'full' | 'time' | 'none'
}

export type WorkspaceProjectTreeLeafType =
  | 'function'
  | 'function-block'
  | 'program'
  | 'data-type'
  | 'global-variable-list'
  | 'device'
  | 'resource'
  | 'server'
  | 'remote-device'
  | 'vendor-screen'
  | 'package-manager'
  | 'library-manager'
  | 'library-manifest'
  | 'user-management'
  | 'persistent-storage'
  | 'hmi-screen'
  | 'hmi-widget'
  | 'hmi-settings'
  | 'ethercat-device'
  | 'ethercat-module'
  | null

export type SystemConfigs = {
  OS: Platform
  arch: Architecture
  shouldUseDarkMode: boolean
  isWindowMaximized: boolean
}

export type WorkspaceState = {
  workspace: {
    editingState: 'save-request' | 'saved' | 'unsaved' | 'initial-state'
    systemConfigs: SystemConfigs
    recent: Array<{ lastOpenedAt: string; createdAt: string; path: string; name: string }>
    isCollapsed: boolean
    isModalOpen: Array<{ modalName: string; modalState: boolean }>
    discardChanges: boolean
    selectedProjectTreeLeaf: {
      label: string
      type: WorkspaceProjectTreeLeafType
    }
    close: {
      window: boolean
      app: boolean
    }
    isPlcLogsVisible: boolean
    plcLogs: PlcLogs
    plcLogsLastId: number | null
    plcFilters: PlcFilters
    isDebuggerVisible: boolean
    debuggerTargetIp: string | null
    debugCContent: string | null
    debugVariableIndexes: Map<string, number>
    debugBoolValues: Map<string, string>
    debugNonBoolValues: Map<string, string>
    debugForcedVariables: Map<string, boolean>
    debugTick: number
    debugVariableTree: Map<string, DebugTreeNode>
    debugExpandedNodes: Map<string, boolean>
    fbDebugInstances: Map<string, FbInstanceInfo[]>
    fbSelectedInstance: Map<string, string>
    /** Generated harness program the current library-debug session runs, added to the project's POUs; `null` otherwise. */
    debugHarness: { programPou: PLCPou; instances: PLCInstance[] } | null
    debugLocalMd5: string | null
    debugGraphList: string[]
    debugDataStale: boolean
    debugMd5Mismatch: { runtimeMd5: string; localMd5: string } | null
    /** Target's byte order for multi-byte variable values on the wire, detected from the MD5 response; defaults to `'le'`. */
    debugTargetEndian: 'le' | 'be'
    isProjectLoading: boolean
    projectLoadingMessage: string
    /** Whether the viewer may persist changes of the open project to the backend (save, commit, branch, stash, discard). */
    canEdit: boolean
    /**
     * Whether a build or debug saves the whole project first. False only on a
     * partner session that asked for it off; reset to true on project close.
     */
    autoSaveOnBuild: boolean
    /**
     * Whether the AI assistant (chat and inline completion) is offered for the
     * open project. False only on a session whose AI assistant is off; reset to
     * true on project close.
     */
    aiAssistantEnabled: boolean
    /** Whether the open project was retrieved from a device and has no user-chosen location yet; the user-initiated save waits for Save As. */
    isEphemeralProject: boolean
  }
}

export type WorkspaceResponse = {
  ok: boolean
  title?: string
  message?: string
}

export type WorkspaceActions = {
  setEditingState: (editingState: WorkspaceState['workspace']['editingState']) => void
  setRecent: (recent: WorkspaceState['workspace']['recent']) => void
  setSystemConfigs: (config: Partial<SystemConfigs>) => void
  setCloseWindow: (value: boolean) => void
  setCloseApp: (value: boolean) => void
  switchAppTheme: () => void
  toggleMaximizedWindow: () => void
  toggleCollapse: () => void
  toggleDiscardChanges: () => void
  setModalOpen: (modalName: string, modalState: boolean) => void
  setSelectedProjectTreeLeaf: (leaf: { label: string; type: WorkspaceProjectTreeLeafType }) => void
  clearWorkspace: () => void
  setPlcLogsVisible: (isVisible: boolean) => void
  setPlcLogs: (logs: PlcLogs) => void
  setPlcLogsLastId: (lastId: number | null) => void
  appendPlcLogs: (newLogs: PlcLogs) => void
  clearPlcLogs: () => void
  setPlcLevelFilter: (level: 'debug' | 'info' | 'warning' | 'error', enabled: boolean) => void
  setPlcSearchTerm: (term: string) => void
  setPlcTimestampFormat: (format: 'full' | 'time' | 'none') => void
  setDebuggerVisible: (isVisible: boolean) => void
  setDebuggerTargetIp: (targetIp: string | null) => void
  setDebugCContent: (content: string | null) => void
  setDebugVariableIndexes: (indexes: Map<string, number>) => void
  /** Merges polled values into both maps in a single store commit per poll cycle. */
  setDebugValues: (values: { boolValues?: Map<string, string>; nonBoolValues?: Map<string, string> }) => void
  setDebugForcedVariables: (forced: Map<string, boolean>) => void
  setDebugTick: (tick: number) => void
  setDebugVariableTree: (tree: Map<string, DebugTreeNode>) => void
  setDebugExpandedNodes: (expandedNodes: Map<string, boolean>) => void
  toggleDebugExpandedNode: (compositeKey: string) => void
  setFbDebugInstances: (instances: Map<string, FbInstanceInfo[]>) => void
  /** Install (or clear, with `null`) the session's harness overlay. */
  setDebugHarness: (harness: { programPou: PLCPou; instances: PLCInstance[] } | null) => void
  setFbSelectedInstance: (fbTypeName: string, key: string) => void
  setDebugLocalMd5: (md5: string | null) => void
  setDebugGraphList: (list: string[]) => void
  setDebugDataStale: (stale: boolean) => void
  setDebugMd5Mismatch: (mismatch: { runtimeMd5: string; localMd5: string } | null) => void
  setDebugTargetEndian: (endian: 'le' | 'be') => void
  clearDebugState: () => void
  clearFbDebugContext: () => void
  removeDebugVariable: (compositeKey: string) => void
  setProjectLoading: (isLoading: boolean, message?: string) => void
  setCanEdit: (value: boolean) => void
  setAutoSaveOnBuild: (value: boolean) => void
  setAiAssistantEnabled: (value: boolean) => void
  setIsEphemeralProject: (value: boolean) => void
}

export type WorkspaceSlice = WorkspaceState & {
  workspaceActions: WorkspaceActions
}

import { produce } from 'immer'
import { StateCreator } from 'zustand'

import type { DebugTreeNode, FbInstanceInfo, PlcLogs } from '../../../../middleware/shared/ports/types'
import { isV4Logs, LOG_BUFFER_CAP } from '../../../../middleware/shared/ports/types'
import { debugViewportKey } from '../../../utils/debug-polling-filter'
import type { DebugEditorViewport, WorkspaceSlice } from './types'

const createWorkspaceSlice: StateCreator<WorkspaceSlice, [], [], WorkspaceSlice> = (setState) => ({
  workspace: {
    editingState: 'initial-state',
    systemConfigs: {
      OS: '',
      arch: '',
      shouldUseDarkMode: false,
      isWindowMaximized: false,
    },
    recent: [],
    isCollapsed: false,
    isModalOpen: [],
    discardChanges: false,
    selectedProjectTreeLeaf: {
      label: '',
      type: null,
    },
    close: {
      window: false,
      app: false,
    },
    // PLC Logs
    isPlcLogsVisible: false,
    plcLogs: '',
    plcLogsLastId: null,
    plcFilters: {
      levels: { debug: true, info: true, warning: true, error: true },
      searchTerm: '',
      timestampFormat: 'full',
    },
    // Debug state
    isDebuggerVisible: false,
    isReviewOnly: false,
    debuggerTargetIp: null,
    debugCContent: null,
    debugVariableIndexes: new Map(),
    debugBoolValues: new Map(),
    debugNonBoolValues: new Map(),
    debugForcedVariables: new Map(),
    debugTick: 0,
    debugVariableTree: new Map(),
    debugExpandedNodes: new Map(),
    debugPanelVisibleKeys: [],
    debugEditorViewport: null,
    fbDebugInstances: new Map(),
    fbSelectedInstance: new Map(),
    debugHarness: null,
    debugLocalMd5: null,
    debugGraphList: [],
    debugMonitorKeys: [],
    monitoringDock: { isPreferred: false, isOpen: false },
    isMonitorLayoutUnsaved: false,
    debugDataStale: false,
    debugMd5Mismatch: null,
    debugTargetEndian: 'le',
    // Project loading state
    isProjectLoading: false,
    projectLoadingMessage: '',
    // Persist-permission flag (backend write access on the open project)
    canEdit: true,
    autoSaveOnBuild: true,
    aiAssistantEnabled: true,
    isEphemeralProject: false,
  },

  workspaceActions: {
    setEditingState: (editingState) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.editingState = editingState
        }),
      )
    },
    setSystemConfigs: (systemConfigsData) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.systemConfigs = { ...workspace.systemConfigs, ...systemConfigsData }
        }),
      )
    },
    setRecent: (recent) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.recent = recent
        }),
      )
    },
    setCloseApp: (value) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.close.app = value
        }),
      )
    },
    setCloseWindow: (value) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.close.window = value
        }),
      )
    },
    switchAppTheme: () => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.systemConfigs.shouldUseDarkMode = !workspace.systemConfigs.shouldUseDarkMode
        }),
      )
    },
    toggleMaximizedWindow: () => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.systemConfigs.isWindowMaximized = !workspace.systemConfigs.isWindowMaximized
        }),
      )
    },
    toggleCollapse: () => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.isCollapsed = !workspace.isCollapsed
        }),
      )
    },
    toggleDiscardChanges: () => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.discardChanges = !workspace.discardChanges
        }),
      )
    },
    setModalOpen: (modalName: string, modalState: boolean) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          const modalIndex = workspace.isModalOpen.findIndex((modal) => modal.modalName === modalName)
          if (modalIndex !== -1) {
            workspace.isModalOpen[modalIndex].modalState = modalState
          } else {
            workspace.isModalOpen.push({ modalName, modalState })
          }
        }),
      )
    },
    setSelectedProjectTreeLeaf: (selectedProjectTreeLeaf) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.selectedProjectTreeLeaf = selectedProjectTreeLeaf
        }),
      )
    },
    clearWorkspace: () => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          // A retrieved project's ephemeral marker belongs to the project, not
          // to the session. Leaving it set would make the NEXT project opened
          // refuse to save for a reason that no longer applies.
          workspace.isEphemeralProject = false
          workspace.editingState = 'initial-state'
          workspace.isMonitorLayoutUnsaved = false
          workspace.selectedProjectTreeLeaf = { label: '', type: null }
          workspace.isCollapsed = false
          workspace.isModalOpen = []
          workspace.isDebuggerVisible = false
          workspace.debuggerTargetIp = null
          workspace.debugCContent = null
          workspace.debugVariableIndexes = new Map()
          workspace.debugBoolValues = new Map()
          workspace.debugNonBoolValues = new Map()
          workspace.debugForcedVariables = new Map()
          workspace.debugTick = 0
          workspace.debugVariableTree = new Map()
          workspace.debugExpandedNodes = new Map()
          workspace.debugPanelVisibleKeys = []
          workspace.debugEditorViewport = null
          workspace.fbDebugInstances = new Map()
          workspace.fbSelectedInstance = new Map()
          workspace.debugHarness = null
          workspace.debugLocalMd5 = null
          workspace.debugGraphList = []
          workspace.debugMonitorKeys = []
          workspace.debugDataStale = false
          workspace.debugMd5Mismatch = null
          workspace.debugTargetEndian = 'le'
          workspace.isPlcLogsVisible = false
          workspace.plcLogs = ''
          workspace.plcLogsLastId = null
          workspace.plcFilters = {
            levels: { debug: true, info: true, warning: true, error: true },
            searchTerm: '',
            timestampFormat: 'full',
          }
          workspace.isProjectLoading = false
          workspace.projectLoadingMessage = ''
          workspace.canEdit = true
          workspace.autoSaveOnBuild = true
          workspace.aiAssistantEnabled = true
        }),
      )
    },
    // PLC Logs
    setPlcLogsVisible: (isVisible: boolean) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.isPlcLogsVisible = isVisible
        }),
      )
    },
    setPlcLogs: (logs: PlcLogs) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.plcLogs = logs
        }),
      )
    },
    setPlcLogsLastId: (lastId: number | null) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.plcLogsLastId = lastId
        }),
      )
    },
    appendPlcLogs: (newLogs: PlcLogs) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          if (isV4Logs(newLogs) && isV4Logs(workspace.plcLogs)) {
            const combined = [...workspace.plcLogs, ...newLogs]
            workspace.plcLogs = combined.length > LOG_BUFFER_CAP ? combined.slice(-LOG_BUFFER_CAP) : combined
          } else if (typeof newLogs === 'string' && typeof workspace.plcLogs === 'string') {
            workspace.plcLogs = workspace.plcLogs + newLogs
          } else {
            workspace.plcLogs = newLogs
          }
        }),
      )
    },
    clearPlcLogs: () => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.plcLogs = ''
          workspace.plcLogsLastId = null
        }),
      )
    },
    setPlcLevelFilter: (level: 'debug' | 'info' | 'warning' | 'error', enabled: boolean) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.plcFilters.levels[level] = enabled
        }),
      )
    },
    setPlcSearchTerm: (term: string) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.plcFilters.searchTerm = term
        }),
      )
    },
    setPlcTimestampFormat: (format: 'full' | 'time' | 'none') => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.plcFilters.timestampFormat = format
        }),
      )
    },
    // Debug actions
    setDebuggerVisible: (isVisible: boolean) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.isDebuggerVisible = isVisible
        }),
      )
    },
    setDebuggerTargetIp: (targetIp: string | null) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.debuggerTargetIp = targetIp
        }),
      )
    },
    setDebugCContent: (content: string | null) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.debugCContent = content
        }),
      )
    },
    setDebugVariableIndexes: (indexes: Map<string, number>) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.debugVariableIndexes = indexes
        }),
      )
    },
    setDebugValues: (values: { boolValues?: Map<string, string>; nonBoolValues?: Map<string, string> }) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          for (const [key, val] of values.boolValues ?? []) {
            workspace.debugBoolValues.set(key, val)
          }
          for (const [key, val] of values.nonBoolValues ?? []) {
            workspace.debugNonBoolValues.set(key, val)
          }
        }),
      )
    },
    setDebugForcedVariables: (forced: Map<string, boolean>) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.debugForcedVariables = forced
        }),
      )
    },
    setDebugTick: (tick: number) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.debugTick = tick
        }),
      )
    },
    setDebugVariableTree: (tree: Map<string, DebugTreeNode>) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.debugVariableTree = tree
        }),
      )
    },
    setDebugExpandedNodes: (expandedNodes: Map<string, boolean>) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.debugExpandedNodes = expandedNodes
        }),
      )
    },
    toggleDebugExpandedNode: (compositeKey: string) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          const currentValue = workspace.debugExpandedNodes.get(compositeKey) ?? false
          workspace.debugExpandedNodes.set(compositeKey, !currentValue)
        }),
      )
    },
    setDebugPanelVisibleKeys: (keys: string[]) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          const current = workspace.debugPanelVisibleKeys
          if (current.length === keys.length && current.every((key, i) => key === keys[i])) return
          workspace.debugPanelVisibleKeys = keys
        }),
      )
    },
    setDebugEditorViewport: (viewport: DebugEditorViewport | null) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          const current = workspace.debugEditorViewport
          if (current === viewport) return
          if (current && viewport && debugViewportKey(current) === debugViewportKey(viewport)) return
          workspace.debugEditorViewport = viewport
        }),
      )
    },
    setFbDebugInstances: (instances: Map<string, FbInstanceInfo[]>) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.fbDebugInstances = instances
        }),
      )
    },
    setDebugHarness: (harness) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.debugHarness = harness
        }),
      )
    },
    setFbSelectedInstance: (fbTypeName: string, key: string) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.fbSelectedInstance.set(fbTypeName, key)
        }),
      )
    },
    setDebugLocalMd5: (md5: string | null) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.debugLocalMd5 = md5
        }),
      )
    },
    setDebugGraphList: (list: string[]) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.debugGraphList = list
        }),
      )
    },
    setDebugMonitorKeys: (keys: string[]) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.debugMonitorKeys = keys
        }),
      )
    },
    setMonitoringDock: (dock) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.monitoringDock = dock
        }),
      )
    },
    setIsMonitorLayoutUnsaved: (isUnsaved) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.isMonitorLayoutUnsaved = isUnsaved
          if (isUnsaved && workspace.editingState !== 'save-request') workspace.editingState = 'unsaved'
        }),
      )
    },
    setDebugDataStale: (stale: boolean) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.debugDataStale = stale
        }),
      )
    },
    setDebugMd5Mismatch: (mismatch: { runtimeMd5: string; localMd5: string } | null) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.debugMd5Mismatch = mismatch
        }),
      )
    },
    setDebugTargetEndian: (endian) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.debugTargetEndian = endian
        }),
      )
    },
    clearDebugState: () => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.isDebuggerVisible = false
          workspace.debuggerTargetIp = null
          workspace.debugCContent = null
          workspace.debugVariableIndexes = new Map()
          workspace.debugBoolValues = new Map()
          workspace.debugNonBoolValues = new Map()
          workspace.debugForcedVariables = new Map()
          workspace.debugTick = 0
          workspace.debugVariableTree = new Map()
          workspace.debugExpandedNodes = new Map()
          workspace.debugPanelVisibleKeys = []
          workspace.debugEditorViewport = null
          workspace.fbDebugInstances = new Map()
          workspace.fbSelectedInstance = new Map()
          workspace.debugHarness = null
          workspace.debugLocalMd5 = null
          workspace.debugGraphList = []
          workspace.debugMonitorKeys = []
          workspace.debugDataStale = false
          workspace.debugMd5Mismatch = null
          workspace.debugTargetEndian = 'le'
        }),
      )
    },
    clearFbDebugContext: () => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.fbDebugInstances = new Map()
          workspace.fbSelectedInstance = new Map()
        }),
      )
    },
    removeDebugVariable: (compositeKey: string) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.debugVariableIndexes.delete(compositeKey)
          workspace.debugBoolValues.delete(compositeKey)
          workspace.debugNonBoolValues.delete(compositeKey)
          workspace.debugForcedVariables.delete(compositeKey)
          workspace.debugVariableTree.delete(compositeKey)
          workspace.debugExpandedNodes.delete(compositeKey)
        }),
      )
    },
    setProjectLoading: (isLoading: boolean, message?: string) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.isProjectLoading = isLoading
          workspace.projectLoadingMessage = message ?? ''
        }),
      )
    },
    setCanEdit: (value: boolean) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.canEdit = value
        }),
      )
    },
    setAutoSaveOnBuild: (value: boolean) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.autoSaveOnBuild = value
        }),
      )
    },
    setAiAssistantEnabled: (value: boolean) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.aiAssistantEnabled = value
        }),
      )
    },
    setIsEphemeralProject: (value: boolean) => {
      setState(
        produce(({ workspace }: WorkspaceSlice) => {
          workspace.isEphemeralProject = value
        }),
      )
    },
  },
})

export { createWorkspaceSlice }

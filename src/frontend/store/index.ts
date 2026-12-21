import { enableMapSet } from 'immer'
import { subscribeWithSelector } from 'zustand/middleware'
import { createStore } from 'zustand/vanilla'

enableMapSet()

import type { AIFeatureConfig } from '../../middleware/shared/ports/types'
import type { AISlice } from './slices/ai'
import { createAISliceFactory } from './slices/ai'
import type { AIShellSlice } from './slices/ai-shell'
import { createAIShellSlice } from './slices/ai-shell'
import type { ConsoleSlice } from './slices/console'
import { createConsoleSlice } from './slices/console'
import type { DeviceSlice } from './slices/device'
import { createDeviceSlice } from './slices/device'
import type { EditorSlice } from './slices/editor'
import { createEditorSlice } from './slices/editor'
import type { FBDFlowSlice } from './slices/fbd'
import { createFBDFlowSlice } from './slices/fbd'
import type { FileSlice } from './slices/file'
import { createFileSlice } from './slices/file'
import type { HistorySlice } from './slices/history'
import { createHistorySlice } from './slices/history'
import type { HmiDesignerSlice } from './slices/hmi-designer'
import { createHmiDesignerSlice } from './slices/hmi-designer'
import type { LadderFlowSlice } from './slices/ladder'
import { createLadderFlowSlice } from './slices/ladder'
import type { LibrarySlice } from './slices/library'
import { createLibrarySlice } from './slices/library'
import type { ModalSlice } from './slices/modal'
import { createModalSlice } from './slices/modal'
import type { PrintSlice } from './slices/print'
import { createPrintSlice } from './slices/print'
import type { ProjectSlice } from './slices/project'
import { createProjectSlice } from './slices/project'
import type { ReadmeSlice } from './slices/readme'
import { createReadmeSlice } from './slices/readme'
import type { RuntimeProvisioningSlice } from './slices/runtime-provisioning'
import { createRuntimeProvisioningSlice } from './slices/runtime-provisioning'
import type { SearchSlice } from './slices/search'
import { createSearchSlice } from './slices/search'
import type { SfcBlocksSlice } from './slices/sfc'
import { createSfcBlocksSlice } from './slices/sfc'
import type { SharedSlice } from './slices/shared'
import { createSharedSlice } from './slices/shared'
import type { TabsSlice } from './slices/tabs'
import { createTabsSlice } from './slices/tabs'
import type { VersionControlSlice } from './slices/version-control'
import { createVersionControlSlice } from './slices/version-control'
import type { WebRTCSlice } from './slices/webrtc'
import { createWebRTCSlice } from './slices/webrtc'
import type { WorkspaceSlice } from './slices/workspace'
import { createWorkspaceSlice } from './slices/workspace'

export type RootState = AISlice &
  ConsoleSlice &
  DeviceSlice &
  EditorSlice &
  FBDFlowSlice &
  FileSlice &
  HistorySlice &
  HmiDesignerSlice &
  LadderFlowSlice &
  LibrarySlice &
  ModalSlice &
  PrintSlice &
  ProjectSlice &
  ReadmeSlice &
  AIShellSlice &
  RuntimeProvisioningSlice &
  SearchSlice &
  SfcBlocksSlice &
  SharedSlice &
  TabsSlice &
  VersionControlSlice &
  WebRTCSlice &
  WorkspaceSlice

/**
 * Configuration for store initialization.
 * Allows the composition root to inject platform-specific initial state.
 */
export interface StoreConfig {
  /** AI feature configuration from platform environment */
  ai?: AIFeatureConfig
}

export function createOpenPLCStore(config: StoreConfig = {}) {
  return createStore<RootState>()(
    subscribeWithSelector((...a) => ({
      ...createAISliceFactory(config.ai)(...a),
      ...createConsoleSlice(...a),
      ...createDeviceSlice(...a),
      ...createEditorSlice(...a),
      ...createFBDFlowSlice(...a),
      ...createFileSlice(...a),
      ...createHistorySlice(...a),
      ...createHmiDesignerSlice(...a),
      ...createLadderFlowSlice(...a),
      ...createLibrarySlice(...a),
      ...createModalSlice(...a),
      ...createPrintSlice(...a),
      ...createProjectSlice(...a),
      ...createReadmeSlice(...a),
      ...createAIShellSlice(...a),
      ...createRuntimeProvisioningSlice(...a),
      ...createSearchSlice(...a),
      ...createSfcBlocksSlice(...a),
      ...createSharedSlice(...a),
      ...createTabsSlice(...a),
      ...createVersionControlSlice(...a),
      ...createWebRTCSlice(...a),
      ...createWorkspaceSlice(...a),
    })),
  )
}

export type OpenPLCStore = ReturnType<typeof createOpenPLCStore>

export { OpenPLCStoreProvider, useOpenPLCStore, useOpenPLCStoreApi } from './context'

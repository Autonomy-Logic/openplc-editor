import type { RawProjectFile } from '../../../../middleware/shared/ports/project-port'
import type {
  DeviceConfiguration,
  DevicePin,
  PLCDataType,
  PLCProjectData,
  PLCVariable,
  ProjectMeta,
} from '../../../../middleware/shared/ports/types'
import type { HmiElementKind, HmiReferenceLocation } from '../../../../middleware/shared/utils/hmi/references'
import type { DataTypeReferenceImpactAnalysis } from '../../../utils/data-type-references/types'
import type { ReferenceImpactAnalysis } from '../../../utils/variable-references/types'
import type { AISlice } from '../ai'
import type { AIShellSlice } from '../ai-shell'
import type { ConsoleSlice } from '../console'
import type { DeviceSlice } from '../device'
import type { EditorSlice } from '../editor'
import type { FBDFlowSlice } from '../fbd'
import type { FileSlice } from '../file'
import type { HistorySlice } from '../history'
import type { HmiDesignerSlice } from '../hmi-designer'
import type { LadderFlowSlice } from '../ladder'
import type { LibrarySlice } from '../library'
import type { ModalSlice } from '../modal'
import type { ProjectSlice } from '../project'
import type { RuntimeProvisioningSlice } from '../runtime-provisioning'
import type { SearchSlice } from '../search'
import type { SfcBlock, SfcBlocksSlice } from '../sfc'
import type { TabsSlice } from '../tabs'
import type { VersionControlSlice } from '../version-control'
import type { WorkspaceSlice } from '../workspace'
import type { LinkedPou, LinkedRevert } from './linked-pous'

export type SharedRootState = AISlice &
  AIShellSlice &
  HmiDesignerSlice &
  ProjectSlice &
  FileSlice &
  EditorSlice &
  TabsSlice &
  LibrarySlice &
  WorkspaceSlice &
  ModalSlice &
  SearchSlice &
  ConsoleSlice &
  DeviceSlice &
  FBDFlowSlice &
  LadderFlowSlice &
  HistorySlice &
  VersionControlSlice &
  RuntimeProvisioningSlice &
  // Optional: stores without the SFC slice.
  Partial<SfcBlocksSlice> &
  SharedSlice

export type SharedResponse = {
  ok: boolean
  title?: string
  message?: string
}

export type PouHistorySnapshot = {
  variables: PLCVariable[]
  /** POU body; `null` for data type snapshots (`dataTypes` carries the state instead). */
  body: unknown
  globalVariables?: PLCVariable[]
  ladderFlow?: unknown
  fbdFlow?: unknown
  /** Other POUs the same edit changed (the blocks of a renamed step), restored with it. */
  linkedPous?: Record<string, LinkedPou>
  /** The rename that turns those POUs back into this snapshot's code, used for one edited since. */
  linkedRevert?: LinkedRevert
  /** Set when the history key is a data type instead of a POU. Always a
   *  single element today — the array shape mirrors `HistorySnapshot.dataTypes`. */
  dataTypes?: PLCDataType[]
}

export type PouHistory = {
  past: PouHistorySnapshot[]
  future: PouHistorySnapshot[]
  /** Depth of the past stack when the file was last saved. null = never saved or diverged. */
  savedAtDepth: number | null
}

export type PouActions = {
  create: (args: {
    type: 'program' | 'function' | 'function-block'
    name: string
    language: 'il' | 'st' | 'ld' | 'sfc' | 'fbd' | 'python' | 'cpp'
  }) => SharedResponse
  deleteRequest: (name: string) => void
  delete: (name: string) => SharedResponse
  rename: (oldName: string, newName: string) => SharedResponse
  duplicate: (sourceName: string, newName: string) => SharedResponse
}

export type DatatypeRenameResponse = SharedResponse & {
  /** True when the user declined the reference-impact modal — a user choice, not an error. */
  cancelled?: boolean
}

/** A rename waiting on the reference-impact modal. `resolve` releases the
 *  `datatypeActions.rename` await; the modal fires it via
 *  `datatypeActions.respondToPendingRename`. */
export type PendingDatatypeRename = {
  oldName: string
  newName: string
  impact: DataTypeReferenceImpactAnalysis
  resolve: (confirmed: boolean) => void
}

/** A delete waiting on the reference-impact modal. Nothing awaits it, so
 *  no resolver: confirm runs `datatypeActions.delete`, cancel drops it. */
export type PendingDatatypeDelete = {
  name: string
  impact: DataTypeReferenceImpactAnalysis
}

/** Global Variable Lists — the object CODESYS calls a GVL. */
export type GlobalVariableListActions = {
  /** Create the list and open its tab, as every other + button element does. */
  create: (name: string) => SharedResponse
  /** Ask for confirmation; the modal calls `delete`. */
  deleteRequest: (name: string) => void
  delete: (name: string) => void
  rename: (oldName: string, newName: string) => SharedResponse
  duplicate: (sourceName: string, newName: string) => SharedResponse
}

export type DatatypeActions = {
  create: (args: { name: string; derivation: 'array' | 'enumerated' | 'structure' }) => SharedResponse
  /** Opens the confirm modal — or the reference-impact modal when the type is still referenced. */
  deleteRequest: (name: string) => void
  /** Unconditional; the reference gate lives in `deleteRequest`. */
  delete: (name: string) => SharedResponse
  /** Async: a rename of a referenced type awaits the impact modal before
   *  propagating the new name into every reference. Cancel = no state change. */
  rename: (oldName: string, newName: string) => Promise<DatatypeRenameResponse>
  /** Confirm (`true`) or cancel (`false`) the pending rename's impact modal. */
  respondToPendingRename: (confirmed: boolean) => void
  /** Confirm (`true`) or cancel (`false`) the pending delete's impact modal. */
  respondToPendingDelete: (confirmed: boolean) => void
  duplicate: (sourceName: string, newName: string) => SharedResponse
}

/** A rename of a referenced screen or widget block waiting on the reference-impact modal. `resolve(true)` renames
 *  the references too, `resolve(false)` leaves them as they are, `resolve(null)` abandons the rename. */
export type PendingHmiRename = {
  kind: HmiElementKind
  oldName: string
  newName: string
  impact: ReferenceImpactAnalysis<HmiReferenceLocation>
  resolve: (renameReferences: boolean | null) => void
}

/** Screens and widget blocks (`hmi/`). */
export type HmiActions = {
  /**
   * Creates it from its template, or from `source`, and opens its tab unless `background`; the first one also creates
   * HMI Settings.
   */
  create: (kind: HmiElementKind, name: string, options?: { source?: string; background?: boolean }) => SharedResponse
  deleteRequest: (kind: HmiElementKind, name: string) => void
  delete: (kind: HmiElementKind, name: string) => SharedResponse
  /**
   * Async: when other files or HMI Settings refer to it, the impact modal asks whether to rename them too. A second
   * rename while one awaits the modal is refused.
   */
  rename: (kind: HmiElementKind, oldName: string, newName: string) => Promise<SharedResponse>
  /**
   * Answers the pending rename's impact modal: `true` renames the references, `false` keeps them, `null` cancels the
   * rename.
   */
  respondToPendingRename: (renameReferences: boolean | null) => void
  duplicate: (kind: HmiElementKind, sourceName: string, newName: string) => SharedResponse
  /** Opens the HMI Settings tab. */
  openSettings: () => void
}

export type ServerActions = {
  create: (args: { name: string; protocol: 'modbus-tcp' | 's7comm' | 'ethernet-ip' | 'opcua' }) => SharedResponse
  deleteRequest: (name: string) => void
  delete: (name: string) => SharedResponse
  rename: (oldName: string, newName: string) => SharedResponse
  duplicate: (sourceName: string, newName: string) => SharedResponse
}

export type RemoteDeviceActions = {
  create: (args: { name: string; protocol: 'modbus-tcp' | 'ethernet-ip' | 'ethercat' | 'profinet' }) => SharedResponse
  deleteRequest: (name: string) => void
  delete: (name: string) => SharedResponse
  rename: (oldName: string, newName: string) => SharedResponse
  /** The copy gets fresh ids and no alias/address bindings — see the implementation. */
  duplicate: (sourceName: string, newName: string) => SharedResponse
}

export type EtherCATDeviceActions = {
  delete: (busName: string, deviceId: string) => SharedResponse
  rename: (busName: string, deviceId: string, newName: string) => SharedResponse
  /** Delete a module slotted into a modular coupler. The coupler and every
   *  other module on it stay put; only the one module is removed. */
  deleteModule: (busName: string, deviceId: string, moduleId: string) => SharedResponse
}

export type SnapshotActions = {
  pushToHistory: (pouName: string, snapshot: PouHistorySnapshot) => void
  /** Moves the history of `oldName` to `newName`, and renames it where other histories carry it as a linked POU. */
  renameHistory: (oldName: string, newName: string) => void
  /** Drops the POU `name` from the linked POUs of every history, so undo never writes into a POU that reuses it. */
  forgetLinked: (name: string) => void
  /** Records the current code of the linked POUs of `pouName`'s last snapshot as what its edit produced. */
  recordLinkedExpected: (pouName: string) => void
  markSaved: (pouName: string) => void
  markAllSaved: (except?: readonly string[]) => void
  /** @returns `false` when the POU's graphical body is stale, so history was left untouched. */
  undo: (pouName: string) => boolean
  /** @returns `false` when the POU's graphical body is stale, so history was left untouched. */
  redo: (pouName: string) => boolean
}

export type OpenProjectResponseData = {
  meta: ProjectMeta
  projectData: PLCProjectData
  deviceConfiguration?: DeviceConfiguration
  /** Pin mappings parsed from disk. The store accepts both shapes
   *  (per-board dict and legacy flat array); see
   *  `DeviceActions.setDeviceDefinitions` for the migration. */
  devicePinMapping?: DevicePin[] | Record<string, DevicePin[]>
  /** Warnings from parsing (e.g. dropped files that failed validation).
   *  Recoverable: the project opens normally and these surface in the Console. */
  warnings?: string[]
  /** Non-empty opens the project empty and read-only. */
  fatalErrors?: string[]
  /** The action and transition blocks of the SFC POUs; each one is also a POU of `projectData`. */
  sfcBlocks?: SfcBlock[]
  /** `datatypes/*.dt` files that failed to parse on load, preserved
   *  raw so the save flow echoes them back verbatim. */
  unparsedDataTypeFiles?: RawProjectFile[]
  /** True when the project still carries its data types inline in
   *  `project.json` with no `datatypes/*.dt` on disk and still owes a migration. */
  dataTypesNeedMigration?: boolean
  /** Keyed by relative path; echoed back verbatim for unedited files. */
  rawLoadedFiles?: Record<string, string>
  /** `false` puts the workspace in read-only mode; absent means desktop/dev-local, which stay unrestricted. */
  canEdit?: boolean
  /** `false` skips the save before a build or debug; only a partner session sends it. Absent means `true`. */
  autoSaveOnBuild?: boolean
  /** `false` hides the AI assistant; only a session whose AI assistant is off sends it. Absent means `true`. */
  aiAssistantEnabled?: boolean
}

export type SharedWorkspaceActions = {
  /** Mark a file as unsaved and set workspace editingState to 'unsaved'. */
  handleFileAndWorkspaceSavedState: (name: string) => void
  /** Check save state, show modal if unsaved, or close the file. */
  closeFile: (name: string) => { success: boolean }
  /** Remove a tab and select the next one. Does NOT check save state. */
  forceCloseFile: (name: string) => { success: boolean }
  /** `{ pendingConfirmation: true }` means the modal was opened, so the caller can defer post-close work
   *  (e.g. host navigation) until it resolves. */
  closeProject: () => { pendingConfirmation: boolean }
  /** The rule `closeProject` applies, for a caller that replaces the project instead of closing it. */
  hasUnsavedChanges: () => boolean
  /** Reset all slice state for project close. */
  clearStatesOnCloseProject: () => void
  /**
   * Loads an opened project. Every LD POU opens in the current layout and stays in it, issues only reported; a POU
   * converted to that layout is marked updated, so the next save writes it back.
   */
  handleOpenProjectResponse: (data: OpenProjectResponseData) => void
  /** Shared tail of both platforms' retrieve adapters: load the project with the current
   *  `workspace.aiAssistantEnabled`, and mark it as having no location the user chose. */
  openRetrievedProject: (data: OpenProjectResponseData) => void
}

export type SharedSlice = {
  undoRedo: Record<string, PouHistory>
  pendingDatatypeRename: PendingDatatypeRename | null
  pendingDatatypeDelete: PendingDatatypeDelete | null
  pendingHmiRename: PendingHmiRename | null
  pouActions: PouActions
  datatypeActions: DatatypeActions
  globalVariableListActions: GlobalVariableListActions
  serverActions: ServerActions
  hmiActions: HmiActions
  remoteDeviceActions: RemoteDeviceActions
  ethercatDeviceActions: EtherCATDeviceActions
  snapshotActions: SnapshotActions
  sharedWorkspaceActions: SharedWorkspaceActions
}

import {
  HMI_SETTINGS_PATH,
  hmiScreenPath,
  hmiWidgetPath,
  readHmiFiles,
  writeHmiFiles,
} from '@root/middleware/shared/utils/hmi/project-files'

import type { PlatformCapabilities } from '../../middleware/shared/ports/platform-capabilities'
import type {
  ProjectPort,
  RawProjectFile,
  SaveResult,
  WriteProjectFiles,
} from '../../middleware/shared/ports/project-port'
import type { PLCDataType, PLCMonitorLayout, PLCPou, PLCVariable } from '../../middleware/shared/ports/types'
import type { SfcBlock } from '../../middleware/shared/utils/sfc-layout/blocks'
import type { OpenPLCStore, RootState } from '../store'
import type { LadderFlowType } from '../store/slices/ladder'
import { validateVariableSet } from '../store/slices/project/validation/variables'
import { flushFlowWriteBacks } from '../store/slices/shared/flow-writeback'
import { buildTypeContext, parseIecStringToVariables } from '../utils/generate-iec-string-to-variables'
import { generateIecVariablesToString } from '../utils/generate-iec-variables-to-string'
import { syncNodesWithVariables, syncNodesWithVariablesFBD } from '../utils/graphical/sync-nodes-with-variables'
import { librariesUsedByProject } from '../utils/library-usage'
import { notifyNoWritePermission } from '../utils/notify-no-write-permission'
import { parseDataTypeFromText } from '../utils/PLC/data-type-declarations'
import { serializeDataTypeToText } from '../utils/PLC/data-type-serializer'
import { parseGraphicalPouFromString, parseTextualPouFromString } from '../utils/PLC/pou-text-parser'
import { serializePouToText } from '../utils/PLC/pou-text-serializer'
import {
  emptiedSfcFolders,
  parseSfcBlockFromString,
  parseSfcPouFromString,
  pouRelativePath,
  serializeSfcBlockToString,
} from '../utils/PLC/sfc-pou-text'
import { carryEditorMetadata } from '../utils/PLC/variable-metadata'
import { collectDebugVariables, sanitizePou } from '../utils/save-project'
import { toast } from '../utils/toast'
import { pickContentForSave } from '../utils/version-control-content'
import { serializeOwnedSlice } from '../utils/vpp/owned-slice'
import {
  collectLinkedScreenKeys,
  IO_MAPPING_KEY,
  linkedScreenNames,
  serializeOutsideIoMapping,
} from '../utils/vpp/persistence-keys'
import { isSaveBlockedByEndedSession, resumeSaveAfterEdgeSignIn } from './resume-save-after-sign-in'
import { executeSaveProjectAs } from './save-project-as'

/** Join path segments with forward slashes (platform-agnostic, works with Node's fs on all OSes). */
const joinPath = (...parts: string[]): string => parts.join('/').replace(/\/+/g, '/')

type StoreState = RootState

export type ProjectFileCategory =
  | 'pou'
  | 'server'
  | 'remote-device'
  | 'device-config'
  | 'pin-mapping'
  | 'project-json'
  | 'library-manifest'
  | 'data-type'
  | 'hmi'

export type ProjectFileSpec = {
  path: string
  content: string
  category: ProjectFileCategory
}

function buildProjectJsonContent(state: StoreState): string {
  const { project } = state
  const debugVariables = collectDebugVariables(project.data.configurations.resource.globalVariables, project.data.pous)
  // Declared refs, plus what the POUs actually instantiate. A project saved before blocks
  // wrote their library into `project.libraries` gets the entry here, on the side that has
  // the library installed, so the other side finally has something to warn about.
  const declared = project.data.libraries ?? []
  const derived = librariesUsedByProject(project.data.pous, state.libraries.system, state.bundledLibraryNames)
    .filter((name) => !declared.some((ref) => ref.name === name))
    .flatMap((name) => {
      const owner = state.libraries.system.find((library) => library.name === name)
      return owner ? [{ name, version: owner.version }] : []
    })
  // Alphabetical order keeps diffs stable.
  const libraries = [...declared, ...derived].sort((a, b) => a.name.localeCompare(b.name))
  // A re-saved library must round-trip as `plc-library`, not silently downgrade to `plc-project`.
  const metaType: 'plc-project' | 'plc-library' = project.meta.type === 'plc-library' ? 'plc-library' : 'plc-project'
  // vppExtensions is opaque: packages with no screen payloads are pruned so dead package ids do
  // not accrete across install/uninstall cycles, and a project that has never used a VPP
  // extension stays byte-identical with its baseline shape.
  const rawVppExtensions = project.data.vppExtensions
  const prunedVppExtensions = rawVppExtensions
    ? Object.fromEntries(Object.entries(rawVppExtensions).filter(([, screens]) => Object.keys(screens).length > 0))
    : undefined
  const hasVppExtensions = prunedVppExtensions !== undefined && Object.keys(prunedVppExtensions).length > 0
  // A project with no monitor table stays byte-identical with its baseline shape.
  const monitor = project.data.monitor
  const hasMonitor = monitor !== undefined && monitor.tables.length > 0
  return JSON.stringify(
    {
      meta: { name: project.meta.name, type: metaType },
      data: {
        // Types now live in datatypes/<Name>.dt; the empty array clears the inline copy on first save.
        dataTypes: [],
        // GVLs have no file of their own — project.json is their only persistence.
        globalVariableLists: project.data.globalVariableLists ?? [],
        pous: [],
        configuration: project.data.configurations,
        libraries,
        debugVariables,
        ...(hasMonitor ? { monitor } : {}),
        ...(hasVppExtensions ? { vppExtensions: prunedVppExtensions } : {}),
      },
    },
    null,
    2,
  )
}

function buildPouSpec(pou: PLCPou, state: StoreState): ProjectFileSpec {
  const editorModel = state.editorActions.getEditorFromEditors(pou.name)
  const sanitized = sanitizePou(
    pou,
    editorModel ?? undefined,
    buildTypeContext(state.project.data.pous, state.project.data.dataTypes, state.libraries),
  )
  const block = state.sfcBlocks.find((candidate) => candidate.name === pou.name)
  return {
    path: pouRelativePath(pou, state.project.data.pous, state.sfcBlocks),
    content: block ? serializeSfcBlockToString(sanitized, block.kind, block.pou) : serializePouToText(sanitized),
    category: 'pou',
  }
}

function buildDataTypeSpec(dt: PLCDataType): ProjectFileSpec {
  return {
    path: `datatypes/${dt.name}.dt`,
    content: serializeDataTypeToText(dt),
    category: 'data-type',
  }
}

function* iterateProjectFiles(state: StoreState): Generator<ProjectFileSpec> {
  const { project, deviceDefinitions } = state
  const isLibrary = project.meta.type === 'plc-library'

  for (const pou of project.data.pous) {
    yield buildPouSpec(pou, state)
  }

  for (const dt of project.data.dataTypes) {
    yield buildDataTypeSpec(dt)
  }
  // Echo back unparsed .dt files verbatim; a parsed type claiming the same path wins.
  for (const f of state.unparsedDataTypeFiles) {
    if (project.data.dataTypes.some((dt) => `datatypes/${dt.name}.dt` === f.relativePath)) continue
    yield { path: f.relativePath, content: f.content, category: 'data-type' }
  }

  if (!isLibrary) {
    for (const s of project.data.servers ?? []) {
      yield {
        path: `devices/servers/${s.name}.json`,
        content: JSON.stringify(s, null, 2),
        category: 'server',
      }
    }

    for (const d of project.data.remoteDevices ?? []) {
      yield {
        path: `devices/remote/${d.name}.json`,
        content: JSON.stringify(d, null, 2),
        category: 'remote-device',
      }
    }

    for (const f of writeHmiFiles(project.data.hmi)) {
      yield { path: f.relativePath, content: f.content, category: 'hmi' }
    }

    yield {
      path: 'devices/configuration.json',
      content: JSON.stringify(deviceDefinitions.configuration, null, 2),
      category: 'device-config',
    }

    yield {
      path: 'devices/pin-mapping.json',
      // Serialise the full per-board dict so switching boards doesn't lose the other board's pin work.
      content: JSON.stringify(deviceDefinitions.pinMapping.pinsByBoard, null, 2),
      category: 'pin-mapping',
    }
  }

  yield {
    path: 'project.json',
    content: buildProjectJsonContent(state),
    category: 'project-json',
  }

  if (isLibrary)
    for (const widget of project.data.hmi?.widgets ?? [])
      yield { path: hmiWidgetPath(widget.name), content: widget.source, category: 'hmi' }

  if (isLibrary && typeof project.data.libraryManifest === 'string') {
    yield {
      path: 'library.json',
      content: project.data.libraryManifest,
      category: 'library-manifest',
    }
  }
}

function serializeProjectFile(
  fileName: string,
  file: { type: string | null; filePath: string },
  state: StoreState,
): ProjectFileSpec[] {
  const { project, deviceDefinitions } = state
  const isPouType = file.type === 'program' || file.type === 'function' || file.type === 'function-block'

  if (isPouType) {
    const pou = project.data.pous.find((p) => p.name === fileName)
    return pou ? [buildPouSpec(pou, state)] : []
  }

  if (file.type === 'device') {
    return [
      {
        path: 'devices/configuration.json',
        content: JSON.stringify(deviceDefinitions.configuration, null, 2),
        category: 'device-config',
      },
      {
        path: 'devices/pin-mapping.json',
        content: JSON.stringify(deviceDefinitions.pinMapping.pinsByBoard, null, 2),
        category: 'pin-mapping',
      },
    ]
  }

  if (file.type === 'server') {
    const server = project.data.servers?.find((s) => s.name === fileName)
    if (!server) return []
    return [{ path: `devices/servers/${fileName}.json`, content: JSON.stringify(server, null, 2), category: 'server' }]
  }

  if (file.type === 'remote-device') {
    const device = project.data.remoteDevices?.find((d) => d.name === fileName)
    if (!device) return []
    return [
      {
        path: `devices/remote/${fileName}.json`,
        content: JSON.stringify(device, null, 2),
        category: 'remote-device',
      },
    ]
  }

  if (file.type === 'ethercat-device') {
    const bus = project.data.remoteDevices?.find((d) => d.name === file.filePath)
    if (!bus) return []
    return [
      {
        path: `devices/remote/${file.filePath}.json`,
        content: JSON.stringify(bus, null, 2),
        category: 'remote-device',
      },
    ]
  }

  if (file.type === 'library-manifest') {
    const content = project.data.libraryManifest ?? ''
    return [{ path: 'library.json', content, category: 'library-manifest' }]
  }

  if (file.type === 'data-type') {
    const dt = project.data.dataTypes.find((d) => d.name === fileName)
    return dt ? [buildDataTypeSpec(dt)] : []
  }

  if (file.type === 'hmi-screen' || file.type === 'hmi-widget' || file.type === 'hmi-settings') {
    const hmiFiles = writeHmiFiles(project.data.hmi)
    const own =
      file.type === 'hmi-screen'
        ? hmiScreenPath(fileName)
        : file.type === 'hmi-widget'
          ? hmiWidgetPath(fileName)
          : HMI_SETTINGS_PATH
    return hmiFiles
      .filter((f) => f.relativePath === own || f.relativePath === HMI_SETTINGS_PATH)
      .map((f) => ({ path: f.relativePath, content: f.content, category: 'hmi' }))
  }

  // resource: lives in project.json
  return [{ path: 'project.json', content: buildProjectJsonContent(state), category: 'project-json' }]
}

/** Clears the pending mark of the monitor layout once project.json carries it, unless it changed during the write. */
function settleMonitorLayout(store: OpenPLCStore, written: PLCMonitorLayout | undefined): void {
  const state = store.getState()
  if (state.project.data.monitor === written) state.workspaceActions.setIsMonitorLayoutUnsaved(false)
}

export function flushGlobalVariableListDrafts(store: OpenPLCStore): void {
  const state = store.getState()
  for (const list of state.project.data.globalVariableLists ?? []) {
    state.projectActions.reconcileGlobalVariableListText(list.name)
  }
}

export function buildAllProjectFileContentsPure(store: OpenPLCStore): Record<string, string> {
  flushGlobalVariableListDrafts(store)
  const state = store.getState()
  const result: Record<string, string> = {}
  for (const spec of iterateProjectFiles(state)) {
    result[spec.path] = spec.content
  }
  return result
}

/** Every project file with its category, as a save writes it. Flushes global variable list drafts first. */
export function listProjectFiles(store: OpenPLCStore): ProjectFileSpec[] {
  flushGlobalVariableListDrafts(store)
  return [...iterateProjectFiles(store.getState())]
}

/** Like `buildAllProjectFileContentsPure`, but applies the raw-fallback for files unchanged since the last sync. */
export function buildAllProjectFileContents(store: OpenPLCStore): Record<string, string> {
  const state = store.getState()
  const result: Record<string, string> = {}
  for (const spec of iterateProjectFiles(state)) {
    result[spec.path] = pickContentForSave(spec.path, spec.content, state.versionControl)
  }
  return result
}

/** A `user` save on an ephemeral (device-retrieved) project is refused; `pre-build` is exempt. */
export type SaveReason = 'user' | 'pre-build'

/** With no account surface to sign back into, a queued save could never fire. */
function endedSessionCanBeRestored(capabilities: PlatformCapabilities): boolean {
  return capabilities.hasEdgeAccount
}

/** Mirrors the `/unauthorized` panel's wording for the same situation. */
const ENDED_SESSION_NO_RETURN = {
  title: 'Your editing session has ended',
  description:
    'Editing sessions are temporary and this one has run out, so nothing further can be saved from this tab. Open the project again from the application you came from to carry on.',
} as const

function refusedForHavingNoLocation(store: OpenPLCStore, reason: SaveReason): boolean {
  if (!store.getState().workspace.isEphemeralProject || reason !== 'user') return false
  toast({
    title: 'This project has no location yet',
    description: 'It was retrieved from a device. Use Save As to choose where to keep it, then saving works as usual.',
    variant: 'warn',
  })
  return true
}

/**
 * A cloud write fails two ways: `signed-out` means the session died — queue the save to finish after sign-in;
 * `unreachable` means Edge is down — offer Save As so a local copy survives.
 */
function writeFailedForSignedOut(result: SaveResult): boolean {
  return result.reason === 'signed-out' || isSaveBlockedByEndedSession()
}

function canFallBackToSaveAs(result: SaveResult, capabilities: PlatformCapabilities): boolean {
  return result.reason === 'unreachable' && capabilities.hasLocalFilesystem
}

async function fallBackToSaveAs(
  store: OpenPLCStore,
  projectPort: ProjectPort,
  capabilities: PlatformCapabilities,
): Promise<boolean> {
  toast({
    title: 'Autonomy Edge could not be reached',
    description: 'Choose a folder to keep a local copy of the project, so nothing you did is lost.',
    variant: 'warn',
  })
  const saved = await executeSaveProjectAs(store, projectPort, capabilities)
  return saved.success
}

export async function executeSaveProject(
  store: OpenPLCStore,
  projectPort: ProjectPort,
  capabilities: PlatformCapabilities,
  reason: SaveReason = 'user',
): Promise<{ success: boolean }> {
  // Flush debounced flow write-backs first; a flow that fails validation stays stale and must not count as saved.
  const staleFlows = flushFlowWriteBacks(store.getState)
  // Same for GVLs, which commit on blur only — Ctrl+S with focus still in Monaco never fires one.
  flushGlobalVariableListDrafts(store)
  const state = store.getState()
  if (!state.workspace.canEdit) {
    notifyNoWritePermission('save changes to')
    return { success: false }
  }

  if (refusedForHavingNoLocation(store, reason)) return { success: false }

  // A partner session can turn the pre-build save off: there every write reaches the partner's save callback. The
  // flushes above still ran, so the compile sees every edit; only the write (and marking files saved) is skipped.
  if (reason === 'pre-build' && !state.workspace.autoSaveOnBuild) {
    if (staleFlows.length > 0) {
      toast({
        title: 'Some changes are invalid',
        description: `The graphical body of ${staleFlows.join(', ')} is invalid. Fix it before building.`,
        variant: 'fail',
      })
    }
    return { success: staleFlows.length === 0 }
  }

  const { project, pendingDeletions } = state
  const { setEditingState } = state.workspaceActions
  const { setAllToSaved, updateFile } = state.fileActions
  const { markAllSaved } = state.snapshotActions

  setEditingState('save-request')
  if (!capabilities.isNativeApplication) {
    toast({
      title: 'Save changes',
      description: 'Trying to save the changes in the project file.',
      variant: 'warn',
    })
  }

  try {
    const pouFiles: RawProjectFile[] = []
    const serverFiles: RawProjectFile[] = []
    const remoteDeviceFiles: RawProjectFile[] = []
    const dataTypeFiles: RawProjectFile[] = []
    const hmiFiles: RawProjectFile[] = []
    let projectJson = ''
    // undefined means the iterator didn't yield it: the backend skips the write instead of truncating the on-disk
    // copy to an empty string.
    let deviceConfig: string | undefined
    let pinMapping: string | undefined
    let libraryManifest: string | undefined

    for (const spec of iterateProjectFiles(state)) {
      const content = pickContentForSave(spec.path, spec.content, state.versionControl)
      switch (spec.category) {
        case 'pou':
          pouFiles.push({ relativePath: spec.path, content })
          break
        case 'server':
          serverFiles.push({ relativePath: spec.path, content })
          break
        case 'remote-device':
          remoteDeviceFiles.push({ relativePath: spec.path, content })
          break
        case 'data-type':
          dataTypeFiles.push({ relativePath: spec.path, content })
          break
        case 'hmi':
          hmiFiles.push({ relativePath: spec.path, content })
          break
        case 'device-config':
          deviceConfig = content
          break
        case 'pin-mapping':
          pinMapping = content
          break
        case 'project-json':
          projectJson = content
          break
        case 'library-manifest':
          libraryManifest = content
          break
      }
    }

    // A path this save writes must never also be in deletions: desktop applies deletions after writes, so this
    // guards real data loss. Compared case-insensitively for macOS/Windows case-only renames.
    const writtenPaths = new Set(
      [...pouFiles, ...serverFiles, ...remoteDeviceFiles, ...dataTypeFiles, ...hmiFiles].map((f) =>
        f.relativePath.toLowerCase(),
      ),
    )
    const deletionsBeforeSave = [...new Set(pendingDeletions)].filter((path) => !writtenPaths.has(path.toLowerCase()))
    const emptiedFolders = emptiedSfcFolders(deletionsBeforeSave, [...writtenPaths])

    const files: WriteProjectFiles = {
      projectPath: project.meta.path,
      projectJson,
      ...(deviceConfig !== undefined ? { deviceConfig } : {}),
      ...(pinMapping !== undefined ? { pinMapping } : {}),
      ...(libraryManifest !== undefined ? { libraryManifest } : {}),
      pouFiles,
      serverFiles,
      remoteDeviceFiles,
      dataTypeFiles,
      hmiFiles,
      deletions: deletionsBeforeSave,
      ...(emptiedFolders.length > 0 ? { emptiedFolders } : {}),
    }

    const movedBeforeWrite = state.movedAddressFiles
    const res = await projectPort.saveProject(files)
    if (res.success) {
      settleMonitorLayout(store, project.data.monitor)
      // Tell version-control what was just sent, so it can diff against baseline without a round trip to /changes.
      const savedRecords = [
        { path: 'project.json', content: projectJson },
        ...(deviceConfig !== undefined ? [{ path: 'devices/configuration.json', content: deviceConfig }] : []),
        ...(pinMapping !== undefined ? [{ path: 'devices/pin-mapping.json', content: pinMapping }] : []),
        ...(libraryManifest !== undefined ? [{ path: 'library.json', content: libraryManifest }] : []),
        ...pouFiles.map((f) => ({ path: f.relativePath, content: f.content })),
        ...serverFiles.map((f) => ({ path: f.relativePath, content: f.content })),
        ...remoteDeviceFiles.map((f) => ({ path: f.relativePath, content: f.content })),
        ...dataTypeFiles.map((f) => ({ path: f.relativePath, content: f.content })),
        ...hmiFiles.map((f) => ({ path: f.relativePath, content: f.content })),
      ]
      state.versionControlActions.recordSavedFiles({
        saved: savedRecords,
        deleted: deletionsBeforeSave,
      })

      const isStale = new Set(staleFlows)

      state.projectActions.clearPendingDeletions()
      state.projectActions.setDataTypesNeedMigration(false)
      state.projectActions.clearMovedAddressFiles({
        remoteDevices: movedBeforeWrite.remoteDevices,
        vendorIoMapping: movedBeforeWrite.vendorIoMapping,
      })
      // An address recompute during the write moved files this write did not carry; they stay unsaved.
      const movedDuringWrite = store.getState().movedAddressFiles
      const stillUnsaved = [
        ...movedDuringWrite.remoteDevices,
        ...(movedDuringWrite.vendorIoMapping ? (movedDuringWrite.markedUnsaved ?? []) : []),
      ]
      const isMonitorLayoutUnsaved = store.getState().workspace.isMonitorLayoutUnsaved
      setEditingState(staleFlows.length > 0 || stillUnsaved.length > 0 || isMonitorLayoutUnsaved ? 'unsaved' : 'saved')
      setAllToSaved()
      markAllSaved(staleFlows)
      for (const name of stillUnsaved) {
        if (state.fileActions.getFile({ name }).file) updateFile({ name, saved: false })
      }
      // Vendor-screen tabs revert to cleanState on "Don't save", so it must match what was just written.
      for (const [name, file] of Object.entries(state.files)) {
        if (file.type !== 'vendor-screen') continue
        updateFile({ name, cleanState: serializeVendorScreenSlice(state, vendorScreenOwnedKeysFor(state, name)) })
      }

      // A stale flow keeps `updated` set and its file dirty, so the in-memory edit isn't stranded with no way back.
      for (const flow of state.ladderFlows) {
        state.ladderFlowActions.clearSelections({ editorName: flow.name })
        if (isStale.has(flow.name)) continue
        state.ladderFlowActions.setFlowUpdated({ editorName: flow.name, updated: false })
      }
      for (const flow of state.fbdFlows) {
        state.fbdFlowActions.clearSelections({ editorName: flow.name })
        if (isStale.has(flow.name)) continue
        state.fbdFlowActions.setFlowUpdated({ editorName: flow.name, updated: false })
      }
      // Must stay after `setAllToSaved()` above, which marks every file saved.
      for (const name of staleFlows) {
        updateFile({ name, saved: false })
      }

      if (staleFlows.length > 0) {
        toast({
          title: 'Some changes were not saved',
          description: `The graphical body of ${staleFlows.join(', ')} is invalid and could not be written to disk. Every other file was saved.`,
          variant: 'fail',
        })
      } else if (!capabilities.isNativeApplication) {
        toast({
          title: 'Changes saved!',
          description: 'The project was saved successfully!',
          variant: 'default',
        })
      }
    } else if (writeFailedForSignedOut(res)) {
      setEditingState('unsaved')

      if (!endedSessionCanBeRestored(capabilities)) {
        toast({ ...ENDED_SESSION_NO_RETURN, variant: 'fail' })
        return { success: false }
      }

      resumeSaveAfterEdgeSignIn(store, () => executeSaveProject(store, projectPort, capabilities))
      toast({
        title: 'Not saved — your session ended',
        description: 'Sign in again and this save finishes on its own. Everything you typed is still open here.',
        variant: 'fail',
      })
    } else if (canFallBackToSaveAs(res, capabilities)) {
      setEditingState('unsaved')
      return { success: (await fallBackToSaveAs(store, projectPort, capabilities)) && staleFlows.length === 0 }
    } else {
      setEditingState('unsaved')
      toast({
        title: 'Error in the save request!',
        description: res.error ?? 'Save failed',
        variant: 'fail',
      })
    }
    // A stale flow means the edit never reached disk, so callers gating on this save must not proceed.
    return { success: res.success && staleFlows.length === 0 }
  } catch {
    setEditingState('unsaved')
    toast({
      title: 'Error in the save request!',
      description: 'An unexpected error occurred while saving.',
      variant: 'fail',
    })
    return { success: false }
  }
}

function getBaseNameFromRelativePath(relativePath: string): string {
  return (
    relativePath
      .split(/[\\/]/)
      .pop()
      ?.replace(/\.\w+$/, '') ?? ''
  )
}

/** Writes `project.json` last, so a failure partway leaves the legacy inline `dataTypes` still authoritative. */
async function migrateDataTypesToFiles(
  projectPath: string,
  projectPort: ProjectPort,
  state: StoreState,
): Promise<SaveResult & { written: ProjectFileSpec[] }> {
  const written: ProjectFileSpec[] = []
  for (const dt of state.project.data.dataTypes) {
    const spec = buildDataTypeSpec(dt)
    const res = await projectPort.saveFile(joinPath(projectPath, ...spec.path.split('/')), spec.content)
    if (!res.success) return { ...res, written }
    written.push(spec)
  }
  const indexSpec: ProjectFileSpec = {
    path: 'project.json',
    content: buildProjectJsonContent(state),
    category: 'project-json',
  }
  const res = await projectPort.saveFile(joinPath(projectPath, 'project.json'), indexSpec.content)
  if (res.success) written.push(indexSpec)
  return { ...res, written }
}

/** File types whose save writes producer IEC addresses. */
const ADDRESS_FILE_TYPES: ReadonlySet<string> = new Set(['remote-device', 'ethercat-device', 'vendor-screen', 'device'])

/** Vendor screens of the active board whose save writes the VPP I/O mapping. */
function vendorIoMappingScreenNames(state: RootState): string[] {
  const screens = boardScreens(state) ?? {}
  return Object.keys(screens).filter((name) => vendorScreenOwnedKeysFor(state, name).includes(IO_MAPPING_KEY))
}

/**
 * Writes the files whose addresses a recompute moved (`movedAddressFiles`), beside `fileName` that was just
 * written, marks them saved and forgets them. Entries that were not written stay listed; `written` holds every
 * file written, also on failure.
 */
async function saveMovedAddressFiles(
  store: OpenPLCStore,
  projectPort: ProjectPort,
  fileName: string,
  file: { type: string | null; filePath: string },
): Promise<SaveResult & { written: ProjectFileSpec[] }> {
  const state = store.getState()
  const { remoteDevices, vendorIoMapping, markedUnsaved = [], configurationBeforeMove } = state.movedAddressFiles
  const projectPath = state.project.meta.path
  const written: ProjectFileSpec[] = []
  const justWritten = file.type === 'ethercat-device' ? file.filePath : file.type === 'remote-device' ? fileName : null
  const { updateFile, getFile } = state.fileActions

  const writtenDevices: string[] = justWritten !== null && remoteDevices.includes(justWritten) ? [justWritten] : []
  const markDevicesSaved = () => {
    for (const [name, entry] of Object.entries(state.files)) {
      const busWritten =
        writtenDevices.includes(name) || (entry.type === 'ethercat-device' && writtenDevices.includes(entry.filePath))
      if (busWritten) updateFile({ name, saved: true, isNew: false })
    }
    if (writtenDevices.length > 0) state.projectActions.clearMovedAddressFiles({ remoteDevices: writtenDevices })
  }

  for (const name of remoteDevices) {
    if (name === justWritten) continue
    const [spec] = serializeProjectFile(name, { type: 'remote-device', filePath: name }, state)
    if (!spec) continue
    const res = await projectPort.saveFile(joinPath(projectPath, spec.path), spec.content)
    if (!res.success) {
      markDevicesSaved()
      return { ...res, written }
    }
    written.push(spec)
    writtenDevices.push(name)
  }
  markDevicesSaved()

  const ioScreens = vendorIoMappingScreenNames(state)
  const savedMapping =
    file.type === 'device' ||
    (file.type === 'vendor-screen' && vendorScreenOwnedKeysFor(state, fileName).includes(IO_MAPPING_KEY))
  if (vendorIoMapping && !savedMapping) {
    const keys =
      ioScreens.length > 0
        ? Array.from(new Set(ioScreens.flatMap((name) => vendorScreenOwnedKeysFor(state, name))))
        : [IO_MAPPING_KEY]
    const res = await saveVendorKeysOnly(projectPath, projectPort, state, keys)
    if (!res.success) return { ...res, written }
    if (res.content !== undefined)
      written.push({ path: 'devices/configuration.json', content: res.content, category: 'device-config' })
    for (const name of ioScreens) {
      if (!getFile({ name }).file) continue
      updateFile({
        name,
        saved: true,
        isNew: false,
        cleanState: serializeVendorScreenSlice(state, vendorScreenOwnedKeysFor(state, name)),
      })
    }
    const { configuration, pinMapping } = state.deviceDefinitions
    const unchangedOutsideMapping =
      configurationBeforeMove === serializeOutsideIoMapping(configuration, pinMapping.pinsByBoard)
    for (const name of markedUnsaved) {
      if (unchangedOutsideMapping && !ioScreens.includes(name) && getFile({ name }).file)
        updateFile({ name, saved: true, isNew: false })
    }
  }
  if (vendorIoMapping) state.projectActions.clearMovedAddressFiles({ vendorIoMapping: true })
  return { success: true, written }
}

export async function executeSaveFile(
  store: OpenPLCStore,
  fileName: string,
  projectPort: ProjectPort,
  capabilities: PlatformCapabilities,
): Promise<{ success: boolean }> {
  const staleFlows = flushFlowWriteBacks(store.getState, fileName)
  // A GVL rides inside project.json, which this path rewrites, so its buffer is folded in too.
  flushGlobalVariableListDrafts(store)
  const state = store.getState()
  // See executeSaveProject for rationale — same persist gate.
  if (!state.workspace.canEdit) {
    notifyNoWritePermission('save changes to')
    return { success: false }
  }
  // Same again: every caller of this is a person pressing Save.
  if (refusedForHavingNoLocation(store, 'user')) return { success: false }
  const { project, files } = state
  const { setEditingState } = state.workspaceActions
  const { updateFile, checkIfAllFilesAreSaved } = state.fileActions
  const { markSaved } = state.snapshotActions

  const file = files[fileName]
  if (!file) {
    toast({ title: 'Error saving file', description: `File "${fileName}" not found.`, variant: 'fail' })
    return { success: false }
  }

  setEditingState('save-request')
  const projectPath = project.meta.path

  const fail = (description: string): { success: false } => {
    setEditingState('unsaved')

    toast({ title: 'Error saving file', description, variant: 'fail' })
    return { success: false }
  }

  /** Only a failure from the write itself may trigger the session-expiry path. */
  const failedWrite = async (result: SaveResult): Promise<{ success: boolean }> => {
    setEditingState('unsaved')

    if (writeFailedForSignedOut(result)) {
      if (!endedSessionCanBeRestored(capabilities)) {
        toast({ ...ENDED_SESSION_NO_RETURN, variant: 'fail' })
        return { success: false }
      }

      resumeSaveAfterEdgeSignIn(store, () => executeSaveFile(store, fileName, projectPort, capabilities), {
        scope: 'file',
        fileName,
      })
      toast({
        title: 'Not saved — your session ended',
        description: `Sign in again and "${fileName}" saves on its own. Everything you typed is still open here.`,
        variant: 'fail',
      })
      return { success: false }
    }

    // One file of a cloud project cannot be kept on its own; the whole project is.
    if (canFallBackToSaveAs(result, capabilities)) {
      return { success: await fallBackToSaveAs(store, projectPort, capabilities) }
    }

    toast({ title: 'Error saving file', description: result.error ?? 'Save failed', variant: 'fail' })
    return { success: false }
  }

  // Writing the stale body would overwrite disk with pre-edit content and report success — abort instead.
  if (staleFlows.includes(fileName)) {
    return fail(`The graphical body of "${fileName}" is invalid, so the file was not written to disk.`)
  }

  try {
    // Same canonical serializer the full-project save uses; `device` returns two specs
    // (configuration + pin-mapping).
    const specs = serializeProjectFile(fileName, file, state)
    // Reported to version-control; the .dt migration below replaces this with its own set.
    let recordedSpecs: ProjectFileSpec[] = specs
    if (specs.length === 0) {
      // Some categories (e.g. ethercat-device) don't map to a single lookup — fall through below.
    }

    const isPouType = file.type === 'program' || file.type === 'function' || file.type === 'function-block'

    if (isPouType) {
      const spec = specs[0]
      if (!spec) return fail(`POU "${fileName}" not found.`)
      const pou = project.data.pous.find((p) => p.name === fileName)
      if (!pou) return fail(`POU "${fileName}" not found.`)
      const res = await projectPort.saveFile(joinPath(projectPath, spec.path), spec.content)
      if (!res.success) return failedWrite(res)
    } else if (file.type === 'device') {
      const config = specs.find((s) => s.category === 'device-config')
      const pin = specs.find((s) => s.category === 'pin-mapping')
      if (!config || !pin) return fail('Save failed')
      const configRes = await projectPort.saveFile(joinPath(projectPath, 'devices/configuration.json'), config.content)
      const pinRes = await projectPort.saveFile(joinPath(projectPath, 'devices/pin-mapping.json'), pin.content)
      if (!configRes.success) return failedWrite(configRes)
      if (!pinRes.success) return failedWrite(pinRes)
    } else if (file.type === 'server') {
      const spec = specs[0]
      if (!spec) return fail(`Server "${fileName}" not found.`)
      const res = await projectPort.saveFile(joinPath(projectPath, 'devices/servers', `${fileName}.json`), spec.content)
      if (!res.success) return failedWrite(res)
    } else if (file.type === 'remote-device') {
      const spec = specs[0]
      if (!spec) return fail(`Remote device "${fileName}" not found.`)
      const res = await projectPort.saveFile(joinPath(projectPath, 'devices/remote', `${fileName}.json`), spec.content)
      if (!res.success) return failedWrite(res)
    } else if (file.type === 'ethercat-device') {
      // Slave devices live inside the parent bus file. filePath holds the bus name.
      const spec = specs[0]
      if (!spec) return fail(`Parent bus "${file.filePath}" not found for device "${fileName}".`)
      const res = await projectPort.saveFile(
        joinPath(projectPath, 'devices/remote', `${file.filePath}.json`),
        spec.content,
      )
      if (!res.success) return failedWrite(res)
    } else if (file.type === 'library-manager') {
      // Swap only data.libraries into project.json, so unrelated unsaved edits in other tabs aren't persisted.
      const res = await saveLibraryManagerOnly(projectPath, projectPort, state)
      if (!res.success) return failedWrite(res)
    } else if (file.type === 'vendor-screen') {
      const res = await saveVendorScreenOnly(projectPath, projectPort, state, fileName)
      if (!res.success) return failedWrite(res)
    } else if (file.type === 'library-manifest') {
      const spec = specs[0]
      if (!spec) return fail('Save failed')
      const res = await projectPort.saveFile(joinPath(projectPath, 'library.json'), spec.content)
      if (!res.success) return failedWrite(res)
    } else if (file.type === 'data-type') {
      const spec = specs[0]
      if (!spec) {
        // An unparsed .dt has a tab but no entry in project.data.dataTypes.
        const unreadable = state.unparsedDataTypeFiles.some(
          (f) => getBaseNameFromRelativePath(f.relativePath).toLowerCase() === fileName.toLowerCase(),
        )
        return fail(
          unreadable
            ? `"${fileName}.dt" could not be parsed, so it can't be saved yet. Fix the declaration text first.`
            : `Data type "${fileName}" not found.`,
        )
      }
      // The first .dt save migrates the whole set: writing just this one would leave project.json's inline list
      // and the new file disagreeing.
      if (state.dataTypesNeedMigration) {
        const migration = await migrateDataTypesToFiles(projectPath, projectPort, state)
        // Report every migrated file even on failure, or version-control's changedPaths still lists them dirty.
        recordedSpecs = migration.written
        if (!migration.success) return failedWrite(migration)
        state.projectActions.setDataTypesNeedMigration(false)
      } else {
        const res = await projectPort.saveFile(joinPath(projectPath, 'datatypes', `${fileName}.dt`), spec.content)
        if (!res.success) return failedWrite(res)
      }
    } else if (file.type === 'hmi-screen' || file.type === 'hmi-widget' || file.type === 'hmi-settings') {
      const found = file.type === 'hmi-settings' || specs.some((s) => s.path !== HMI_SETTINGS_PATH)
      if (!found || specs.length === 0) return fail(`"${fileName}" not found.`)
      for (const spec of specs) {
        const res = await projectPort.saveFile(joinPath(projectPath, spec.path), spec.content)
        if (!res.success) return failedWrite(res)
      }
    } else {
      // resource: lives in project.json (legacy whole-file write)
      const spec = specs[0]
      if (!spec) return fail('Save failed')
      const res = await projectPort.saveFile(joinPath(projectPath, 'project.json'), spec.content)
      if (!res.success) return failedWrite(res)
      settleMonitorLayout(store, project.data.monitor)
    }

    if (ADDRESS_FILE_TYPES.has(file.type ?? '')) {
      const coupled = await saveMovedAddressFiles(store, projectPort, fileName, file)
      recordedSpecs = [...recordedSpecs, ...coupled.written]
      if (!coupled.success) {
        state.versionControlActions.recordSavedFiles({
          saved: recordedSpecs.map((spec) => ({ path: spec.path, content: spec.content })),
          deleted: [],
        })
        return failedWrite(coupled)
      }
    }

    if (recordedSpecs.length > 0) {
      state.versionControlActions.recordSavedFiles({
        saved: recordedSpecs.map((spec) => ({ path: spec.path, content: spec.content })),
        deleted: [],
      })
    }

    // Tabs that dirty-check against a snapshot need cleanState refreshed too, or the next render re-marks them
    // unsaved.
    if (file.type === 'library-manager') {
      const refs = state.project.data.libraries ?? []
      const cleanState = JSON.stringify(
        [...refs].sort((a, b) => a.name.localeCompare(b.name)).map((r) => ({ name: r.name, version: r.version })),
      )
      updateFile({ name: fileName, saved: true, isNew: false, cleanState })
    } else if (file.type === 'vendor-screen') {
      const ownedKeys = vendorScreenOwnedKeysFor(state, fileName)
      const cleanState = serializeVendorScreenSlice(state, ownedKeys)
      updateFile({ name: fileName, saved: true, isNew: false, cleanState })
      // Linked tabs own the same keys, which this save just wrote.
      for (const name of linkedScreenNames(boardScreens(state), fileName)) {
        if (name === fileName || state.fileActions.getFile({ name }).file?.type !== 'vendor-screen') continue
        updateFile({ name, saved: true, isNew: false, cleanState })
      }
    } else if (file.type === 'library-manifest') {
      const cleanState = state.project.data.libraryManifest ?? ''
      updateFile({ name: fileName, saved: true, isNew: false, cleanState })
    } else {
      updateFile({ name: fileName, saved: true, isNew: false })
    }
    markSaved(fileName)

    // Clearing selections avoids a spurious dirty state on reopen from a deselection click.
    const ladderFlow = state.ladderFlows.find((f) => f.name === fileName)
    if (ladderFlow) {
      state.ladderFlowActions.clearSelections({ editorName: fileName })
      state.ladderFlowActions.setFlowUpdated({ editorName: fileName, updated: false })
    }
    const fbdFlow = state.fbdFlows.find((f) => f.name === fileName)
    if (fbdFlow) {
      state.fbdFlowActions.clearSelections({ editorName: fileName })
      state.fbdFlowActions.setFlowUpdated({ editorName: fileName, updated: false })
    }

    if (checkIfAllFilesAreSaved() && !store.getState().workspace.isMonitorLayoutUnsaved) {
      setEditingState('saved')
    } else {
      setEditingState('unsaved')
    }

    // See `executeSaveProject` for the capability-gated toast rationale.
    if (!capabilities.isNativeApplication) {
      toast({ title: 'File saved', description: `"${fileName}" saved successfully.`, variant: 'default' })
    }
    return { success: true }
  } catch {
    return fail('An unexpected error occurred.')
  }
}

export async function executeSaveActiveFile(
  store: OpenPLCStore,
  projectPort: ProjectPort,
  capabilities: PlatformCapabilities,
): Promise<{ success: boolean }> {
  const state = store.getState()

  // The start screen is `path === ''` (see App.tsx). Ctrl+S there is a stray
  // keystroke rather than a save that failed, so it says nothing.
  if (!state.project.meta.path) {
    return { success: false }
  }

  const editor = state.editor

  // `available` is the union's "nothing open" case, and its `meta.name` holds
  // the literal string 'available'. Checking the name therefore read as a real
  // file and fell through to the save, which then failed looking for a file
  // called "available" — the discriminant is the field to test.
  if (editor.type === 'available' || !editor.meta.name) {
    toast({ title: 'No file open', description: 'There is no file to save.', variant: 'fail' })
    return { success: false }
  }

  return executeSaveFile(store, editor.meta.name, projectPort, capabilities)
}

export type ExternalSfcReloadOutcome =
  | { kind: 'applied' }
  | { kind: 'unchanged' }
  | { kind: 'read-failed' }
  | { kind: 'parse-failed'; filePath: string; message: string }

/** A POU file's text read back into the POU it holds, by its kind: SFC block, SFC chart, graphical or textual. */
function parsePouText(content: string, pou: PLCPou, block: SfcBlock | undefined): PLCPou {
  if (block) return parseSfcBlockFromString(content, block.language).pou
  const { language } = pou.body
  if (language === 'sfc') return parseSfcPouFromString(content, pou.pouType)
  if (language === 'ld' || language === 'fbd') return parseGraphicalPouFromString(content, language, pou.pouType)
  return parseTextualPouFromString(content, language, pou.pouType)
}

/** Loads an SFC POU file changed outside the app (declarations, chart); skipped when equal to the saved text. */
export async function reloadSfcPouFromExternalChange(
  store: OpenPLCStore,
  projectPort: ProjectPort,
  pouName: string,
): Promise<ExternalSfcReloadOutcome> {
  const state = store.getState()
  const pou = state.project.data.pous.find((candidate) => candidate.name === pouName)
  if (!pou || pou.body.language !== 'sfc') return { kind: 'read-failed' }

  const spec = buildPouSpec(pou, state)
  const filePath = joinPath(state.project.meta.path, spec.path)
  const result = await projectPort.readFileContent(filePath)
  if (!result.success || !result.content) return { kind: 'read-failed' }
  if (result.content === spec.content) return { kind: 'unchanged' }

  try {
    parseSfcPouFromString(result.content, pou.pouType)
  } catch (error) {
    return { kind: 'parse-failed', filePath, message: error instanceof Error ? error.message : String(error) }
  }
  const reloaded = await reloadPouFromDisk(store, pouName, projectPort)
  return reloaded.success ? { kind: 'applied' } : { kind: 'read-failed' }
}

export async function reloadPouFromDisk(
  store: OpenPLCStore,
  pouName: string,
  projectPort: ProjectPort,
): Promise<{ success: boolean }> {
  const state = store.getState()
  const pou = state.project.data.pous.find((p) => p.name === pouName)
  if (!pou) return { success: false }

  try {
    const fullPath = joinPath(state.project.meta.path, pouRelativePath(pou, state.project.data.pous, state.sfcBlocks))

    const result = await projectPort.readFileContent(fullPath)
    if (!result.success || !result.content) return { success: false }
    return applyPouText(store, pouName, result.content)
  } catch {
    return { success: false }
  }
}

/** Applies the text of a POU file to the store, exactly as a reload from disk does. */
export function applyPouText(store: OpenPLCStore, pouName: string, content: string): { success: boolean } {
  const state = store.getState()
  const pou = state.project.data.pous.find((p) => p.name === pouName)
  if (!pou) return { success: false }

  try {
    const language = pou.body.language
    const block = state.sfcBlocks.find((candidate) => candidate.name === pouName)
    const parsed = parsePouText(content, pou, block)

    // The file's own declaration text comes first, because it is the thing that
    // just changed. `applyPouSnapshot` patches whatever text the POU already
    // holds, so without this the in-memory text from before the external edit
    // survived and the comments and formatting the user changed on disk were
    // silently reverted on the next save.
    if (parsed.variablesText !== undefined) {
      state.projectActions.setPouVariablesText(pouName, parsed.variablesText, parsed.variablesTextUnparsed === true)

      // An open code view holds the PRE-reload text, and it parses, so the
      // regenerate that `applyPouSnapshot` triggers would prefer it and patch
      // it straight back over the text just read from disk — reverting exactly
      // the external edit this function exists to pick up. The buffer is the
      // user's newest word only while it is theirs; a reload replaces it.
      const model = state.editorActions.getEditorFromEditors(pouName)
      if (model && 'variable' in model && model.variable.display === 'code') {
        state.editorActions.updateModelVariablesForName(pouName, {
          display: 'code',
          code: parsed.variablesText,
        })
      }
    }

    // Restore body, variables, and documentation
    state.projectActions.applyPouSnapshot(pouName, parsed.interface?.variables ?? [], parsed.body)
    if (parsed.documentation !== undefined) {
      state.projectActions.updatePouDocumentation(pouName, parsed.documentation)
    }
    // The return type is part of the file's header, so an edit to it is applied like the rest of the file.
    const returnType = parsed.interface?.returnType
    if (pou.pouType === 'function' && returnType && returnType !== pou.interface?.returnType) {
      state.projectActions.updatePouReturnType(pouName, returnType)
    }

    if (language === 'ld' && parsed.body.value) {
      state.ladderFlowActions.addLadderFlow(parsed.body.value as LadderFlowType)
    } else if (language === 'fbd' && parsed.body.value) {
      state.fbdFlowActions.addFBDFlow(
        parsed.body.value as unknown as Parameters<typeof state.fbdFlowActions.addFBDFlow>[0],
      )
    }

    // Reclassify variables with full project context (same as handleOpenProjectResponse).
    const freshState = store.getState()
    const freshPou = freshState.project.data.pous.find((p) => p.name === pouName)
    if (freshPou) {
      const vars = freshPou.interface?.variables ?? []
      // Reclassify from the POU's OWN text when it has one, not from a
      // re-serialisation of the model. Round-tripping through
      // `generateIecVariablesToString` throws away the comments and spacing
      // that only the text carries, and this runs on an external-file reload,
      // where the text is the thing that just changed (DOPE-650).
      const iecString = freshPou.variablesText ?? generateIecVariablesToString(vars)

      // The same gate the table and the code view apply. A file edited outside
      // the editor can hold a variable set the editor would never have let the
      // user build — two variables of the same name, a location that does not
      // fit the type — and reclassify used to write it straight into the store.
      // A refusal is not a failed reload: the text is kept and marked, so the
      // POU opens in the code view with the user's own bytes to repair. Same
      // answer whether the declarations are refused or will not parse at all.
      let reparsedVars: PLCVariable[] = vars
      try {
        const candidate = parseIecStringToVariables(
          iecString,
          freshState.project.data.pous,
          freshState.project.data.dataTypes,
          freshState.libraries,
        )
        if (validateVariableSet(candidate).ok) {
          reparsedVars = carryEditorMetadata(vars, candidate)
          freshState.projectActions.setPouVariables({ pouName, variables: reparsedVars })
        } else if (freshPou.variablesText !== undefined) {
          freshState.projectActions.setPouVariablesText(pouName, freshPou.variablesText, true)
        }
      } catch (err) {
        if (freshPou.variablesText !== undefined) {
          freshState.projectActions.setPouVariablesText(pouName, freshPou.variablesText, true)
        }
        console.error(`[Reload] Could not read the declarations of POU "${pouName}":`, err)
      }

      if (language === 'ld') {
        const pouFlows = store.getState().ladderFlows.filter((f) => f.name === pouName)
        if (pouFlows.length > 0) {
          syncNodesWithVariables(reparsedVars, pouFlows, store.getState().ladderFlowActions.updateNodes)
        }
        // Reset flow updated flag (syncNodesWithVariables triggers updateNodes which sets updated=true).
        store.getState().ladderFlowActions.setFlowUpdated({ editorName: pouName, updated: false })
      } else if (language === 'fbd') {
        const pouFlows = store.getState().fbdFlows.filter((f) => f.name === pouName)
        if (pouFlows.length > 0) {
          syncNodesWithVariablesFBD(reparsedVars, pouFlows, store.getState().fbdFlowActions.updateNodes)
        }
        store.getState().fbdFlowActions.setFlowUpdated({ editorName: pouName, updated: false })
      } else if (language === 'sfc' && !block) {
        // The chart's runtime variables follow the chart, as they do when the chart editor changes it.
        store.getState().projectActions.syncSfcVariables(pouName)
      }
    }

    return { success: true }
  } catch {
    return { success: false }
  }
}

export async function reloadDataTypeFromDisk(
  store: OpenPLCStore,
  name: string,
  projectPort: ProjectPort,
): Promise<{ success: boolean }> {
  const state = store.getState()
  const dt = state.project.data.dataTypes.find((d) => d.name === name)
  if (!dt) return { success: false }

  try {
    const fullPath = joinPath(state.project.meta.path, 'datatypes', `${name}.dt`)
    const result = await projectPort.readFileContent(fullPath)
    if (!result.success || !result.content) return { success: false }
    return applyDataTypeText(store, name, result.content)
  } catch (error) {
    console.error(`Failed to reload data type "${name}" from disk:`, error)
    return { success: false }
  }
}

/** Applies the text of a data type file to the store, exactly as a reload from disk does. */
export function applyDataTypeText(store: OpenPLCStore, name: string, content: string): { success: boolean } {
  const parsed = parseDataTypeFromText(content, name)
  if (!parsed.dataType) return { success: false }
  if (!store.getState().project.data.dataTypes.some((dataType) => dataType.name === name)) return { success: false }
  store.getState().projectActions.applyDatatypeSnapshot(name, parsed.dataType)
  return { success: true }
}

async function saveLibraryManagerOnly(
  projectPath: string,
  projectPort: ProjectPort,
  state: RootState,
): Promise<{ success: boolean; error?: string }> {
  const fullPath = joinPath(projectPath, 'project.json')
  const refs = state.project.data.libraries ?? []
  const sortedRefs = [...refs]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((r) => ({ name: r.name, version: r.version }))

  const read = await projectPort.readFileContent(fullPath)
  if (!read.success || typeof read.content !== 'string') {
    return projectPort.saveFile(fullPath, buildProjectJsonContent(state))
  }

  let onDisk: Record<string, unknown>
  try {
    const parsed = JSON.parse(read.content) as unknown
    if (typeof parsed !== 'object' || parsed === null) {
      return { success: false, error: 'project.json on disk is not an object' }
    }
    onDisk = parsed as Record<string, unknown>
  } catch {
    return { success: false, error: 'project.json on disk is malformed' }
  }

  const data =
    onDisk.data && typeof onDisk.data === 'object'
      ? (onDisk.data as Record<string, unknown>)
      : ((onDisk.data = {}), onDisk.data as Record<string, unknown>)
  data.libraries = sortedRefs

  return projectPort.saveFile(fullPath, JSON.stringify(onDisk, null, 2))
}

function boardScreens(state: RootState): Record<string, unknown> | undefined {
  const boardId = state.deviceDefinitions.configuration.deviceBoard
  return state.deviceAvailableOptions.availableBoards.get(boardId)?.vpp?.screens
}

function vendorScreenOwnedKeysFor(state: RootState, screenName: string): string[] {
  return collectLinkedScreenKeys(boardScreens(state), screenName)
}

function serializeVendorScreenSlice(state: RootState, ownedKeys: string[]): string {
  return serializeOwnedSlice(state.deviceDefinitions.configuration.vendorScreenData, ownedKeys)
}

async function saveVendorScreenOnly(
  projectPath: string,
  projectPort: ProjectPort,
  state: RootState,
  screenName: string,
): Promise<{ success: boolean; error?: string }> {
  return saveVendorKeysOnly(projectPath, projectPort, state, vendorScreenOwnedKeysFor(state, screenName))
}

/** Writes only `ownedKeys` of `vendorScreenData` into `devices/configuration.json`, keeping the rest of the file on disk. */
async function saveVendorKeysOnly(
  projectPath: string,
  projectPort: ProjectPort,
  state: RootState,
  ownedKeys: string[],
): Promise<{ success: boolean; error?: string; content?: string }> {
  const fullPath = joinPath(projectPath, 'devices/configuration.json')
  if (ownedKeys.length === 0) {
    // Nothing to write — treat as success so the tab still closes.
    return { success: true }
  }

  const memVendor = state.deviceDefinitions.configuration.vendorScreenData ?? {}

  const read = await projectPort.readFileContent(fullPath)
  let onDisk: Record<string, unknown> = {}
  if (read.success && typeof read.content === 'string') {
    try {
      const parsed = JSON.parse(read.content) as unknown
      if (typeof parsed === 'object' && parsed !== null) {
        onDisk = parsed as Record<string, unknown>
      }
    } catch {
      return { success: false, error: 'devices/configuration.json on disk is malformed' }
    }
  }

  const diskVendor =
    onDisk.vendorScreenData && typeof onDisk.vendorScreenData === 'object'
      ? ({ ...(onDisk.vendorScreenData as Record<string, unknown>) } as Record<string, unknown>)
      : ({} as Record<string, unknown>)

  for (const key of ownedKeys) {
    if (Object.prototype.hasOwnProperty.call(memVendor, key)) {
      diskVendor[key] = memVendor[key]
    } else {
      delete diskVendor[key]
    }
  }
  onDisk.vendorScreenData = diskVendor

  // Keep the active board's per-board bucket in sync with the flat view: the archive is authoritative on load, so a
  // stale bucket would be restored over these keys.
  const boardId = state.deviceDefinitions.configuration.deviceBoard
  const diskByBoard =
    onDisk.vendorScreenDataByBoard && typeof onDisk.vendorScreenDataByBoard === 'object'
      ? ({ ...(onDisk.vendorScreenDataByBoard as Record<string, unknown>) } as Record<string, unknown>)
      : ({} as Record<string, unknown>)
  diskByBoard[boardId] = diskVendor
  onDisk.vendorScreenDataByBoard = diskByBoard

  const content = JSON.stringify(onDisk, null, 2)
  const res = await projectPort.saveFile(fullPath, content)
  return res.success ? { ...res, content } : res
}

function reloadLibraryManifestFromCleanState(store: OpenPLCStore, fileName: string): { success: boolean } {
  const state = store.getState()
  const file = state.fileActions.getFile({ name: fileName }).file
  if (!file || file.type !== 'library-manifest') return { success: false }
  const cleanState = typeof file.cleanState === 'string' ? file.cleanState : ''
  state.projectActions.updateLibraryManifest(cleanState)
  state.fileActions.updateFile({ name: fileName, saved: true })
  return { success: true }
}

function reloadVendorScreenFromCleanState(store: OpenPLCStore, fileName: string): { success: boolean } {
  const state = store.getState()
  const file = state.fileActions.getFile({ name: fileName }).file
  if (!file || file.type !== 'vendor-screen') return { success: false }
  const cleanState = typeof file.cleanState === 'string' ? file.cleanState : '{}'
  try {
    const parsed = JSON.parse(cleanState) as unknown
    if (typeof parsed !== 'object' || parsed === null) return { success: false }
    const snapshot = parsed as Record<string, unknown>
    // Owned keys can change since the tab opened (board switch); union both sets so stale and current fields are
    // covered.
    const definitionKeys = vendorScreenOwnedKeysFor(state, fileName)
    const ownedKeys = Array.from(new Set([...Object.keys(snapshot), ...definitionKeys]))
    state.deviceActions.restoreVendorScreenSlice(ownedKeys, snapshot)
    if (ownedKeys.includes(IO_MAPPING_KEY)) store.getState().projectActions.recalculateIecAddresses()
    return { success: true }
  } catch {
    return { success: false }
  }
}

function reloadLibraryManagerFromCleanState(store: OpenPLCStore, fileName: string): { success: boolean } {
  const state = store.getState()
  const file = state.fileActions.getFile({ name: fileName }).file
  if (!file || file.type !== 'library-manager') return { success: false }
  const cleanState = typeof file.cleanState === 'string' ? file.cleanState : '[]'
  try {
    const parsed = JSON.parse(cleanState) as unknown
    if (!Array.isArray(parsed)) return { success: false }
    // Refuse rather than corrupt the library list if cleanState's format ever changes.
    const refs: { name: string; version: string }[] = []
    for (const r of parsed) {
      if (
        typeof r === 'object' &&
        r !== null &&
        typeof (r as { name?: unknown }).name === 'string' &&
        typeof (r as { version?: unknown }).version === 'string'
      ) {
        refs.push({ name: (r as { name: string }).name, version: (r as { version: string }).version })
      }
    }
    state.libraryActions.setProjectLibraries(refs)
    return { success: true }
  } catch {
    return { success: false }
  }
}

export async function reloadFileFromDisk(
  store: OpenPLCStore,
  fileName: string,
  projectPort: ProjectPort,
): Promise<{ success: boolean }> {
  const state = store.getState()
  const file = state.fileActions.getFile({ name: fileName }).file
  if (!file) {
    // File entry vanished — nothing to revert; treat as success so the modal still closes the tab.
    return { success: true }
  }
  if (file.type === 'library-manager') {
    return reloadLibraryManagerFromCleanState(store, fileName)
  }
  if (file.type === 'vendor-screen') {
    return reloadVendorScreenFromCleanState(store, fileName)
  }
  if (file.type === 'library-manifest') {
    return reloadLibraryManifestFromCleanState(store, fileName)
  }
  if (file.type === 'data-type') {
    return reloadDataTypeFromDisk(store, fileName, projectPort)
  }
  if (file.type === 'hmi-screen' || file.type === 'hmi-widget' || file.type === 'hmi-settings') {
    return reloadHmiFromDisk(store, file.type, fileName, projectPort)
  }
  return reloadPouFromDisk(store, fileName, projectPort)
}

/** Restores a screen, widget block or HMI Settings to its file on disk. */
export async function reloadHmiFromDisk(
  store: OpenPLCStore,
  type: 'hmi-screen' | 'hmi-widget' | 'hmi-settings',
  name: string,
  projectPort: ProjectPort,
): Promise<{ success: boolean }> {
  const state = store.getState()
  const relativePath =
    type === 'hmi-screen' ? hmiScreenPath(name) : type === 'hmi-widget' ? hmiWidgetPath(name) : HMI_SETTINGS_PATH
  const result = await projectPort.readFileContent(joinPath(state.project.meta.path, relativePath))
  if (!result.success || typeof result.content !== 'string') return { success: false }
  if (type !== 'hmi-settings') {
    state.projectActions.updateHmiSource(type === 'hmi-screen' ? 'screen' : 'widget', name, result.content)
    return { success: true }
  }
  const read = readHmiFiles([{ relativePath, content: result.content }]).hmi
  if (!read) return { success: false }
  if (read.unparsedSettings === undefined) state.projectActions.updateHmiSettings(read.settings)
  return { success: read.unparsedSettings === undefined }
}

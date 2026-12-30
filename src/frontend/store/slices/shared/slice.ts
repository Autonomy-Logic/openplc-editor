import { produce } from 'immer'
import { StateCreator } from 'zustand'

import { isLibraryProject, type PLCRemoteDevice } from '../../../../middleware/shared/ports/types'
import { isValidIecIdentifier, removeModuleAndCompact } from '../../../../middleware/shared/utils/ethercat'
import { newHmiScreenSource, newHmiWidgetSource } from '../../../../middleware/shared/utils/hmi/project-files'
import {
  findHmiReferences,
  type HmiElementKind,
  renameBlockHeader,
} from '../../../../middleware/shared/utils/hmi/references'
import { describeAliasRename } from '../../../../middleware/shared/utils/iec-address/normalize-aliases'
import { migrateLadderRungs, pouLabelSource } from '../../../../middleware/shared/utils/ladder-layout'
import { isSfcChart, renameBlockReferences } from '../../../../middleware/shared/utils/sfc-layout/model'
import { findAllReferencesToDataType } from '../../../utils/data-type-references'
import type { DataTypeReferenceImpactAnalysis } from '../../../utils/data-type-references/types'
import { buildTypeContext, parseIecStringToVariables } from '../../../utils/generate-iec-string-to-variables'
import { generateIecVariablesToString } from '../../../utils/generate-iec-variables-to-string'
import { hasLegacyInOutOutputHandle } from '../../../utils/graphical/in-out-pin-rules'
import { syncNodesWithVariables, syncNodesWithVariablesFBD } from '../../../utils/graphical/sync-nodes-with-variables'
import { isLegalIdentifier } from '../../../utils/keywords'
import { newUuid } from '../../../utils/new-uuid'
import { findGlobalVariableListReferences } from '../../../utils/PLC/global-variable-list-references'
import { restampFlowBlockVariants } from '../../../utils/PLC/restamp-block-variants'
import { normalizeOneVariablePerLine } from '../../../utils/PLC/variable-declarations'
import { carryEditorMetadata } from '../../../utils/PLC/variable-metadata'
import { generateUniqueSlaveName, type NameTaken } from '../../../utils/unique-slave-name'
import type { FBDFlowType } from '../fbd'
import type { FileSliceDataObject } from '../file'
import type { LadderFlowType } from '../ladder'
import { validateVariableSet } from '../project/validation/variables'
import type { TabsProps } from '../tabs'
import {
  CreateEditorObjectFromTab,
  CreateGlobalVariableListEditor,
  CreateHmiEditor,
  CreateHmiSettingsEditor,
  CreateRemoteDeviceEditor,
  CreateServerEditor,
  HMI_SETTINGS_TAB_NAME,
  LIBRARY_MANIFEST_TAB_NAME,
} from '../tabs/utils'
import { cancelFlowWriteBacks, flushFlowWriteBacks } from './flow-writeback'
import { linkedPous, renameInBlock, restoreLinkedPous, withExpectedCode } from './linked-pous'
import { elementNameCollision, nameMatches } from './name-collision'
import type { PouHistorySnapshot, SharedRootState, SharedSlice } from './types'
import {
  createDatatypeObject,
  createEditorObjectForDatatype,
  createEditorObjectForPou,
  createPouObject,
  guessDatatypeDerivation,
} from './utils'

const MAX_HISTORY_SIZE = 50

const hmiNameKind = (kind: HmiElementKind): 'hmi-screen' | 'hmi-widget' =>
  kind === 'screen' ? 'hmi-screen' : 'hmi-widget'

/** Registers a screen or widget block's file entry when new, and opens its tab. */
function openHmiTab(state: SharedRootState, kind: HmiElementKind, name: string, isNew: boolean): void {
  const type = kind === 'screen' ? 'hmi-screen' : 'hmi-widget'
  const model = CreateHmiEditor(name, kind)
  state.editorActions.addModel(model)
  if (isNew) state.fileActions.addFile({ name, type, filePath: name, isNew: true })
  state.tabsActions.updateTabs({ name, elementType: { type } })
  state.tabsActions.setSelectedTab(name)
  state.editorActions.setEditor(model)
}

function deleteElement(
  state: SharedRootState,
  name: string,
  deleteFromProject: (name: string) => void,
  afterDelete?: (name: string) => void,
) {
  deleteFromProject(name)
  state.editorActions.removeModel(name)
  state.fileActions.removeFile({ name })
  state.tabsActions.removeTab(name)
  afterDelete?.(name)

  const currentEditor = state.editor
  if (currentEditor.type !== 'available' && currentEditor.meta.name === name) {
    state.editorActions.clearEditor()
  }

  state.workspaceActions.setEditingState('unsaved')

  return { ok: true as const }
}

function validateElementName(name: string): { ok: true } | { ok: false; message: string } {
  const [legal, reason] = isLegalIdentifier(name)
  return legal ? { ok: true } : { ok: false, message: `'${name}' ${reason}` }
}

function syncAfterDatatypePropagation(state: SharedRootState, impact: DataTypeReferenceImpactAnalysis): void {
  const dirtyFiles = new Set<string>()
  const affectedPous = new Set<string>()
  const affectedDatatypes = new Set<string>()
  const affectedLists = new Set<string>()
  for (const ref of impact.references) {
    dirtyFiles.add(ref.kind === 'global-variable' ? 'Resource' : ref.container)
    if (ref.kind === 'pou-variable') affectedPous.add(ref.container)
    if (ref.kind === 'data-type-field' || ref.kind === 'data-type-base-type') affectedDatatypes.add(ref.container)
    if (ref.kind === 'global-variable-list-member') affectedLists.add(ref.container)
  }
  for (const name of dirtyFiles) {
    state.sharedWorkspaceActions.handleFileAndWorkspaceSavedState(name)
  }

  for (const datatypeName of affectedDatatypes) {
    state.projectActions.regenerateDatatypeText(datatypeName)
  }

  for (const listName of affectedLists) {
    state.projectActions.regenerateGlobalVariableListText(listName)
  }

  for (const pouName of affectedPous) {
    state.projectActions.regeneratePouVariablesText(pouName)
  }
}

/** Fresh `id`s, no `alias` and no `iecLocation` — the address pool re-allocates those for the copy. */
function duplicateRemoteDeviceIdentity(device: PLCRemoteDevice, slaveNameTaken: NameTaken): PLCRemoteDevice {
  const next: PLCRemoteDevice = { ...device }

  if (next.modbusTcpConfig) {
    next.modbusTcpConfig = {
      ...next.modbusTcpConfig,
      ioGroups: (next.modbusTcpConfig.ioGroups ?? []).map((group) => ({
        ...group,
        id: newUuid(),
        ioPoints: (group.ioPoints ?? []).map((point) => ({
          ...point,
          id: newUuid(),
          iecLocation: '',
          alias: undefined,
        })),
      })),
    }
  }

  if (next.ethercatConfig) {
    const copied = new Set<string>()
    next.ethercatConfig = {
      ...next.ethercatConfig,
      devices: (next.ethercatConfig.devices ?? []).map((slave) => {
        const name = generateUniqueSlaveName(
          slave.name,
          (candidate) => copied.has(candidate) || slaveNameTaken(candidate),
        )
        copied.add(name)
        return {
          ...slave,
          id: newUuid(),
          name,
          channelMappings: (slave.channelMappings ?? []).map((mapping) => ({
            ...mapping,
            iecLocation: '',
            alias: undefined,
          })),
          modules: slave.modules?.map((module) => ({
            ...module,
            id: newUuid(),
            channelMappings: module.channelMappings.map((mapping) => ({
              ...mapping,
              iecLocation: '',
              alias: undefined,
            })),
          })),
        }
      }),
    }
  }

  return next
}

function renameElement(
  state: SharedRootState,
  oldName: string,
  newName: string,
  updateInProject: (oldName: string, newName: string) => { ok: boolean; message?: string } | void,
  afterRename?: (oldName: string, newName: string) => void,
) {
  const nameCheck = validateElementName(newName)
  if (!nameCheck.ok) return { ok: false as const, message: nameCheck.message }

  const result = updateInProject(oldName, newName)
  if (result && !result.ok) return { ok: false as const, message: result.message }

  state.editorActions.updateEditorName(oldName, newName)
  state.fileActions.updateFile({ name: oldName, newName })
  state.tabsActions.updateTabName(oldName, newName)

  state.ladderFlowActions.renameLadderFlow(oldName, newName)
  state.fbdFlowActions.renameFBDFlow(oldName, newName)

  state.snapshotActions.renameHistory(oldName, newName)

  afterRename?.(oldName, newName)

  state.sharedWorkspaceActions.handleFileAndWorkspaceSavedState(newName)

  return { ok: true as const }
}

/** Clears the saved-depth marker of the POUs `names`, whose code changed outside their own history. */
function forgetSavedDepth(
  setState: Parameters<StateCreator<SharedRootState, [], [], SharedSlice>>[0],
  names: string[],
) {
  if (names.length === 0) return
  setState(
    produce((state: SharedRootState) => {
      for (const name of names) {
        const history = state.undoRedo[name]
        if (history) history.savedAtDepth = null
      }
    }),
  )
}

/** Sets the `expected` code of the linked POUs of the top snapshot of `pouName`'s `stack` to their current code. */
function markLinkedExpected(
  getState: () => SharedRootState,
  setState: Parameters<StateCreator<SharedRootState, [], [], SharedSlice>>[0],
  pouName: string,
  stack: 'past' | 'future',
): void {
  const snapshots = getState().undoRedo[pouName]?.[stack]
  const top = snapshots?.[snapshots.length - 1]
  if (!top?.linkedPous) return
  const marked = withExpectedCode(getState(), top.linkedPous)
  setState(
    produce((state: SharedRootState) => {
      const list = state.undoRedo[pouName]?.[stack]
      const last = list?.[list.length - 1]
      if (last) last.linkedPous = marked
    }),
  )
}

/** `<name>_copy`, then `_copy_2`, `_copy_3`: the first free POU name. */
function freeCopyName(state: SharedRootState, name: string): string {
  const first = `${name}_copy`
  let candidate = first
  for (let n = 2; elementNameCollision(state, candidate, 'pou') !== null; n++) candidate = `${first}_${n}`
  return candidate
}

const createSharedSlice: StateCreator<SharedRootState, [], [], SharedSlice> = (setState, getState) => ({
  undoRedo: {},
  pendingDatatypeRename: null,
  pendingDatatypeDelete: null,
  pendingHmiRename: null,

  pouActions: {
    create: ({ type, name, language }) => {
      const state = getState()
      const collision = elementNameCollision(state, name, 'pou')
      if (collision) return { ok: false, message: collision }

      const nameCheck = validateElementName(name)
      if (!nameCheck.ok) return nameCheck

      const pouDto = createPouObject({ type, name, language })
      const result = state.projectActions.createPou(pouDto)
      /* istanbul ignore next -- defensive: shared slice already validates name uniqueness */
      if (!result.ok) return { ok: false, message: result.message }

      if (language === 'ld') {
        state.ladderFlowActions.addLadderFlow(pouDto.data.body.value as LadderFlowType)
      } else if (language === 'fbd') {
        state.fbdFlowActions.addFBDFlow(pouDto.data.body.value as FBDFlowType)
      }

      const editorModel = createEditorObjectForPou(name, type, language)
      state.editorActions.addModel(editorModel)

      state.fileActions.addFile({ name, type, filePath: name, isNew: true })

      state.tabsActions.updateTabs({
        name,
        elementType: { type, language },
      })
      state.tabsActions.setSelectedTab(name)
      state.editorActions.setEditor(editorModel)

      if (type !== 'program') {
        state.libraryActions.addLibrary(name, type)
      }

      state.sharedWorkspaceActions.handleFileAndWorkspaceSavedState(name)

      return { ok: true }
    },

    deleteRequest: (name) => {
      getState().modalActions.openModal('confirm-delete-element', { name, elementType: 'pou' })
    },

    delete: (name) => {
      const remove = (pouName: string) =>
        deleteElement(
          getState(),
          pouName,
          (n) => getState().projectActions.deletePou(n),
          (n) => {
            getState().libraryActions.removeUserLibrary(n)
            getState().snapshotActions.forgetLinked(n)
          },
        )
      const blocks = getState().sfcBlocks ?? []
      for (const block of blocks.filter((candidate) => candidate.pou === name)) remove(block.name)
      const result = remove(name)
      getState().sfcBlockActions?.set(blocks.filter((candidate) => candidate.pou !== name && candidate.name !== name))
      return result
    },

    rename: (oldName, newName) => {
      const state = getState()
      if (oldName === newName) return { ok: true }

      const collision = elementNameCollision(state, newName, 'pou', oldName)
      if (collision) return { ok: false, message: collision }

      return renameElement(
        state,
        oldName,
        newName,
        (o, n) => {
          state.projectActions.updatePouName(o, n)
        },
        (o, n) => {
          const block = state.sfcBlocks?.find((candidate) => candidate.name === o)
          state.sfcBlockActions?.renamePou(o, n)
          state.libraryActions.updateLibraryName(o, n)
          if (block?.kind === 'transition') renameInBlock(getState(), n, o, n)
          const owner = block ? getState().project.data.pous.find((pou) => pou.name === block.pou) : undefined
          if (!block || !owner || !isSfcChart(owner.body.value)) return
          const chart = renameBlockReferences(owner.body.value, block.kind, o, n)
          if (chart === owner.body.value) return
          state.projectActions.updatePou({ name: owner.name, content: { language: 'sfc', value: chart } })
          state.sharedWorkspaceActions.handleFileAndWorkspaceSavedState(owner.name)
        },
      )
    },

    duplicate: (sourceName, newName) => {
      const state = getState()
      const sourcePou = state.project.data.pous.find((p) => p.name === sourceName)
      if (!sourcePou) return { ok: false, message: 'Source POU not found' }

      const collision = elementNameCollision(state, newName, 'pou')
      if (collision) return { ok: false, message: collision }

      const nameCheck = validateElementName(newName)
      if (!nameCheck.ok) return nameCheck

      const language = sourcePou.body.language as 'il' | 'st' | 'ld' | 'sfc' | 'fbd' | 'python' | 'cpp'
      const pouDto = createPouObject({ type: sourcePou.pouType, name: newName, language })

      pouDto.data.body = { ...sourcePou.body }
      pouDto.data.variables = sourcePou.interface?.variables ? [...sourcePou.interface.variables] : []
      pouDto.data.documentation = sourcePou.documentation ?? ''
      if (sourcePou.pouType === 'function' && 'returnType' in pouDto.data) {
        pouDto.data.returnType = sourcePou.interface?.returnType ?? 'BOOL'
      }

      const result = state.projectActions.createPou(pouDto)
      /* istanbul ignore next -- defensive: shared slice already validates name uniqueness */
      if (!result.ok) return { ok: false, message: result.message }

      if (language === 'ld') {
        state.ladderFlowActions.addLadderFlow({
          ...(pouDto.data.body.value as LadderFlowType),
          name: newName,
        })
      } else if (language === 'fbd') {
        state.fbdFlowActions.addFBDFlow({
          ...(pouDto.data.body.value as FBDFlowType),
          name: newName,
        })
      }

      const editorModel = createEditorObjectForPou(newName, sourcePou.pouType, language)
      state.editorActions.addModel(editorModel)
      state.fileActions.addFile({ name: newName, type: sourcePou.pouType, filePath: newName, isNew: true })

      const blocks = state.sfcBlocks ?? []
      const sourceBlock = blocks.find((block) => block.name === sourceName)
      if (sourceBlock) {
        state.sfcBlockActions?.create({ ...sourceBlock, name: newName })
        if (sourceBlock.kind === 'transition') renameInBlock(getState(), newName, sourceName, newName)
      } else if (sourcePou.pouType !== 'program') {
        state.libraryActions.addLibrary(newName, sourcePou.pouType)
      }

      state.sharedWorkspaceActions.handleFileAndWorkspaceSavedState(newName)

      if (language === 'sfc') {
        for (const block of blocks.filter((candidate) => candidate.pou === sourceName)) {
          const copy = freeCopyName(getState(), block.name)
          const copied = getState().pouActions.duplicate(block.name, copy)
          if (!copied.ok) return copied
          const current = getState().sfcBlocks ?? []
          state.sfcBlockActions?.set(
            current.map((candidate) => (candidate.name === copy ? { ...candidate, pou: newName } : candidate)),
          )
          const chart = getState().project.data.pous.find((pou) => pou.name === newName)?.body.value
          if (!isSfcChart(chart)) continue
          const renamed = renameBlockReferences(chart, block.kind, block.name, copy)
          if (renamed !== chart) {
            state.projectActions.updatePou({ name: newName, content: { language: 'sfc', value: renamed } })
          }
        }
      }

      return { ok: true }
    },
  },

  globalVariableListActions: {
    create: (name) => {
      const state = getState()
      const collision = elementNameCollision(state, name, 'global-variable-list')
      if (collision) return { ok: false, message: collision }

      const nameCheck = validateElementName(name)
      if (!nameCheck.ok) return nameCheck

      const result = state.projectActions.createGlobalVariableList(name)
      /* istanbul ignore next -- defensive: the collision gate above already ran */
      if (!result.ok) return { ok: false, message: result.message }

      const editorModel = CreateGlobalVariableListEditor(name)
      state.editorActions.addModel(editorModel)
      state.fileActions.addFile({ name, type: 'global-variable-list', filePath: name, isNew: true })
      state.tabsActions.updateTabs({ name, elementType: { type: 'global-variable-list' } })
      state.tabsActions.setSelectedTab(name)
      state.editorActions.setEditor(editorModel)
      state.sharedWorkspaceActions.handleFileAndWorkspaceSavedState(name)

      return { ok: true }
    },

    deleteRequest: (name) => {
      getState().modalActions.openModal('confirm-delete-element', {
        name,
        elementType: 'global-variable-list',
      })
    },

    delete: (name) => deleteElement(getState(), name, (n) => getState().projectActions.deleteGlobalVariableList(n)),

    rename: (oldName, newName) => {
      const state = getState()
      const collision = elementNameCollision(state, newName, 'global-variable-list', oldName)
      if (collision) return { ok: false, message: collision }

      const nameCheck = validateElementName(newName)
      if (!nameCheck.ok) return nameCheck

      const reconcile = state.projectActions.reconcileGlobalVariableListText(oldName)
      if (!reconcile.ok) return { ok: false, message: reconcile.message }

      if (newName !== oldName) {
        const staleFlows = flushFlowWriteBacks(getState)
        if (staleFlows.length > 0) {
          return {
            ok: false,
            message: `The graphical body of ${staleFlows.join(', ')} is invalid, so references to "${oldName}" could not be rewritten. Fix it and rename again.`,
          }
        }

        const fresh = getState()
        const impact = findGlobalVariableListReferences(oldName, fresh.project.data.pous)
        if (impact.totalReferences > 0) {
          fresh.projectActions.propagateGlobalVariableListRename(oldName, newName)

          for (const pouName of impact.byPou.keys()) {
            getState().sharedWorkspaceActions.handleFileAndWorkspaceSavedState(pouName)

            const pou = getState().project.data.pous.find((p) => p.name === pouName)
            if (pou?.body.language === 'ld') {
              const flow = structuredClone(pou.body.value) as LadderFlowType
              getState().ladderFlowActions.addLadderFlow({ ...flow, name: pouName })
            }
            if (pou?.body.language === 'fbd') {
              const flow = structuredClone(pou.body.value) as FBDFlowType
              getState().fbdFlowActions.addFBDFlow({ ...flow, name: pouName })
            }
          }
        }
      }

      const result = renameElement(state, oldName, newName, (o, n) => {
        state.projectActions.updateGlobalVariableListName(o, n)
      })
      if (result.ok) getState().projectActions.regenerateGlobalVariableListText(newName)
      return result
    },

    duplicate: (sourceName, newName) => {
      const state = getState()
      const source = (state.project.data.globalVariableLists ?? []).find((l) => nameMatches(l.name, sourceName))
      if (!source) return { ok: false, message: 'Global variable list not found' }

      const collision = elementNameCollision(state, newName, 'global-variable-list')
      if (collision) return { ok: false, message: collision }

      const nameCheck = validateElementName(newName)
      if (!nameCheck.ok) return nameCheck

      const reconcile = state.projectActions.reconcileGlobalVariableListText(sourceName)
      if (!reconcile.ok) return { ok: false, message: reconcile.message }

      const created = getState().projectActions.duplicateGlobalVariableList(sourceName, newName)
      /* istanbul ignore next -- defensive: the collision gate above already ran */
      if (!created.ok) return { ok: false, message: created.message }

      const editorModel = CreateGlobalVariableListEditor(newName)
      getState().editorActions.addModel(editorModel)
      getState().fileActions.addFile({ name: newName, type: 'global-variable-list', filePath: newName, isNew: true })
      getState().sharedWorkspaceActions.handleFileAndWorkspaceSavedState(newName)

      return { ok: true }
    },
  },

  datatypeActions: {
    create: ({ name, derivation }) => {
      const state = getState()
      const collision = elementNameCollision(state, name, 'data-type')
      if (collision) return { ok: false, message: collision }

      const nameCheck = validateElementName(name)
      if (!nameCheck.ok) return nameCheck

      const datatype = createDatatypeObject({ name, derivation })
      const result = state.projectActions.createDatatype({ data: datatype })
      /* istanbul ignore next -- defensive: shared slice already validates name uniqueness */
      if (!result.ok) return { ok: false, message: result.message }

      const editorModel = createEditorObjectForDatatype(name, derivation)
      state.editorActions.addModel(editorModel)
      state.fileActions.addFile({ name, type: 'data-type', filePath: name, isNew: true })

      state.tabsActions.updateTabs({
        name,
        elementType: { type: 'data-type', derivation },
      })
      state.tabsActions.setSelectedTab(name)
      state.editorActions.setEditor(editorModel)

      state.sharedWorkspaceActions.handleFileAndWorkspaceSavedState(name)

      return { ok: true }
    },

    deleteRequest: (name) => {
      const state = getState()
      if (state.pendingDatatypeDelete || state.pendingDatatypeRename) return
      const impact = findAllReferencesToDataType(
        name,
        state.project.data.pous,
        state.project.data.configurations.resource.globalVariables,
        state.project.data.dataTypes,
        state.project.data.globalVariableLists ?? [],
      )
      if (impact.totalReferences > 0) {
        setState({ pendingDatatypeDelete: { name, impact } })
        return
      }
      state.modalActions.openModal('confirm-delete-element', { name, elementType: 'datatype' })
    },

    delete: (name) => deleteElement(getState(), name, (n) => getState().projectActions.deleteDatatype(n)),

    rename: async (oldName, newName) => {
      const state = getState()
      const collision = elementNameCollision(state, newName, 'data-type', oldName)
      if (collision) return { ok: false, message: collision }

      const datatype = state.project.data.dataTypes.find((d) => d.name === oldName)
      if (!datatype) return { ok: false, message: 'Data type not found' }

      const nameCheck = validateElementName(newName)
      if (!nameCheck.ok) return nameCheck

      const reconcile = state.projectActions.reconcileDatatypeText(oldName)
      if (!reconcile.ok) return { ok: false, message: reconcile.message }

      if (newName !== oldName) {
        const freshState = getState()
        const impact = findAllReferencesToDataType(
          oldName,
          freshState.project.data.pous,
          freshState.project.data.configurations.resource.globalVariables,
          freshState.project.data.dataTypes,
          freshState.project.data.globalVariableLists ?? [],
        )
        if (impact.totalReferences > 0) {
          if (getState().pendingDatatypeRename || getState().pendingDatatypeDelete) {
            return { ok: false, message: 'Another data type change is awaiting confirmation' }
          }
          const confirmed = await new Promise<boolean>((resolve) => {
            setState({ pendingDatatypeRename: { oldName, newName, impact, resolve } })
          })
          if (!confirmed) return { ok: false, cancelled: true, message: 'Rename cancelled' }
          getState().projectActions.propagateDatatypeRename(oldName, newName)
          syncAfterDatatypePropagation(getState(), impact)
        }
      }

      const result = renameElement(getState(), oldName, newName, () => {
        getState().projectActions.updateDatatypeName(oldName, newName)
      })
      if (result.ok) getState().projectActions.regenerateDatatypeText(newName)
      return result
    },

    respondToPendingRename: (confirmed) => {
      const pending = getState().pendingDatatypeRename
      if (!pending) return
      setState({ pendingDatatypeRename: null })
      pending.resolve(confirmed)
    },

    respondToPendingDelete: (confirmed) => {
      const pending = getState().pendingDatatypeDelete
      if (!pending) return
      setState({ pendingDatatypeDelete: null })
      if (confirmed) getState().datatypeActions.delete(pending.name)
    },

    duplicate: (sourceName, newName) => {
      const state = getState()
      const source = state.project.data.dataTypes.find((d) => d.name === sourceName)
      if (!source) return { ok: false, message: 'Data type not found' }

      const collision = elementNameCollision(state, newName, 'data-type')
      if (collision) return { ok: false, message: collision }

      const nameCheck = validateElementName(newName)
      if (!nameCheck.ok) return nameCheck

      const copy = { ...source, name: newName }
      const result = state.projectActions.createDatatype({ data: copy })
      /* istanbul ignore next -- defensive: shared slice already validates name uniqueness */
      if (!result.ok) return { ok: false, message: result.message }

      const editorModel = createEditorObjectForDatatype(newName, source.derivation)
      state.editorActions.addModel(editorModel)
      state.fileActions.addFile({ name: newName, type: 'data-type', filePath: newName, isNew: true })

      state.sharedWorkspaceActions.handleFileAndWorkspaceSavedState(newName)

      return { ok: true }
    },
  },

  hmiActions: {
    create: (kind, name, options) => {
      const state = getState()
      const collision = elementNameCollision(state, name, hmiNameKind(kind))
      if (collision) return { ok: false, message: collision }
      const nameCheck = validateElementName(name)
      if (!nameCheck.ok) return nameCheck

      const hadHmi = state.project.data.hmi !== undefined
      state.projectActions.createHmiElement(
        kind,
        name,
        options?.source ??
          (kind === 'screen'
            ? newHmiScreenSource(name)
            : newHmiWidgetSource(name, isLibraryProject(state.project.meta) ? state.project.meta.name : undefined)),
      )
      if (!hadHmi && !isLibraryProject(state.project.meta)) {
        state.fileActions.addFile({
          name: HMI_SETTINGS_TAB_NAME,
          type: 'hmi-settings',
          filePath: HMI_SETTINGS_TAB_NAME,
          isNew: true,
        })
        state.sharedWorkspaceActions.handleFileAndWorkspaceSavedState(HMI_SETTINGS_TAB_NAME)
      }
      if (options?.background)
        state.fileActions.addFile({
          name,
          type: kind === 'screen' ? 'hmi-screen' : 'hmi-widget',
          filePath: name,
          isNew: true,
        })
      else openHmiTab(getState(), kind, name, true)
      state.sharedWorkspaceActions.handleFileAndWorkspaceSavedState(name)
      return { ok: true }
    },

    deleteRequest: (kind, name) => {
      getState().modalActions.openModal('confirm-delete-element', {
        name,
        elementType: kind === 'screen' ? 'hmi-screen' : 'hmi-widget',
      })
    },

    delete: (kind, name) =>
      deleteElement(getState(), name, (n) => {
        getState().projectActions.deleteHmiElement(kind, n)
        getState().hmiDesignerActions.forgetEntry(kind, n)
      }),

    rename: async (kind, oldName, newName) => {
      const state = getState()
      if (oldName === newName) return { ok: true }
      const collision = elementNameCollision(state, newName, hmiNameKind(kind), oldName)
      if (collision) return { ok: false, message: collision }
      const nameCheck = validateElementName(newName)
      if (!nameCheck.ok) return nameCheck

      const impact = findHmiReferences(kind, oldName, state.project.data.hmi)
      if (impact.totalReferences > 0) {
        if (getState().pendingHmiRename) return { ok: false, message: 'Another HMI rename is awaiting confirmation' }
        const renameReferences = await new Promise<boolean | null>((resolve) => {
          setState({ pendingHmiRename: { kind, oldName, newName, impact, resolve } })
        })
        if (renameReferences === null) return { ok: false, cancelled: true, message: 'Rename cancelled' }
        if (renameReferences) {
          getState().projectActions.propagateHmiRename(kind, oldName, newName)
          for (const element of new Set(impact.references.map((r) => r.element)))
            getState().sharedWorkspaceActions.handleFileAndWorkspaceSavedState(element)
        }
      }
      return renameElement(getState(), oldName, newName, (o, n) => {
        getState().projectActions.renameHmiElement(kind, o, n)
        getState().hmiDesignerActions.renameEntry(kind, o, n)
      })
    },

    respondToPendingRename: (renameReferences) => {
      const pending = getState().pendingHmiRename
      if (!pending) return
      setState({ pendingHmiRename: null })
      pending.resolve(renameReferences)
    },

    duplicate: (kind, sourceName, newName) => {
      const state = getState()
      const list = kind === 'screen' ? state.project.data.hmi?.screens : state.project.data.hmi?.widgets
      const source = list?.find((f) => f.name === sourceName)
      if (!source) return { ok: false, message: `${kind === 'screen' ? 'Screen' : 'Widget block'} not found` }
      const collision = elementNameCollision(state, newName, hmiNameKind(kind))
      if (collision) return { ok: false, message: collision }
      const nameCheck = validateElementName(newName)
      if (!nameCheck.ok) return nameCheck
      state.projectActions.createHmiElement(kind, newName, renameBlockHeader(source.source, sourceName, newName))
      openHmiTab(getState(), kind, newName, true)
      state.sharedWorkspaceActions.handleFileAndWorkspaceSavedState(newName)
      return { ok: true }
    },

    openSettings: () => {
      const state = getState()
      if (!state.project.data.hmi) return
      const model = CreateHmiSettingsEditor()
      state.editorActions.addModel(model)
      state.tabsActions.updateTabs({ name: HMI_SETTINGS_TAB_NAME, elementType: { type: 'hmi-settings' } })
      state.tabsActions.setSelectedTab(HMI_SETTINGS_TAB_NAME)
      state.editorActions.setEditor(model)
    },
  },

  serverActions: {
    create: ({ name, protocol }) => {
      const state = getState()
      const collision = elementNameCollision(state, name, 'server')
      if (collision) return { ok: false, message: collision }

      const nameCheck = validateElementName(name)
      if (!nameCheck.ok) return nameCheck

      const result = state.projectActions.createServer({ data: { name, protocol } })
      if (!result.ok) return { ok: false, message: result.message }

      const editorModel = CreateServerEditor(name, protocol)
      state.editorActions.addModel(editorModel)
      state.fileActions.addFile({ name, type: 'server', filePath: name, isNew: true })
      state.tabsActions.updateTabs({ name, elementType: { type: 'server', protocol } })
      state.tabsActions.setSelectedTab(name)
      state.editorActions.setEditor(editorModel)

      state.sharedWorkspaceActions.handleFileAndWorkspaceSavedState(name)

      return { ok: true }
    },

    deleteRequest: (name) => {
      getState().modalActions.openModal('confirm-delete-element', { name, elementType: 'server' })
    },

    delete: (name) => deleteElement(getState(), name, (n) => getState().projectActions.deleteServer(n)),

    rename: (oldName, newName) => {
      const state = getState()
      if (oldName === newName) return { ok: true }

      const collision = elementNameCollision(state, newName, 'server', oldName)
      if (collision) return { ok: false, message: collision }

      return renameElement(state, oldName, newName, (o, n) => state.projectActions.updateServerName(o, n))
    },

    duplicate: (sourceName, newName) => {
      const state = getState()
      const source = (state.project.data.servers ?? []).find((s) => s.name === sourceName)
      if (!source) return { ok: false, message: 'Server not found' }

      const collision = elementNameCollision(state, newName, 'server')
      if (collision) return { ok: false, message: collision }

      const nameCheck = validateElementName(newName)
      if (!nameCheck.ok) return nameCheck

      const copy = { ...structuredClone(source), name: newName }
      const result = state.projectActions.createServer({ data: copy })
      if (!result.ok) return { ok: false, message: result.message }

      const editorModel = CreateServerEditor(newName, source.protocol)
      state.editorActions.addModel(editorModel)
      state.fileActions.addFile({ name: newName, type: 'server', filePath: newName, isNew: true })

      state.sharedWorkspaceActions.handleFileAndWorkspaceSavedState(newName)

      return { ok: true }
    },
  },

  remoteDeviceActions: {
    create: ({ name, protocol }) => {
      const state = getState()
      const collision = elementNameCollision(state, name, 'remote-device')
      if (collision) return { ok: false, message: collision }

      const nameCheck = validateElementName(name)
      if (!nameCheck.ok) return nameCheck

      const result = state.projectActions.createRemoteDevice({ data: { name, protocol } })
      /* istanbul ignore next -- defensive: shared slice already validates name uniqueness */
      if (!result.ok) return { ok: false, message: result.message }

      const editorModel = CreateRemoteDeviceEditor(name, protocol)
      state.editorActions.addModel(editorModel)
      state.fileActions.addFile({ name, type: 'remote-device', filePath: name, isNew: true })
      state.tabsActions.updateTabs({ name, elementType: { type: 'remote-device', protocol } })
      state.tabsActions.setSelectedTab(name)
      state.editorActions.setEditor(editorModel)

      state.sharedWorkspaceActions.handleFileAndWorkspaceSavedState(name)

      return { ok: true }
    },

    deleteRequest: (name) => {
      getState().modalActions.openModal('confirm-delete-element', { name, elementType: 'remote-device' })
    },

    delete: (name) => {
      const state = getState()
      const bus = state.project.data.remoteDevices?.find((d) => d.name === name)
      const children = bus?.protocol === 'ethercat' ? (bus.ethercatConfig?.devices ?? []) : []
      for (const childId of children.map((d) => d.id)) {
        state.ethercatDeviceActions.delete(name, childId)
      }
      return deleteElement(getState(), name, (n) => getState().projectActions.deleteRemoteDevice(n))
    },

    rename: (oldName, newName) => {
      const state = getState()
      if (oldName === newName) return { ok: true }

      const collision = elementNameCollision(state, newName, 'remote-device', oldName)
      if (collision) return { ok: false, message: collision }

      return renameElement(state, oldName, newName, (o, n) => state.projectActions.updateRemoteDeviceName(o, n))
    },

    duplicate: (sourceName, newName) => {
      const state = getState()
      const source = (state.project.data.remoteDevices ?? []).find((d) => d.name === sourceName)
      if (!source) return { ok: false, message: 'Remote device not found' }

      const collision = elementNameCollision(state, newName, 'remote-device')
      if (collision) return { ok: false, message: collision }

      const nameCheck = validateElementName(newName)
      if (!nameCheck.ok) return nameCheck

      const copy = {
        ...duplicateRemoteDeviceIdentity(
          structuredClone(source),
          (name) => elementNameCollision(state, name, 'ethercat-slave') !== null,
        ),
        name: newName,
      }
      const result = state.projectActions.createRemoteDevice({ data: copy })
      /* istanbul ignore next -- defensive: shared slice already validates name uniqueness */
      if (!result.ok) return { ok: false, message: result.message }

      const editorModel = CreateRemoteDeviceEditor(newName, source.protocol)
      state.editorActions.addModel(editorModel)
      state.fileActions.addFile({ name: newName, type: 'remote-device', filePath: newName, isNew: true })

      state.sharedWorkspaceActions.handleFileAndWorkspaceSavedState(newName)

      return { ok: true }
    },
  },

  ethercatDeviceActions: {
    deleteModule: (busName, deviceId, moduleId) => {
      const state = getState()
      const remoteDevice = state.project.data.remoteDevices?.find((d) => d.name === busName)
      if (!remoteDevice) return { ok: false, message: 'Bus not found' }

      const device = remoteDevice.ethercatConfig?.devices?.find((d) => d.id === deviceId)
      if (!device) return { ok: false, message: 'EtherCAT device not found' }

      const module = device.modules?.find((m) => m.id === moduleId)
      if (!module) return { ok: false, message: 'Module not found' }
      const moduleName = module.name

      const spec = device.slotsSpec
      const nextModules =
        spec === undefined
          ? (device.modules ?? []).filter((m) => m.id !== moduleId)
          : removeModuleAndCompact(device.modules ?? [], moduleId, spec)
      state.projectActions.updateEthercatConfig(busName, {
        masterConfig: remoteDevice.ethercatConfig?.masterConfig ?? {
          networkInterface: 'eth0',
          cycleTimeUs: 1000,
          watchdogTimeoutCycles: 3,
        },
        devices: (remoteDevice.ethercatConfig?.devices ?? []).map((d) =>
          d.id === deviceId ? { ...d, modules: nextModules.length > 0 ? nextModules : undefined } : d,
        ),
      })

      const tabName = `${device.name}/${moduleName}`
      state.editorActions.removeModel(tabName)
      state.tabsActions.removeTab(tabName)
      const currentEditor = state.editor
      if (currentEditor.type !== 'available' && currentEditor.meta.name === tabName) {
        state.editorActions.clearEditor()
      }

      return { ok: true }
    },

    delete: (busName, deviceId) => {
      const state = getState()
      const remoteDevice = state.project.data.remoteDevices?.find((d) => d.name === busName)
      if (!remoteDevice) return { ok: false, message: 'Bus not found' }

      const device = remoteDevice.ethercatConfig?.devices?.find((d) => d.id === deviceId)
      if (!device) return { ok: false, message: 'EtherCAT device not found' }

      const deviceName = device.name
      state.projectActions.updateEthercatConfig(busName, {
        masterConfig: remoteDevice.ethercatConfig?.masterConfig ?? {
          networkInterface: 'eth0',
          cycleTimeUs: 1000,
          watchdogTimeoutCycles: 3,
        },
        devices: (remoteDevice.ethercatConfig?.devices ?? []).filter((d) => d.id !== deviceId),
      })
      state.editorActions.removeModel(deviceName)
      state.tabsActions.removeTab(deviceName)
      state.fileActions.removeFile({ name: deviceName })

      const currentEditor = state.editor
      if (currentEditor.type !== 'available' && currentEditor.meta.name === deviceName) {
        state.editorActions.clearEditor()
      }

      return { ok: true }
    },

    rename: (busName, deviceId, newName) => {
      const state = getState()
      const remoteDevice = state.project.data.remoteDevices?.find((d) => d.name === busName)
      if (!remoteDevice) return { ok: false, message: 'Bus not found' }

      const devices = remoteDevice.ethercatConfig?.devices ?? []
      const device = devices.find((d) => d.id === deviceId)
      if (!device) return { ok: false, message: 'EtherCAT device not found' }

      const oldName = device.name
      if (device.cia402?.enabled && !isValidIecIdentifier(newName)) {
        return {
          ok: false,
          message: `"${newName}" is not a valid axis name. Use letters, digits, and underscores, starting with a letter or underscore.`,
        }
      }
      const collision = elementNameCollision(state, newName, 'ethercat-slave', oldName)
      if (collision) return { ok: false, message: collision }
      const updatedDevices = devices.map((d) => (d.id === deviceId ? { ...d, name: newName } : d))
      state.projectActions.updateEthercatConfig(busName, {
        masterConfig: remoteDevice.ethercatConfig?.masterConfig ?? {
          networkInterface: 'eth0',
          cycleTimeUs: 1000,
          watchdogTimeoutCycles: 3,
        },
        devices: updatedDevices,
      })
      state.editorActions.updateEditorName(oldName, newName)
      state.tabsActions.updateTabName(oldName, newName)
      state.fileActions.updateFile({ name: oldName, newName })

      return { ok: true }
    },
  },

  sharedWorkspaceActions: {
    handleFileAndWorkspaceSavedState: (name) => {
      const { file } = getState().fileActions.getFile({ name })
      if (!file) {
        console.warn(`File with name ${name} does not exist.`)
        return
      }

      if (file.saved) {
        getState().fileActions.updateFile({ name, saved: false })
      }

      if (getState().workspace.editingState !== 'unsaved') {
        getState().workspaceActions.setEditingState('unsaved')
      }
    },

    closeFile: (name) => {
      const fileExists = getState().files[name] !== undefined
      if (fileExists) {
        const isSaved = getState().fileActions.getSavedState({ name })
        if (!isSaved) {
          getState().modalActions.openModal('save-changes-file', { fileName: name })
          return { success: false }
        }
      }

      return getState().sharedWorkspaceActions.forceCloseFile(name)
    },

    forceCloseFile: (name) => {
      getState().tabsActions.removeTab(name)
      getState().editorActions.removeModel(name)

      const filteredTabs = getState().tabs
      const nextTab = filteredTabs[filteredTabs.length - 1]
      if (!nextTab) {
        getState().editorActions.setEditor({ type: 'available', meta: { name: '' } })
        getState().tabsActions.setSelectedTab('')
        getState().workspaceActions.setSelectedProjectTreeLeaf({ label: '', type: null })
        return { success: true }
      }

      const editor = getState().editorActions.getEditorFromEditors(nextTab.name) || CreateEditorObjectFromTab(nextTab)
      getState().editorActions.setEditor(editor)
      getState().tabsActions.setSelectedTab(nextTab.name)
      getState().workspaceActions.setSelectedProjectTreeLeaf({
        label: nextTab.name,
        type:
          nextTab.elementType.type === 'diff-viewer' ||
          nextTab.elementType.type === 'agent-review' ||
          nextTab.elementType.type === 'diagnostics'
            ? null
            : nextTab.elementType.type,
      })

      return { success: true }
    },

    openRetrievedProject: (data) => {
      getState().sharedWorkspaceActions.handleOpenProjectResponse({
        ...data,
        aiAssistantEnabled: getState().workspace.aiAssistantEnabled,
      })
      getState().workspaceActions.setIsEphemeralProject(true)
    },

    hasUnsavedChanges: () => {
      const editingState = getState().workspace.editingState
      const isFilesSaved = getState().fileActions.checkIfAllFilesAreSaved()
      return !isFilesSaved || editingState === 'unsaved'
    },

    closeProject: () => {
      if (getState().sharedWorkspaceActions.hasUnsavedChanges()) {
        getState().modalActions.openModal('save-changes-project', {
          validationContext: 'close-project',
        })
        return { pendingConfirmation: true }
      }
      getState().sharedWorkspaceActions.clearStatesOnCloseProject()
      return { pendingConfirmation: false }
    },

    clearStatesOnCloseProject: () => {
      const pendingRename = getState().pendingDatatypeRename
      const pendingHmiRename = getState().pendingHmiRename
      setState({ pendingDatatypeRename: null, pendingDatatypeDelete: null, pendingHmiRename: null })
      getState().hmiDesignerActions.clear()
      pendingRename?.resolve(false)
      pendingHmiRename?.resolve(null)
      getState().editorActions.clearEditor()
      getState().tabsActions.clearTabs()
      getState().libraryActions.clearUserLibraries()
      getState().fbdFlowActions.clearFBDFlows()
      getState().ladderFlowActions.clearLadderFlows()
      getState().aiShellActions.endSession()
      getState().sfcBlockActions?.set([])
      getState().projectActions.clearProjects()
      getState().deviceActions.clearDeviceDefinitions()
      getState().workspaceActions.clearWorkspace()
      getState().fileActions.clearFiles()
      getState().consoleActions.clearLogs()
      getState().consoleActions.closeProjectConsole()
      getState().historyActions.clearHistory()
      getState().searchActions.clearSearch()
      getState().modalActions.closeModal()
      getState().versionControlActions.clearVersionControlState()
      getState().aiActions.clearConversation()
      getState().aiActions.closeAIReview()
      getState().runtimeProvisioningActions.requestDetachOnProjectClose()
    },

    handleOpenProjectResponse: (data) => {
      cancelFlowWriteBacks()
      getState().sharedWorkspaceActions.clearStatesOnCloseProject()
      getState().consoleActions.openProjectConsole()
      getState().workspaceActions.setEditingState('saved')
      getState().versionControlActions.setHeadContent(null)
      getState().workspaceActions.setCanEdit(data.canEdit !== false)
      getState().workspaceActions.setAutoSaveOnBuild(data.autoSaveOnBuild !== false)
      getState().workspaceActions.setAiAssistantEnabled(data.aiAssistantEnabled !== false)

      if (data.fatalErrors?.length) {
        getState().projectActions.setProject({
          meta: data.meta,
          data: {
            ...data.projectData,
            pous: [],
            dataTypes: [],
            globalVariableLists: [],
            servers: [],
            remoteDevices: [],
            hmi: undefined,
            configurations: { resource: { tasks: [], instances: [], globalVariables: [] } },
          },
        })
        getState().workspaceActions.setCanEdit(false)
        for (const message of data.fatalErrors) {
          getState().consoleActions.addLog({ level: 'error', message })
        }
        getState().consoleActions.addLog({
          level: 'error',
          message:
            'The project was opened empty and read-only so the unreadable file is not overwritten. Fix the file listed above, then reopen the project.',
        })
        return
      }

      if (data.warnings) {
        for (const message of data.warnings) {
          getState().consoleActions.addLog({ level: 'warning', message })
        }
      }

      getState().projectActions.setProject({
        meta: data.meta,
        data: data.projectData,
      })
      getState().sfcBlockActions?.set(data.sfcBlocks ?? [])
      getState().projectActions.setUnparsedDataTypeFiles(data.unparsedDataTypeFiles ?? [])
      getState().versionControlActions.setRawLoadedContent(data.rawLoadedFiles ?? {})
      getState().projectActions.setDataTypesNeedMigration(data.dataTypesNeedMigration ?? false)

      const unparsedDataTypes = (data.unparsedDataTypeFiles ?? []).flatMap((file) => {
        const name = file.relativePath.split('/').pop()?.replace(/\.dt$/i, '')
        if (!name) return []
        const taken = [
          ...data.projectData.pous,
          ...data.projectData.dataTypes,
          ...(data.projectData.globalVariableLists ?? []),
        ].some((element) => element.name.toLowerCase() === name.toLowerCase())
        if (taken) return []
        return [{ name, content: file.content, derivation: guessDatatypeDerivation(file.content) }]
      })

      const pous = data.projectData.pous

      const systemLibraries = getState().libraries.system
      const userPous = pous.filter((pou) => pou.pouType !== 'program')
      const userPouNames = userPous.map((pou) => pou.name.toUpperCase())
      let restampedCount = 0
      const convertibleInOutPous = new Set<string>()
      const libraryInOutBlocks = new Set<string>()

      const scanLegacyInOut = (nodes: unknown[] | undefined, pouName: string): void => {
        for (const node of nodes ?? []) {
          if (!hasLegacyInOutOutputHandle(node as Parameters<typeof hasLegacyInOutOutputHandle>[0])) continue
          const name = (node as { data?: { variant?: { name?: string } } }).data?.variant?.name
          if (name !== undefined && userPouNames.includes(name.toUpperCase())) convertibleInOutPous.add(pouName)
          else if (name !== undefined) libraryInOutBlocks.add(name)
        }
      }

      const relaidPous: string[] = []
      const relayoutWarnings: string[] = []
      pous.forEach((pou) => {
        if (pou.body.language === 'ld') {
          const bodyValue = structuredClone(pou.body.value) as LadderFlowType
          restampedCount += restampFlowBlockVariants([bodyValue], systemLibraries, userPous)
          for (const rung of bodyValue.rungs ?? []) scanLegacyInOut(rung.nodes, pou.name)
          const migration = migrateLadderRungs(
            pou.name,
            bodyValue.rungs ?? [],
            pouLabelSource(data.projectData, pou.name),
          )
          relayoutWarnings.push(...migration.warnings)
          if (migration.changed) relaidPous.push(pou.name)
          getState().ladderFlowActions.addLadderFlow({ ...bodyValue, rungs: migration.rungs, name: pou.name })
        }
        if (pou.body.language === 'fbd') {
          const bodyValue = structuredClone(pou.body.value) as FBDFlowType
          restampedCount += restampFlowBlockVariants([bodyValue], systemLibraries, userPous)
          scanLegacyInOut(bodyValue.rung?.nodes, pou.name)
          getState().fbdFlowActions.addFBDFlow({ ...bodyValue, name: pou.name })
        }
      })

      if (restampedCount > 0) {
        getState().consoleActions.addLog({
          level: 'info',
          message: `Refreshed ${restampedCount} block pin type(s) from the current definitions.`,
        })
      }

      if (convertibleInOutPous.size > 0) {
        getState().consoleActions.addLog({
          level: 'warning',
          message:
            `A VAR_IN_OUT parameter is now drawn as a single input-side pin. ` +
            `${convertibleInOutPous.size === 1 ? 'POU' : 'POUs'} ${[...convertibleInOutPous].join(', ')} ` +
            `still ${convertibleInOutPous.size === 1 ? 'contains' : 'contain'} blocks drawn the old way, ` +
            `with a pin on both sides. Hover such a block and click its update badge to convert it — ` +
            `nothing is changed until you do.`,
        })
      }

      if (libraryInOutBlocks.size > 0) {
        getState().consoleActions.addLog({
          level: 'info',
          message:
            `${[...libraryInOutBlocks].sort().join(', ')}: this project places library blocks with a ` +
            `VAR_IN_OUT parameter that were drawn with a pin on both sides. They keep the extra pin, ` +
            `which no longer accepts new connections; existing connections and the generated code are ` +
            `unaffected.`,
        })
      }

      const sfcBlockNames = new Set((data.sfcBlocks ?? []).map((block) => block.name))
      pous.forEach((pou) => {
        if (pou.pouType !== 'program' && !sfcBlockNames.has(pou.name)) {
          getState().libraryActions.addLibrary(pou.name, pou.pouType)
        }
      })

      const projectLibraryRefs = (data.projectData.libraries ?? []).map((ref) => ({
        name: ref.name,
        version: ref.version,
      }))
      getState().libraryActions.setProjectLibraries(projectLibraryRefs)

      if (getState().missingLibraries.length > 0) {
        getState().modalActions.openModal('missing-libraries')
      }

      if (data.deviceConfiguration || data.devicePinMapping) {
        getState().deviceActions.setDeviceDefinitions({
          configuration: data.deviceConfiguration,
          pinMapping: data.devicePinMapping,
        })
      }

      const aliasRepairs = getState().projectActions.normalizeProjectAliases().repairs
      for (const repair of aliasRepairs) {
        getState().consoleActions.addLog({ level: 'warning', message: describeAliasRename(repair) })
      }

      const addressRepair = getState().projectActions.repairIecAddressConflicts()

      {
        const reclassState = getState()
        const {
          project: {
            data: { dataTypes: reclassDataTypes },
          },
          libraries: reclassLibraries,
        } = reclassState

        const reclassContext = buildTypeContext(pous, reclassDataTypes, reclassLibraries)

        pous.forEach((payloadPou) => {
          try {
            const pou = getState().project.data.pous.find((c) => c.name === payloadPou.name) ?? payloadPou
            /* istanbul ignore next -- defensive: interface may be undefined */
            const vars = pou.interface?.variables ?? []
            const stored = pou.variablesText
            const normalized = stored !== undefined ? normalizeOneVariablePerLine(stored, reclassContext) : undefined
            const iecString = normalized ?? generateIecVariablesToString(vars)
            const reparsedVariables = parseIecStringToVariables(iecString, pous, reclassDataTypes, reclassLibraries)

            const validation = validateVariableSet(reparsedVariables)
            if (!validation.ok) {
              if (stored !== undefined) getState().projectActions.setPouVariablesText(pou.name, stored, true)
              const [firstError] = validation.errors
              getState().consoleActions.addLog({
                level: 'error',
                message: `POU "${pou.name}": ${firstError.title.replace(/\.$/, '')} — ${firstError.message} The declarations are shown as text so they can be corrected.`,
              })
              return
            }

            const settled = normalized ?? stored
            if (settled !== undefined) getState().projectActions.setPouVariablesText(pou.name, settled, false)
            getState().projectActions.setPouVariables({
              pouName: pou.name,
              variables: carryEditorMetadata(vars, reparsedVariables),
            })
          } catch (err) {
            const current = getState().project.data.pous.find((c) => c.name === payloadPou.name)
            const stored = current?.variablesText
            if (stored !== undefined) getState().projectActions.setPouVariablesText(payloadPou.name, stored, true)
            console.error(`[Reclassify] Failed to reclassify variables for POU "${payloadPou.name}":`, err)
          }
        })
      }

      {
        const ladderPous = pous.filter((pou) => pou.body.language === 'ld')
        const fbdPous = pous.filter((pou) => pou.body.language === 'fbd')
        const graphicalPous = [...ladderPous, ...fbdPous]
        if (graphicalPous.length) {
          const freshState = getState()
          const freshLadderFlows = freshState.ladderFlows
          const freshFBDFlows = freshState.fbdFlows
          const freshPous = freshState.project.data.pous
          const updateLadderNodes = freshState.ladderFlowActions.updateNodes
          const updateFBDNodes = freshState.fbdFlowActions.updateNodes

          try {
            ladderPous.forEach((pou) => {
              const freshPou = freshPous.find((p) => p.name === pou.name)
              /* istanbul ignore next -- defensive: freshPou always exists since we just loaded it */
              if (freshPou) {
                const pouFlow = freshLadderFlows.filter((flow) => flow.name === pou.name)
                /* istanbul ignore next -- defensive: flow always exists since we just added it */
                if (pouFlow.length > 0) {
                  syncNodesWithVariables(freshPou.interface?.variables ?? [], pouFlow, updateLadderNodes)
                }
              }
            })

            fbdPous.forEach((pou) => {
              const freshPou = freshPous.find((p) => p.name === pou.name)
              /* istanbul ignore next -- defensive: freshPou always exists since we just loaded it */
              if (freshPou) {
                const pouFlow = freshFBDFlows.filter((flow) => flow.name === pou.name)
                /* istanbul ignore next -- defensive: flow always exists since we just added it */
                if (pouFlow.length > 0) {
                  syncNodesWithVariablesFBD(freshPou.interface?.variables ?? [], pouFlow, updateFBDNodes)
                }
              }
            })
          } catch (err) {
            /* istanbul ignore next -- defensive: sync errors should not break project open */
            console.error('[SYNC] Error during node sync:', err)
          }
        }
      }

      const debugVariables = data.projectData.debugVariables
      if (debugVariables) {
        if (debugVariables.global && debugVariables.global.length > 0) {
          const globalVars = getState().project.data.configurations.resource.globalVariables
          debugVariables.global.forEach((varName) => {
            const varIndex = globalVars.findIndex((v) => v.name === varName)
            if (varIndex !== -1) {
              getState().projectActions.updateVariable({
                scope: 'global',
                rowId: varIndex,
                data: { debug: true },
              })
            }
          })
        }

        if (debugVariables.pous) {
          for (const [pouName, varNames] of Object.entries(debugVariables.pous)) {
            const pou = getState().project.data.pous.find((p) => p.name === pouName)
            if (pou) {
              /* istanbul ignore next -- defensive: interface may be undefined */
              const pouVars = pou.interface?.variables ?? []
              varNames.forEach((varName) => {
                const varIndex = pouVars.findIndex((v) => v.name === varName)
                if (varIndex !== -1) {
                  getState().projectActions.updateVariable({
                    scope: 'local',
                    associatedPou: pouName,
                    rowId: varIndex,
                    data: { debug: true },
                  })
                }
              })
            }
          }
        }
      }

      const files: FileSliceDataObject = {}
      pous.forEach((pou) => {
        files[pou.name] = { type: pou.pouType, filePath: pou.name, saved: true }
      })
      data.projectData.dataTypes.forEach((dt) => {
        files[dt.name] = { type: 'data-type', filePath: dt.name, saved: true }
      })
      unparsedDataTypes.forEach(({ name }) => {
        files[name] = { type: 'data-type', filePath: name, saved: true }
      })
      ;(data.projectData.globalVariableLists ?? []).forEach((list) => {
        files[list.name] = { type: 'global-variable-list', filePath: list.name, saved: true }
      })
      const servers = data.projectData.servers
      if (servers) {
        servers.forEach((s) => {
          files[s.name] = { type: 'server', filePath: s.name, saved: true }
        })
      }
      const remoteDevices = data.projectData.remoteDevices
      if (remoteDevices) {
        remoteDevices.forEach((d) => {
          files[d.name] = { type: 'remote-device', filePath: d.name, saved: true }
          if (d.protocol === 'ethercat' && d.ethercatConfig?.devices) {
            for (const slave of d.ethercatConfig.devices) {
              files[slave.name] = { type: 'ethercat-device', filePath: d.name, saved: true }
            }
          }
        })
      }
      const hmi = data.projectData.hmi
      if (hmi) {
        hmi.screens.forEach((s) => {
          files[s.name] = { type: 'hmi-screen', filePath: s.name, saved: true }
        })
        hmi.widgets.forEach((w) => {
          files[w.name] = { type: 'hmi-widget', filePath: w.name, saved: true }
        })
        files[HMI_SETTINGS_TAB_NAME] = { type: 'hmi-settings', filePath: HMI_SETTINGS_TAB_NAME, saved: true }
      }
      files['Resource'] = { type: 'resource', filePath: 'Resource', saved: true }
      files['Configuration'] = { type: 'device', filePath: 'Configuration', saved: true }
      getState().fileActions.setFiles({ files })

      for (const name of relaidPous) getState().sharedWorkspaceActions.handleFileAndWorkspaceSavedState(name)
      if (relaidPous.length > 0) {
        getState().consoleActions.addLog({
          level: 'info',
          message: `Converted ${relaidPous.length} Ladder POU(s) to the new layout: ${relaidPous.join(', ')}.`,
        })
      }
      for (const message of relayoutWarnings) getState().consoleActions.addLog({ level: 'warning', message })

      if (aliasRepairs.length > 0) {
        getState().fileActions.setAllToUnsaved()
      }
      if (addressRepair.conflicts.length > 0) {
        const { remoteDevices, vendorIoMapping } = getState().movedAddressFiles
        for (const name of [...remoteDevices, ...(vendorIoMapping ? ['Configuration'] : [])]) {
          getState().sharedWorkspaceActions.handleFileAndWorkspaceSavedState(name)
        }
      }

      if (data.meta.type === 'plc-library') {
        const tabToBeCreated: TabsProps = {
          name: LIBRARY_MANIFEST_TAB_NAME,
          path: '/library.json',
          elementType: { type: 'library-manifest' },
        }
        const model = CreateEditorObjectFromTab(tabToBeCreated)
        getState().editorActions.addModel(model)
        getState().editorActions.setEditor(model)
        getState().tabsActions.updateTabs(tabToBeCreated)
        getState().tabsActions.setSelectedTab(LIBRARY_MANIFEST_TAB_NAME)
        getState().workspaceActions.setSelectedProjectTreeLeaf({
          label: LIBRARY_MANIFEST_TAB_NAME,
          type: 'library-manifest',
        })
      } else {
        const programPou =
          pous.find((p) => p.name === 'main' && p.pouType === 'program') ?? pous.find((p) => p.pouType === 'program')
        if (programPou) {
          const language = programPou.body.language as 'il' | 'st' | 'ld' | 'sfc' | 'fbd' | 'python' | 'cpp'
          const tabToBeCreated: TabsProps = {
            name: programPou.name,
            path: `/data/pous/program/${programPou.name}`,
            elementType: { type: 'program', language },
          }
          const model = CreateEditorObjectFromTab(tabToBeCreated)
          getState().editorActions.addModel(model)
          getState().editorActions.setEditor(model)
          getState().tabsActions.updateTabs(tabToBeCreated)
          getState().tabsActions.setSelectedTab(programPou.name)
          getState().workspaceActions.setSelectedProjectTreeLeaf({ label: programPou.name, type: 'program' })
        }
      }

      pous.forEach((payloadPou) => {
        const pouWithText =
          getState().project.data.pous.find((candidate) => candidate.name === payloadPou.name) ?? payloadPou
        if (pouWithText.variablesTextUnparsed === true && pouWithText.variablesText) {
          const pou = pouWithText
          const language = pou.body.language as 'il' | 'st' | 'ld' | 'sfc' | 'fbd' | 'python' | 'cpp'
          const model = createEditorObjectForPou(pou.name, pou.pouType, language)
          /* istanbul ignore next -- defensive: model type may not include variable property */
          if ('variable' in model) {
            model.variable = { display: 'code', code: pouWithText.variablesText }
          }
          getState().editorActions.addModel(model)
          getState().editorActions.updateModelVariablesForName(pou.name, {
            display: 'code',
            code: pouWithText.variablesText,
          })
        }
      })
      ;(data.projectData.globalVariableLists ?? []).forEach((list) => {
        if (list.text === undefined) return
        getState().tabsActions.updateTabs({
          name: list.name,
          path: `/data/global-variables/${list.name}`,
          elementType: { type: 'global-variable-list' },
        })
        getState().editorActions.addModel(CreateGlobalVariableListEditor(list.name))
        getState().editorActions.updateModelStructureForName(list.name, { display: 'code', code: list.text })
      })

      unparsedDataTypes.forEach(({ name, content, derivation }) => {
        const tabToBeCreated: TabsProps = {
          name,
          path: `/data/data-types/${derivation}/${name}`,
          elementType: { type: 'data-type', derivation },
        }
        getState().tabsActions.updateTabs(tabToBeCreated)
        getState().editorActions.addModel(createEditorObjectForDatatype(name, derivation))
        getState().editorActions.updateModelStructureForName(name, { display: 'code', code: content })
      })

      for (const flow of getState().ladderFlows) {
        getState().ladderFlowActions.setFlowUpdated({ editorName: flow.name, updated: relaidPous.includes(flow.name) })
      }
      for (const flow of getState().fbdFlows) {
        getState().fbdFlowActions.setFlowUpdated({ editorName: flow.name, updated: false })
      }
    },
  },

  snapshotActions: {
    pushToHistory: (pouName, snapshot) => {
      setState(
        produce((state: SharedRootState) => {
          if (!state.undoRedo[pouName]) {
            state.undoRedo[pouName] = { past: [], future: [], savedAtDepth: 0 }
          }
          const history = state.undoRedo[pouName]
          if (history.savedAtDepth !== null && history.savedAtDepth > history.past.length) {
            history.savedAtDepth = null
          }
          history.past.push(snapshot)
          if (history.past.length > MAX_HISTORY_SIZE) {
            history.past.shift()
            if (history.savedAtDepth !== null) {
              history.savedAtDepth--
              if (history.savedAtDepth < 0) history.savedAtDepth = null
            }
          }
          history.future = []
        }),
      )
    },

    renameHistory: (oldName, newName) => {
      setState(
        produce((state: SharedRootState) => {
          const history = state.undoRedo[oldName]
          if (history) {
            delete state.undoRedo[oldName]
            state.undoRedo[newName] = history
          }
          for (const { past, future } of Object.values(state.undoRedo)) {
            for (const snapshot of [...past, ...future]) {
              const linked = snapshot.linkedPous?.[oldName]
              if (!snapshot.linkedPous || !linked) continue
              delete snapshot.linkedPous[oldName]
              snapshot.linkedPous[newName] = linked
            }
          }
        }),
      )
    },

    forgetLinked: (name) => {
      setState(
        produce((state: SharedRootState) => {
          for (const { past, future } of Object.values(state.undoRedo)) {
            for (const snapshot of [...past, ...future]) if (snapshot.linkedPous) delete snapshot.linkedPous[name]
          }
        }),
      )
    },

    recordLinkedExpected: (pouName) => markLinkedExpected(getState, setState, pouName, 'past'),

    markSaved: (pouName) => {
      setState(
        produce((state: SharedRootState) => {
          const history = state.undoRedo[pouName]
          if (history) {
            history.savedAtDepth = history.past.length
          }
        }),
      )
    },

    markAllSaved: (except) => {
      setState(
        produce((state: SharedRootState) => {
          for (const [pouName, history] of Object.entries(state.undoRedo)) {
            if (except?.includes(pouName)) continue
            history.savedAtDepth = history.past.length
          }
        }),
      )
    },

    undo: (pouName) => {
      if (flushFlowWriteBacks(getState, pouName).length > 0) return false
      const history = getState().undoRedo[pouName]
      const pending = history?.past[history.past.length - 1]?.linkedPous
      if (Object.keys(pending ?? {}).some((name) => flushFlowWriteBacks(getState, name).length > 0)) return false
      const state = getState()
      if (!history || history.past.length === 0) return true

      const snapshot = history.past[history.past.length - 1]
      const pou = state.project.data.pous.find((p) => p.name === pouName)
      const dataType = pou ? undefined : state.project.data.dataTypes.find((d) => d.name === pouName)

      let currentSnapshot: PouHistorySnapshot
      if (pou) {
        currentSnapshot = {
          variables: pou.interface?.variables ?? [],
          body: pou.body.value,
          ladderFlow: state.ladderFlows.find((f) => f.name === pouName),
          fbdFlow: state.fbdFlows.find((f) => f.name === pouName),
          globalVariables: state.project.data.configurations.resource.globalVariables,
          ...(snapshot.linkedPous && { linkedPous: linkedPous(state, Object.keys(snapshot.linkedPous)) }),
          ...(snapshot.linkedRevert && {
            linkedRevert: { from: snapshot.linkedRevert.to, to: snapshot.linkedRevert.from },
          }),
        }
      } else if (dataType) {
        currentSnapshot = { variables: [], body: null, dataTypes: [dataType] }
      } else {
        return true
      }

      setState(
        produce((s: SharedRootState) => {
          const h = s.undoRedo[pouName]
          /* istanbul ignore next -- defensive: history verified above before produce */
          if (!h) return
          h.past.pop()
          h.future.push(currentSnapshot)
        }),
      )

      if (pou) {
        state.projectActions.applyPouSnapshot(pouName, snapshot.variables, {
          language: pou.body.language,
          value: snapshot.body,
        })
        if (snapshot.globalVariables) {
          state.projectActions.setGlobalVariables({ variables: snapshot.globalVariables })
        }
        if (snapshot.ladderFlow) {
          state.ladderFlowActions.applyLadderFlowSnapshot({
            editorName: pouName,
            snapshot: snapshot.ladderFlow as LadderFlowType,
          })
        }
        if (snapshot.fbdFlow) {
          state.fbdFlowActions.applyFBDFlowSnapshot({ editorName: pouName, snapshot: snapshot.fbdFlow as FBDFlowType })
        }
      } else {
        const restoredDataType = snapshot.dataTypes?.[0]
        if (restoredDataType) {
          state.projectActions.applyDatatypeSnapshot(pouName, { ...restoredDataType, name: pouName })
        }
      }
      const restored = restoreLinkedPous(state, snapshot.linkedPous, snapshot.linkedRevert)
      forgetSavedDepth(setState, restored)
      markLinkedExpected(getState, setState, pouName, 'future')
      const resynced = pou?.body.language === 'sfc' && state.projectActions.syncSfcVariables(pouName)
      if (resynced)
        setState(
          produce((s: SharedRootState) => {
            const h = s.undoRedo[pouName]
            if (h) h.savedAtDepth = null
          }),
        )

      const afterUndo = getState().undoRedo[pouName]
      if (!resynced && afterUndo?.savedAtDepth !== null && afterUndo?.savedAtDepth === afterUndo?.past.length) {
        getState().fileActions.updateFile({ name: pouName, saved: true })
      } else {
        getState().sharedWorkspaceActions.handleFileAndWorkspaceSavedState(pouName)
      }
      return true
    },

    redo: (pouName) => {
      if (flushFlowWriteBacks(getState, pouName).length > 0) return false
      const history = getState().undoRedo[pouName]
      const pending = history?.future[history.future.length - 1]?.linkedPous
      if (Object.keys(pending ?? {}).some((name) => flushFlowWriteBacks(getState, name).length > 0)) return false
      const state = getState()
      if (!history || history.future.length === 0) return true

      const snapshot = history.future[history.future.length - 1]
      const pou = state.project.data.pous.find((p) => p.name === pouName)
      const dataType = pou ? undefined : state.project.data.dataTypes.find((d) => d.name === pouName)

      let currentSnapshot: PouHistorySnapshot
      if (pou) {
        currentSnapshot = {
          variables: pou.interface?.variables ?? [],
          body: pou.body.value,
          ladderFlow: state.ladderFlows.find((f) => f.name === pouName),
          fbdFlow: state.fbdFlows.find((f) => f.name === pouName),
          globalVariables: state.project.data.configurations.resource.globalVariables,
          ...(snapshot.linkedPous && { linkedPous: linkedPous(state, Object.keys(snapshot.linkedPous)) }),
          ...(snapshot.linkedRevert && {
            linkedRevert: { from: snapshot.linkedRevert.to, to: snapshot.linkedRevert.from },
          }),
        }
      } else if (dataType) {
        currentSnapshot = { variables: [], body: null, dataTypes: [dataType] }
      } else {
        return true
      }

      setState(
        produce((s: SharedRootState) => {
          const h = s.undoRedo[pouName]
          /* istanbul ignore next -- defensive: history verified above before produce */
          if (!h) return
          h.future.pop()
          h.past.push(currentSnapshot)
        }),
      )

      if (pou) {
        state.projectActions.applyPouSnapshot(pouName, snapshot.variables, {
          language: pou.body.language,
          value: snapshot.body,
        })
        if (snapshot.globalVariables) {
          state.projectActions.setGlobalVariables({ variables: snapshot.globalVariables })
        }
        if (snapshot.ladderFlow) {
          state.ladderFlowActions.applyLadderFlowSnapshot({
            editorName: pouName,
            snapshot: snapshot.ladderFlow as LadderFlowType,
          })
        }
        if (snapshot.fbdFlow) {
          state.fbdFlowActions.applyFBDFlowSnapshot({ editorName: pouName, snapshot: snapshot.fbdFlow as FBDFlowType })
        }
      } else {
        const restoredDataType = snapshot.dataTypes?.[0]
        if (restoredDataType) {
          state.projectActions.applyDatatypeSnapshot(pouName, { ...restoredDataType, name: pouName })
        }
      }
      const restored = restoreLinkedPous(state, snapshot.linkedPous, snapshot.linkedRevert)
      forgetSavedDepth(setState, restored)
      markLinkedExpected(getState, setState, pouName, 'past')
      const resynced = pou?.body.language === 'sfc' && state.projectActions.syncSfcVariables(pouName)
      if (resynced)
        setState(
          produce((s: SharedRootState) => {
            const h = s.undoRedo[pouName]
            if (h) h.savedAtDepth = null
          }),
        )

      const afterRedo = getState().undoRedo[pouName]
      if (!resynced && afterRedo?.savedAtDepth !== null && afterRedo?.savedAtDepth === afterRedo?.past.length) {
        getState().fileActions.updateFile({ name: pouName, saved: true })
      } else {
        getState().sharedWorkspaceActions.handleFileAndWorkspaceSavedState(pouName)
      }
      return true
    },
  },
})

export { createSharedSlice }

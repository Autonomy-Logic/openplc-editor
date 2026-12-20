import { useEffect, useState } from 'react'

import { projectCapabilities } from '../../../../middleware/shared/ports/types'
import { useCapabilities, useProject } from '../../../../middleware/shared/providers'
import { canHostModbusMaster } from '../../../../middleware/shared/utils/modbus-master-profile'
import { FolderIcon } from '../../../assets/icons/interface/Folder'
import { SfcActionBlockIcon, SfcTransitionBlockIcon } from '../../../assets/icons/project/SfcBlock'
import { useIsEditingLocked } from '../../../hooks/use-editing-lock'
import { useModbusMasterProfile } from '../../../hooks/use-modbus-master-profile'
import { useTargetCapabilities } from '../../../hooks/use-target-capabilities'
import { useOpenPLCStore } from '../../../store'
import type { SfcBlockKind } from '../../../store/slices/sfc'
import type { TabsProps } from '../../../store/slices/tabs'
import {
  CreateEditorObjectFromTab,
  HMI_SETTINGS_TAB_NAME,
  LIBRARY_MANIFEST_TAB_NAME,
} from '../../../store/slices/tabs/utils'
import { isUserManagementCapableRuntime } from '../../../utils/device'
import { isNativeScreenAvailable } from '../../../utils/native-screens'
import { targetScreenFor } from '../../../utils/target-screen'
import { useToast } from '../../_features/[app]/toast/use-toast'
import { CreatePLCElement } from '../../_features/[workspace]/create-element'
import { SfcBlockDialog } from '../../_features/[workspace]/create-element/sfc-block'
import { useMonitoringPlacement } from '../../_features/[workspace]/editor/monitoring/use-monitoring-placement'
import {
  ProjectTreeBranch,
  ProjectTreeExpandableLeaf,
  ProjectTreeLeaf,
  ProjectTreeRoot,
  ProjectTreeSfcBlockLeaf,
} from '../../_molecules/project-tree'

type PouLeafLang = 'il' | 'st' | 'ld' | 'sfc' | 'fbd' | 'python' | 'cpp'

// Mirror the backend's RenameProjectDto rules so we can reject obviously
// invalid names before the round-trip and give immediate feedback. The
// backend (`project-input.constants.ts`) is still the source of truth — long
// dashes break git refs / S3 paths handled by the git-worker.
const PROJECT_NAME_MIN = 2
const PROJECT_NAME_MAX = 100
const DASH_FREE_PATTERN = /^[^—–―]*$/

function validateProjectName(value: string): string | null {
  if (value.length < PROJECT_NAME_MIN || value.length > PROJECT_NAME_MAX) {
    return `Project name must be between ${PROJECT_NAME_MIN} and ${PROJECT_NAME_MAX} characters.`
  }
  if (!DASH_FREE_PATTERN.test(value)) {
    return 'Dash characters like "—" are not allowed. Use a regular hyphen "-" instead.'
  }
  return null
}

const Project = () => {
  const capabilities = useCapabilities()
  const targetScreen = targetScreenFor(capabilities)
  const projectPort = useProject()
  const { toast } = useToast()
  const {
    project: {
      data: { pous, dataTypes, globalVariableLists, configurations, servers, remoteDevices, hmi },
      meta: { name, type: projectType, path: projectPath },
    },
    projectActions: { updateMetaName },
    tabsActions: { updateTabs },
    editorActions: { setEditor, addModel, getEditorFromEditors, removeModel },
    workspaceActions: { setSelectedProjectTreeLeaf },
    hmiActions: { openSettings: openHmiSettings },
    searchQuery,
  } = useOpenPLCStore()

  // Read-only / forked projects can't be renamed — the backend rename
  // endpoint requires edit access, so gate the affordance here too.
  const canEdit = useOpenPLCStore((s) => s.workspace.canEdit)
  const isEditingLocked = useIsEditingLocked()

  // Runtime User Management is only meaningful while connected to a runtime
  // (it reads/writes the runtime's account list over the authenticated API)
  // AND only exists on runtimes ≥ v4.1.9 — older runtimes lack the endpoints.
  const runtimeConnected = useOpenPLCStore((s) => s.runtimeConnection.connectionStatus === 'connected')
  const runtimeVersion = useOpenPLCStore((s) => s.runtimeConnection.runtimeVersion)
  const showUserManagement = runtimeConnected && isUserManagementCapableRuntime(runtimeVersion)
  // Everything on the Runtime Status screen is read from a live device -- scan
  // statistics, host facts, the bootloader's state -- so the leaf appears only
  // while connected rather than opening onto an empty screen.
  const showRuntimeStatus = runtimeConnected

  // Per-project-type capability matrix — drives which branches
  // render.  Library projects only show Functions / Function Blocks /
  // Data Types plus the manifest tab; Programs / Resource / Devices /
  // Servers / Remote-Devices / VPP screens are program-level
  // affordances that don't apply to a `.stlib` build.
  const projectCaps = projectCapabilities({ type: projectType })

  const targetCaps = useTargetCapabilities()
  const masterProfile = useModbusMasterProfile()
  const canHostRemoteIo = canHostModbusMaster(masterProfile) || targetCaps.ethercat

  // Get VPP vendor screens from the currently selected board
  const deviceBoard = useOpenPLCStore((s) => s.deviceDefinitions.configuration.deviceBoard)
  const availableBoards = useOpenPLCStore((s) => s.deviceAvailableOptions.availableBoards)
  const currentBoardInfo = availableBoards.get(deviceBoard)
  const vendorScreens = currentBoardInfo?.vpp?.screens ? Object.keys(currentBoardInfo.vpp.screens) : []

  // Persistent Storage is a PROJECT screen: the settings are saved with the
  // project and delivered by the upload, so it is available offline and has
  // nothing to do with whether a device is connected. Two facts about the
  // TARGET decide whether it appears at all:
  //
  //   • the target's runtime has a built-in retain store to configure. Only
  //     runtime v4 does; on baremetal the store is whatever the board's driver
  //     provides and nothing in the project can point it anywhere.
  //   • the target has not taken retention over. A VPP whose driver implements
  //     its own store declares `hidesNativeScreens: ['persistent-storage']`,
  //     and the editor then also emits no `retain.conf` — which makes the
  //     runtime remove its copy and the built-in store stand down. So the
  //     screen never offers settings that are inert.
  const showPersistentStorage =
    targetCaps.nativeRetainStore && isNativeScreenAvailable(currentBoardInfo, 'persistent-storage')

  const { open: openMonitoring } = useMonitoringPlacement()

  const sfcBlocks = useOpenPLCStore((s) => s.sfcBlocks)
  const removeSfcBlock = useOpenPLCStore((s) => s.sfcBlockActions.remove)
  const deletePouRequest = useOpenPLCStore((s) => s.pouActions.deleteRequest)
  const renamePou = useOpenPLCStore((s) => s.pouActions.rename)
  const [sfcBlockDialog, setSfcBlockDialog] = useState<{ kind: SfcBlockKind; pou: string } | null>(null)
  // A block is stored as a POU; these names are listed under their chart instead of among the POUs.
  const sfcBlockNames = new Set(sfcBlocks.map((block) => block.name))

  // Forgets a block whose POU, or whose chart, was deleted.
  useEffect(() => {
    const names = new Set(pous.map((pou) => pou.name))
    for (const block of sfcBlocks) {
      if (!names.has(block.name) || !names.has(block.pou)) removeSfcBlock(block.pou, block.name)
    }
  }, [pous, sfcBlocks, removeSfcBlock])

  /** The menu entries and the nested leaves an SFC POU adds to its leaf; nothing for any other POU. */
  const sfcLeafProps = (pou: { name: string; body: { language: string } }) => {
    if (pou.body.language !== 'sfc') return {}
    const blocks = sfcBlocks
      .filter((block) => block.pou === pou.name && pous.some((candidate) => candidate.name === block.name))
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name))
    return {
      extraOptions: [
        {
          name: 'Add Action Block',
          onClick: () => setSfcBlockDialog({ kind: 'action', pou: pou.name }),
          icon: <SfcActionBlockIcon className='h-4 w-4' />,
        },
        {
          name: 'Add Transition Block',
          onClick: () => setSfcBlockDialog({ kind: 'transition', pou: pou.name }),
          icon: <SfcTransitionBlockIcon className='h-4 w-4' />,
        },
      ],
      children:
        blocks.length > 0
          ? blocks.map((block) => (
              <ProjectTreeSfcBlockLeaf
                key={block.name}
                kind={block.kind}
                label={block.name}
                onOpen={() => {
                  const type = block.kind === 'action' ? 'function-block' : 'function'
                  handleCreateTab({
                    name: block.name,
                    path: `/data/pous/${type}/${block.name}`,
                    elementType: { type, language: block.language },
                  })
                }}
                onRename={(name) => renamePou(block.name, name)}
                onDelete={() => deletePouRequest(block.name)}
              />
            ))
          : undefined,
    }
  }

  const handleCreateTab = ({ elementType, name, path, configuration: tabConfig }: TabsProps) => {
    const tabToBeCreated = { name, path, elementType, configuration: tabConfig }
    updateTabs(tabToBeCreated)

    const existing = getEditorFromEditors(tabToBeCreated.name)
    const fresh = CreateEditorObjectFromTab(tabToBeCreated)
    // The editor cache is keyed by display name alone, so an element rebuilt under the same
    // name (a module removed and added again) would reopen the old model. Any identity field
    // that disagrees with the fresh model marks the cached one stale.
    const existingMeta = existing === null ? null : new Map<string, unknown>(Object.entries(existing.meta))
    const stale =
      existing !== null &&
      (existing.type !== fresh.type || Object.entries(fresh.meta).some(([k, v]) => existingMeta?.get(k) !== v))
    if (stale) removeModel(tabToBeCreated.name)
    const model = existing !== null && !stale ? existing : fresh
    addModel(model)
    setEditor(model)
  }

  const [isEditing, setIsEditing] = useState(false)
  const [isRenaming, setIsRenaming] = useState(false)
  const [inputValue, setInputValue] = useState<string>(name)

  const handleBlur = async () => {
    setIsEditing(false)
    const trimmed = inputValue.trim()

    // No-op when unchanged — reset the field to drop any stray whitespace.
    if (trimmed === name) {
      setInputValue(name)
      return
    }

    const validationError = validateProjectName(trimmed)
    if (validationError) {
      toast({ title: 'Invalid project name', description: validationError, variant: 'warn' })
      setInputValue(name)
      return
    }

    // Persist the rename to the backend FIRST (it updates the canonical DB
    // name, moves the S3 folder and realigns gitPath). Only mirror it into
    // the in-memory meta.name on success, so a rejected rename never leaves
    // the UI showing a name the backend didn't accept.
    setIsRenaming(true)
    const result = await projectPort.renameProject(projectPath, trimmed)
    setIsRenaming(false)

    if (!result.success) {
      toast({
        title: 'Failed to rename project',
        description: result.error ?? 'The project could not be renamed.',
        variant: 'fail',
      })
      setInputValue(name)
      return
    }

    updateMetaName(result.name ?? trimmed)
  }

  useEffect(() => {
    setInputValue(name)
  }, [name])

  return (
    <div id='project-container' className='flex h-full w-full flex-col pr-2'>
      {/* Actions handler */}
      <div id='project-actions-container' className='relative z-10 my-3 flex w-full justify-normal gap-2 pl-2'>
        {/* Project name input */}
        <div
          id='project-name-container'
          className='flex h-8 w-full flex-1 cursor-default select-none items-center justify-start gap-1 rounded-lg bg-neutral-100 px-1.5 py-[1px] dark:bg-brand-dark'
          onClick={() => {
            if (canEdit && !isRenaming && !isEditingLocked) setIsEditing(true)
          }}
        >
          <div className='flex-shrink-0'>
            <FolderIcon size='sm' className='h-5 w-5' style={{ minWidth: '16px', minHeight: '16px' }} />
          </div>
          {isEditing ? (
            <div className='h-5.5 flex w-full items-center border-none bg-transparent px-0 py-0'>
              <input
                id='project-name'
                className={`box-border h-full w-full cursor-text bg-transparent px-2 py-0 text-xs font-medium text-neutral-1000 outline-none dark:text-neutral-50`}
                value={inputValue}
                onChange={(e) => setInputValue(e.target.value as unknown as string)}
                onBlur={() => void handleBlur()}
                autoFocus
              />
            </div>
          ) : (
            <span
              id='project-name'
              className={`w-full cursor-pointer overflow-hidden text-ellipsis whitespace-nowrap rounded-lg px-2 py-1 text-xs font-medium text-neutral-1000 dark:text-neutral-50`}
              title='Edit name project'
            >
              {name}
            </span>
          )}
        </div>
        <div id='create-plc-container'>
          <CreatePLCElement />
        </div>
      </div>

      {/* Data display */}
      <div id='project-tree-container' className='mb-1 flex h-full w-full flex-col overflow-auto'>
        {sfcBlockDialog && (
          <SfcBlockDialog kind={sfcBlockDialog.kind} pou={sfcBlockDialog.pou} onClose={() => setSfcBlockDialog(null)} />
        )}
        <ProjectTreeRoot label={name}>
          {/* Library Project manifest leaf — single fixed entry at
              the top of the tree, opens `library.json` in a Monaco
              JSON editor.  Cannot be deleted or renamed (the file
              is mandatory for `.stlib` builds).  Only rendered for
              library projects. */}
          {projectCaps.hasLibraryManifest && (
            <ProjectTreeLeaf
              leafLang='libraryManifest'
              leafType='library-manifest'
              label={LIBRARY_MANIFEST_TAB_NAME}
              onClick={() =>
                handleCreateTab({
                  name: LIBRARY_MANIFEST_TAB_NAME,
                  path: '/library.json',
                  elementType: { type: 'library-manifest' },
                })
              }
            />
          )}

          {/* Project Functions tree branch */}
          <ProjectTreeBranch branchTarget='function'>
            {pous
              ?.filter((pou) => pou.pouType === 'function' && !sfcBlockNames.has(pou.name))
              .sort((a, b) => a.name.localeCompare(b.name))
              .map((pou) => (
                <ProjectTreeLeaf
                  key={pou.name}
                  leafLang={pou.body.language as PouLeafLang}
                  leafType='function'
                  label={pou.name}
                  highlightQuery={searchQuery}
                  onClick={() =>
                    handleCreateTab({
                      name: pou.name,
                      path: `/data/pous/function/${pou.name}`,
                      elementType: { type: 'function', language: pou.body.language as PouLeafLang },
                    })
                  }
                />
              ))}
          </ProjectTreeBranch>

          {/* Project Function Blocks tree branch */}
          <ProjectTreeBranch branchTarget='function-block'>
            {pous
              ?.filter((pou) => pou.pouType === 'function-block' && !sfcBlockNames.has(pou.name))
              .sort((a, b) => a.name.localeCompare(b.name))
              .map((pou) => (
                <ProjectTreeLeaf
                  key={pou.name}
                  leafLang={pou.body.language as PouLeafLang}
                  leafType='function-block'
                  label={pou.name}
                  highlightQuery={searchQuery}
                  {...sfcLeafProps(pou)}
                  onClick={() =>
                    handleCreateTab({
                      name: pou.name,
                      path: `/data/pous/function-block/${pou.name}`,
                      elementType: { type: 'function-block', language: pou.body.language as PouLeafLang },
                    })
                  }
                />
              ))}
          </ProjectTreeBranch>

          {/* Project Programs tree branch — hidden in library projects
              (libraries have no programs). */}
          {projectCaps.hasPrograms && (
            <ProjectTreeBranch branchTarget='program'>
              {pous
                ?.filter((pou) => pou.pouType === 'program')
                .sort((a, b) => a.name.localeCompare(b.name))
                .map((pou) => (
                  <ProjectTreeLeaf
                    key={pou.name}
                    leafLang={pou.body.language as PouLeafLang}
                    leafType='program'
                    label={pou.name}
                    highlightQuery={searchQuery}
                    {...sfcLeafProps(pou)}
                    onClick={() =>
                      handleCreateTab({
                        name: pou.name,
                        path: `/data/pous/program/${pou.name}`,
                        elementType: { type: 'program', language: pou.body.language as PouLeafLang },
                      })
                    }
                  />
                ))}
            </ProjectTreeBranch>
          )}

          {/* Project Data Types tree branch */}
          <ProjectTreeBranch branchTarget='data-type'>
            {dataTypes
              ?.filter(({ derivation }) => derivation === 'array')
              .sort((a, b) => a.name.localeCompare(b.name))
              .map(({ name }) => (
                <ProjectTreeLeaf
                  key={name}
                  leafLang='arr'
                  leafType='data-type'
                  label={name}
                  highlightQuery={searchQuery}
                  onClick={() =>
                    handleCreateTab({
                      name,
                      path: `/data/data-types/array/${name}`,
                      elementType: { type: 'data-type', derivation: 'array' },
                    })
                  }
                />
              ))}
            {dataTypes
              ?.filter(({ derivation }) => derivation === 'enumerated')
              .sort((a, b) => a.name.localeCompare(b.name))
              .map(({ name }) => (
                <ProjectTreeLeaf
                  key={name}
                  leafLang='enum'
                  leafType='data-type'
                  label={name}
                  highlightQuery={searchQuery}
                  /** Todo: Update the tab state */
                  onClick={() =>
                    handleCreateTab({
                      name,
                      path: `/data/data-types/enumerated/${name}`,
                      elementType: { type: 'data-type', derivation: 'enumerated' },
                    })
                  }
                />
              ))}
            {dataTypes
              ?.filter(({ derivation }) => derivation === 'structure')
              .sort((a, b) => a.name.localeCompare(b.name))
              .map(({ name }) => (
                <ProjectTreeLeaf
                  key={name}
                  leafLang='str'
                  leafType='data-type'
                  label={name}
                  highlightQuery={searchQuery}
                  /** Todo: Update the tab state */
                  onClick={() =>
                    handleCreateTab({
                      name,
                      path: `/data/data-types/structure/${name}`,
                      elementType: { type: 'data-type', derivation: 'structure' },
                    })
                  }
                />
              ))}
          </ProjectTreeBranch>

          {/* Global Variable Lists — CODESYS's own grouping, one node per list. */}
          <ProjectTreeBranch branchTarget='global-variable-list'>
            {globalVariableLists
              ?.slice()
              .sort((a, b) => a.name.localeCompare(b.name))
              .map(({ name }) => (
                <ProjectTreeLeaf
                  key={name}
                  leafLang='gvl'
                  leafType='global-variable-list'
                  label={name}
                  highlightQuery={searchQuery}
                  onClick={() =>
                    handleCreateTab({
                      name,
                      path: `/data/global-variables/${name}`,
                      elementType: { type: 'global-variable-list' },
                    })
                  }
                />
              ))}
          </ProjectTreeBranch>

          {/* Project Resources tree branch — hidden for libraries. */}
          {projectCaps.hasResource && (
            <ProjectTreeBranch
              branchTarget='resource'
              onClick={() => {
                handleCreateTab({
                  configuration: configurations,
                  name: 'Resource',
                  path: `/data/configuration/resource`,
                  elementType: { type: 'resource' },
                })
                setSelectedProjectTreeLeaf({
                  label: 'Resource',
                  type: 'resource',
                })
              }}
            />
          )}

          {/* Project Device tree branch — hidden for libraries. */}
          {projectCaps.hasDevices && (
            <ProjectTreeBranch branchTarget='device'>
              {(targetScreen === 'board-settings' || targetScreen === 'target-settings') && (
                <ProjectTreeLeaf
                  key='Configuration'
                  leafLang='devConfig'
                  leafType='device'
                  label='Configuration'
                  onClick={() =>
                    handleCreateTab({
                      name: 'Configuration',
                      path: `/device/configuration`,
                      elementType: { type: 'device', derivation: 'configuration' },
                    })
                  }
                />
              )}
              {targetScreen === 'edge-devices' && (
                <ProjectTreeLeaf
                  leafLang='devOrchestrators'
                  leafType='device'
                  label='Edge Devices'
                  onClick={() =>
                    handleCreateTab({
                      name: 'Edge Devices',
                      path: `/device/orchestrators`,
                      elementType: { type: 'device', derivation: 'orchestrators' },
                    })
                  }
                />
              )}
              {showRuntimeStatus && (
                <ProjectTreeLeaf
                  key='Runtime Status'
                  leafLang='devConfig'
                  leafType='device'
                  label='Runtime Status'
                  onClick={() =>
                    handleCreateTab({
                      name: 'Runtime Status',
                      path: `/device/runtime-status`,
                      elementType: { type: 'device', derivation: 'runtime-status' },
                    })
                  }
                />
              )}
              {showPersistentStorage && (
                <ProjectTreeLeaf
                  key='Persistent Storage'
                  leafLang='persistentStorage'
                  leafType='persistent-storage'
                  label='Persistent Storage'
                  onClick={() =>
                    handleCreateTab({
                      name: 'Persistent Storage',
                      path: `/device/persistent-storage`,
                      elementType: { type: 'persistent-storage' },
                    })
                  }
                />
              )}
              {showUserManagement && (
                <ProjectTreeLeaf
                  key='User Management'
                  leafLang='userManagement'
                  leafType='user-management'
                  label='User Management'
                  onClick={() =>
                    handleCreateTab({
                      name: 'User Management',
                      path: `/device/user-management`,
                      elementType: { type: 'user-management' },
                    })
                  }
                />
              )}
              {/* Vendor screens from VPP packages — hidden for libraries.
               *
               *  Every screen the package declares is listed, the Modbus one
               *  included. A package built for 4.3.0 ships none: its Modbus became
               *  the native screen under Servers. A package built before that still
               *  ships one, and it is the ONLY place that state can be seen — the
               *  defines emitter falls back to it whenever the project has no
               *  server, so filtering it out left settings that reach the firmware
               *  with no UI anywhere. It was filtered while it was re-homed under
               *  Servers; that re-homing is gone. */}
              {projectCaps.hasVendorScreens &&
                vendorScreens.map((screenName) => (
                  <ProjectTreeLeaf
                    key={`vendor-${screenName}`}
                    leafLang='vendorScreen'
                    leafType='vendor-screen'
                    label={screenName}
                    onClick={() =>
                      handleCreateTab({
                        name: screenName,
                        path: `/vendor-screen/${screenName}`,
                        elementType: { type: 'vendor-screen', screenName },
                      })
                    }
                  />
                ))}
            </ProjectTreeBranch>
          )}

          {(projectCaps.hasHmi || projectCaps.hasHmiWidgets) && hmi && (
            <ProjectTreeBranch branchTarget='hmi'>
              {projectCaps.hasHmi && (
                <ProjectTreeLeaf
                  leafLang='hmiSettings'
                  leafType='hmi-settings'
                  label={HMI_SETTINGS_TAB_NAME}
                  onClick={() => openHmiSettings()}
                />
              )}
              {(projectCaps.hasHmi ? hmi.screens : []).map((screen) => (
                <ProjectTreeLeaf
                  key={`screen-${screen.name}`}
                  leafLang='hmiScreen'
                  leafType='hmi-screen'
                  label={screen.name}
                  highlightQuery={searchQuery}
                  onClick={() =>
                    handleCreateTab({
                      name: screen.name,
                      path: `/hmi/${screen.name}`,
                      elementType: { type: 'hmi-screen' },
                    })
                  }
                />
              ))}
              {hmi.widgets.map((widget) => (
                <ProjectTreeLeaf
                  key={`widget-${widget.name}`}
                  leafLang='hmiWidget'
                  leafType='hmi-widget'
                  label={widget.name}
                  highlightQuery={searchQuery}
                  onClick={() =>
                    handleCreateTab({
                      name: widget.name,
                      path: `/hmi/widgets/${widget.name}`,
                      elementType: { type: 'hmi-widget' },
                    })
                  }
                />
              ))}
            </ProjectTreeBranch>
          )}

          {/* Project Servers tree branch — gated by project type only.
           *  The Servers branch must remain visible on platforms that
           *  lack local serial ports (e.g. orchestrator-only / web
           *  builds), per the fix in d257e2a07; libraries still hide
           *  it via the `projectCaps.hasServers` capability check. */}
          {projectCaps.hasServers && (
            <ProjectTreeBranch branchTarget='server'>
              {[...(servers || [])]
                .sort((a, b) => a.name.localeCompare(b.name))
                .map((server) => (
                  <ProjectTreeLeaf
                    key={server.name}
                    leafLang='server'
                    leafType='server'
                    label={server.name}
                    highlightQuery={searchQuery}
                    onClick={() =>
                      handleCreateTab({
                        name: server.name,
                        path: `/servers/${server.name}`,
                        elementType: { type: 'server', protocol: server.protocol },
                      })
                    }
                  />
                ))}
            </ProjectTreeBranch>
          )}

          {/* Project Remote Devices tree branch — hidden for libraries, and on
              a target that can host neither Modbus remote I/O nor EtherCAT.
              Devices already configured stay visible on such a target: the
              board-switch warning promises they are "disabled during
              compilation", not removed, so hiding saved data would contradict
              what the user just accepted. */}
          {projectCaps.hasRemoteDevices && (canHostRemoteIo || (remoteDevices?.length ?? 0) > 0) && (
            <ProjectTreeBranch branchTarget='remote-device'>
              {[...(remoteDevices || [])]
                .sort((a, b) => a.name.localeCompare(b.name))
                .map((device) =>
                  device.protocol === 'ethercat' ? (
                    <ProjectTreeExpandableLeaf
                      key={device.name}
                      leafLang='remoteDevice'
                      leafType='remote-device'
                      label={device.name}
                      highlightQuery={searchQuery}
                      onClick={() =>
                        handleCreateTab({
                          name: device.name,
                          path: `/devices/remote/${device.name}.json`,
                          elementType: { type: 'remote-device', protocol: device.protocol },
                        })
                      }
                    >
                      {device.ethercatConfig?.devices?.map((child) => {
                        // A modular coupler expands to show its slot modules.
                        // isModularCoupler is set at import time from the ESI's <Slots>
                        // block; existing modules make the coupler expandable even when
                        // the flag is missing (older projects).
                        const isModular = child.isModularCoupler === true || (child.modules?.length ?? 0) > 0
                        if (isModular) {
                          return (
                            <ProjectTreeExpandableLeaf
                              key={child.id}
                              leafLang='ethercatDevice'
                              leafType='ethercat-device'
                              label={child.name}
                              highlightQuery={searchQuery}
                              onClick={() =>
                                handleCreateTab({
                                  name: child.name,
                                  path: `/devices/remote/${device.name}/devices/${child.id}`,
                                  elementType: { type: 'ethercat-device', busName: device.name, deviceId: child.id },
                                })
                              }
                            >
                              {(child.modules ?? [])
                                .slice()
                                .sort((a, b) => a.slot - b.slot)
                                .map((module) => (
                                  <ProjectTreeLeaf
                                    key={module.id}
                                    leafLang='ethercatDevice'
                                    // Must be 'ethercat-module', not 'ethercat-device' —
                                    // the tree's Delete action keys off leafType to
                                    // choose between `deleteModule` (one slot) and
                                    // `delete` (the whole coupler).
                                    leafType='ethercat-module'
                                    busName={device.name}
                                    deviceId={child.id}
                                    moduleId={module.id}
                                    label={`Slot ${module.slot} — ${module.name}`}
                                    highlightQuery={searchQuery}
                                    onClick={() =>
                                      handleCreateTab({
                                        name: `${child.name}/${module.name}`,
                                        path: `/devices/remote/${device.name}/devices/${child.id}/modules/${module.id}`,
                                        elementType: {
                                          type: 'ethercat-module',
                                          busName: device.name,
                                          deviceId: child.id,
                                          moduleId: module.id,
                                        },
                                      })
                                    }
                                  />
                                ))}
                            </ProjectTreeExpandableLeaf>
                          )
                        }
                        return (
                          <ProjectTreeLeaf
                            key={child.id}
                            leafLang={child.cia402?.enabled ? 'softMotionDrive' : 'ethercatDevice'}
                            leafType='ethercat-device'
                            busName={device.name}
                            deviceId={child.id}
                            label={child.name}
                            highlightQuery={searchQuery}
                            onClick={() =>
                              handleCreateTab({
                                name: child.name,
                                path: `/devices/remote/${device.name}/devices/${child.id}`,
                                elementType: { type: 'ethercat-device', busName: device.name, deviceId: child.id },
                              })
                            }
                          />
                        )
                      })}
                    </ProjectTreeExpandableLeaf>
                  ) : (
                    <ProjectTreeLeaf
                      key={device.name}
                      leafLang='remoteDevice'
                      leafType='remote-device'
                      label={device.name}
                      highlightQuery={searchQuery}
                      onClick={() =>
                        handleCreateTab({
                          name: device.name,
                          path: `/device/remote/${device.name}`,
                          elementType: { type: 'remote-device', protocol: device.protocol },
                        })
                      }
                    />
                  ),
                )}
            </ProjectTreeBranch>
          )}

          {projectCaps.hasResource && (
            <ProjectTreeLeaf
              key='Monitoring'
              leafLang='monitoring'
              leafType='monitoring'
              label='Monitoring'
              atRootLevel
              onClick={openMonitoring}
            />
          )}
        </ProjectTreeRoot>
      </div>
    </div>
  )
}

export { Project }

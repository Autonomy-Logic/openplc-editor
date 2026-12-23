import * as Tabs from '@radix-ui/react-tabs'
import { useDeviceConfiguration } from '@root/frontend/hooks/use-device-configuration'
import { useIsEditingLocked } from '@root/frontend/hooks/use-editing-lock'
import { useEsiRefRelink } from '@root/frontend/hooks/use-esi-ref-relink'
import { useOpenPLCStore, useOpenPLCStoreApi } from '@root/frontend/store'
import { cn } from '@root/frontend/utils/cn'
import type {
  Cia402AxisConfig,
  ConfiguredEtherCATDevice,
  EnrichDeviceData,
  ESIDeviceSummary,
  ESIRepositoryItemLight,
  EtherCATChannelMapping,
  EtherCATSlaveConfig,
  PersistedPdoEntry,
  SDOConfigurationEntry,
} from '@root/middleware/shared/ports/esi-types'
import { useEsi } from '@root/middleware/shared/providers/platform-context'
import { reconcilePdoChannels } from '@root/middleware/shared/utils/ethercat'
import { buildAddressPool } from '@root/middleware/shared/utils/iec-address'
import { resolveAddressProducerCapabilities } from '@root/middleware/shared/utils/target-capabilities'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { EditingLockBoundary } from '../../../../../_molecules/editing-lock-boundary'
import { Cia402AxisTab } from './components/cia402-axis-tab'
import { CouplerDiagnosticsTab } from './components/coupler-diagnostics-tab'
import {
  ChannelMappingsSection,
  DeviceConfigurationForm,
  SdoParametersSection,
} from './components/device-configuration-form'
import { ModulesTab } from './components/modules-tab'
import { ProcessDataTab } from './components/process-data-tab'

type DeviceDetailTab =
  | 'info'
  | 'configuration'
  | 'startup-params'
  | 'channel-mappings'
  | 'axis'
  | 'process-data'
  | 'modules'
  | 'diagnostics'

const TabItem = ({ value, label, isActive }: { value: string; label: string; isActive: boolean }) => (
  <Tabs.Trigger
    value={value}
    className={cn(
      'px-4 py-2 font-caption !text-xs font-medium transition-colors',
      'border-b-2 border-transparent',
      'hover:text-brand-medium dark:hover:text-brand-light',
      isActive
        ? 'border-brand-medium text-brand-medium dark:border-brand-light dark:text-brand-light'
        : 'text-neutral-500 dark:text-neutral-400',
    )}
  >
    {label}
  </Tabs.Trigger>
)

interface EtherCATDeviceEditorProps {
  /**
   * Bus this device belongs to.  When omitted (legacy callers), the
   * editor falls back to reading `busName` from the currently-active
   * editor's meta — the pre-multi-mount behaviour.
   */
  busName?: string
  /**
   * Device identifier within the bus.  Same fallback semantics as
   * `busName`.
   */
  deviceId?: string
}

/**
 * Standalone full-page editor for a single EtherCAT slave device.
 *
 * Opened when the user clicks on a device child node in the project
 * tree.  When the workspace multi-mounts EtherCAT editors (one per
 * `deviceId`), `busName` and `deviceId` are passed explicitly so each
 * instance reads its own device regardless of which tab is active.
 */
const EtherCATDeviceEditor = ({ busName: propBusName, deviceId: propDeviceId }: EtherCATDeviceEditorProps = {}) => {
  const store = useOpenPLCStoreApi()
  const { editor, project, projectActions, workspaceActions } = useOpenPLCStore()
  const vendorScreenData = useOpenPLCStore((s) => s.deviceDefinitions.configuration.vendorScreenData)
  const esi = useEsi()
  const isEditingLocked = useIsEditingLocked()
  useEsiRefRelink()

  const fallbackBusName = editor.type === 'plc-ethercat-device' ? editor.meta.busName : ''
  const fallbackDeviceId = editor.type === 'plc-ethercat-device' ? editor.meta.deviceId : ''
  const busName = propBusName ?? fallbackBusName
  const deviceId = propDeviceId ?? fallbackDeviceId
  const projectPath = project.meta.path

  const [activeTab, setActiveTab] = useState<DeviceDetailTab>('channel-mappings')

  // Repository state
  const [repository, setRepository] = useState<ESIRepositoryItemLight[]>([])
  const repositoryLoadedRef = useRef(false)

  // Look up the remote device (bus) and the specific configured device
  const remoteDevice = useMemo(() => {
    return project.data.remoteDevices?.find((d) => d.name === busName)
  }, [project.data.remoteDevices, busName])

  const configuredDevices = useMemo(() => {
    return remoteDevice?.ethercatConfig?.devices ?? []
  }, [remoteDevice])

  const device = useMemo(() => {
    return configuredDevices.find((d) => d.id === deviceId) ?? null
  }, [configuredDevices, deviceId])

  const masterConfig = useMemo(() => {
    return (
      remoteDevice?.ethercatConfig?.masterConfig ?? {
        networkInterface: 'eth0',
        cycleTimeUs: 1000,
        watchdogTimeoutCycles: 3,
      }
    )
  }, [remoteDevice])

  // A recognized CiA 402 SoftMotion drive: its PDO channel mappings are
  // generated and consumed internally by the drive bridge, so the raw
  // Channel Mappings tab is hidden and the SoftMotion Axis tab leads.
  const isSoftMotion = !!device?.cia402?.enabled

  // Channel Mappings is hidden for SoftMotion drives; if it was the active
  // tab (the default), fall through to the SoftMotion Axis tab.
  useEffect(() => {
    if (isSoftMotion && activeTab === 'channel-mappings') setActiveTab('axis')
  }, [isSoftMotion, activeTab])

  // On a modular coupler, Modules leads. Switch away from the default
  // Channel Mappings tab the first time the device becomes available so
  // the operator lands on Modules; later clicks (including picking Channel
  // Mappings explicitly) are left alone.
  const landedOnModulesRef = useRef(false)
  useEffect(() => {
    if (landedOnModulesRef.current || !device) return
    landedOnModulesRef.current = true
    if (device.isModularCoupler === true && activeTab === 'channel-mappings') {
      setActiveTab('modules')
    }
  }, [device, activeTab])

  // Pool of every claim from producers active on the current target.
  // EtherCAT is sharing the image table with VPP and Modbus TCP on
  // Runtime v4, so all three feed into the pool — but capability
  // scoping ensures inactive producers don't claim.
  const usedAddresses = useMemo(() => {
    const state = store.getState()
    const boardInfo = state.deviceAvailableOptions.availableBoards.get(
      state.deviceDefinitions.configuration.deviceBoard,
    )
    const ioMapping =
      (
        vendorScreenData?.['io-mapping'] as
          | { entries?: { iecAddress: string; alias?: string; slot: number; channelName: string }[] }
          | undefined
      )?.entries ?? []
    const activePins =
      state.deviceDefinitions.pinMapping.pinsByBoard[state.deviceDefinitions.configuration.deviceBoard] ?? []
    const pool = buildAddressPool(
      {
        pinMapping: { pins: activePins },
        vendorIoMapping: { entries: ioMapping },
        remoteDevices: project.data.remoteDevices,
      },
      resolveAddressProducerCapabilities(boardInfo),
    )
    return new Set(pool.byAddress.keys())
  }, [store, project.data.remoteDevices, vendorScreenData])

  // Exclude the current device's own addresses from the "external" set
  const externalAddresses = useMemo(() => {
    if (!device) return usedAddresses
    const filtered = new Set(usedAddresses)
    for (const mapping of device.channelMappings) {
      filtered.delete(mapping.iecLocation)
    }
    return filtered
  }, [usedAddresses, device])

  // Sync helpers
  const deviceName = device?.name ?? ''

  const syncDevicesToStore = useCallback(
    (devices: ConfiguredEtherCATDevice[]) => {
      if (isEditingLocked) return
      // `updateEthercatConfig` reallocates addresses through the central
      // registry and cascades any alias rename onto bound variables' names.
      projectActions.updateEthercatConfig(busName, { masterConfig, devices })
      // Mark the slave file dirty (same pattern as other file types)
      const { sharedWorkspaceActions } = store.getState()
      if (deviceName) {
        sharedWorkspaceActions.handleFileAndWorkspaceSavedState(deviceName)
      } else {
        workspaceActions.setEditingState('unsaved')
      }
    },
    [busName, isEditingLocked, projectActions, masterConfig, deviceName],
  )

  const handleUpdateDevice = useCallback(
    (config: EtherCATSlaveConfig) => {
      syncDevicesToStore(configuredDevices.map((d) => (d.id === deviceId ? { ...d, config } : d)))
    },
    [configuredDevices, deviceId, syncDevicesToStore],
  )

  const handleUpdateChannelMappings = useCallback(
    (channelMappings: EtherCATChannelMapping[]) => {
      syncDevicesToStore(configuredDevices.map((d) => (d.id === deviceId ? { ...d, channelMappings } : d)))
    },
    [configuredDevices, deviceId, syncDevicesToStore],
  )

  const handleEnrichDevice = useCallback(
    (data: EnrichDeviceData) => {
      // `coeFlags` from the enrichment belongs inside `config`, not at
      // the top of the device. Everything else spreads into the device as-is.
      syncDevicesToStore(
        configuredDevices.map((d) => {
          if (d.id !== deviceId) return d
          const { coeFlags, ...rest } = data
          const nextConfig = coeFlags !== undefined ? { ...d.config, coeFlags } : d.config
          return { ...d, ...rest, config: nextConfig }
        }),
      )
    },
    [configuredDevices, deviceId, syncDevicesToStore],
  )

  const handleUpdateSdoConfigurations = useCallback(
    (sdoConfigurations: SDOConfigurationEntry[]) => {
      syncDevicesToStore(configuredDevices.map((d) => (d.id === deviceId ? { ...d, sdoConfigurations } : d)))
    },
    [configuredDevices, deviceId, syncDevicesToStore],
  )

  // Expert-mode PDO reassignment: only the `assigned` flag of the named PDO changes.
  // Add / remove modules on a modular coupler. The persisted shape produced by
  // ModulesTab's buildModuleForSlot is spread onto `device.modules`.
  const handleUpdateModules = useCallback(
    (modules: Parameters<typeof ModulesTab>[0]['onUpdateModules'] extends (m: infer M) => unknown ? M : never) => {
      syncDevicesToStore(
        configuredDevices.map((d) =>
          d.id === deviceId ? { ...d, modules: modules.length > 0 ? modules : undefined } : d,
        ),
      )
    },
    [configuredDevices, deviceId, syncDevicesToStore],
  )

  // Alias / mapping edits for a channel belonging to one of a coupler's
  // modules route through here: the hook rebuilds the specific module and
  // we persist it by swapping that module in the slave's modules array.
  const handleUpdateModule = useCallback(
    (moduleId: string, module: Parameters<typeof handleUpdateModules>[0][number]) => {
      syncDevicesToStore(
        configuredDevices.map((d) => {
          if (d.id !== deviceId) return d
          const nextModules = (d.modules ?? []).map((m) => (m.id === moduleId ? module : m))
          return { ...d, modules: nextModules.length > 0 ? nextModules : undefined }
        }),
      )
    },
    [configuredDevices, deviceId, syncDevicesToStore],
  )

  const handleUpdatePdoAssigned = useCallback(
    (direction: 'rx' | 'tx', pdoIndex: string, assigned: boolean) => {
      syncDevicesToStore(
        configuredDevices.map((d) => {
          if (d.id !== deviceId) return d
          const list = (direction === 'rx' ? d.rxPdos : d.txPdos) ?? []
          const next = list.map((pdo) =>
            pdo.index.toLowerCase() === pdoIndex.toLowerCase() ? { ...pdo, assigned } : pdo,
          )
          return direction === 'rx' ? { ...d, rxPdos: next } : { ...d, txPdos: next }
        }),
      )
    },
    [configuredDevices, deviceId, syncDevicesToStore],
  )

  // An entry-list edit rebuilds channelInfo and channelMappings from the PDOs: untouched
  // channels keep alias and IEC location, new ones get a free address, removed ones go.
  const handleUpdatePdoEntries = useCallback(
    (direction: 'rx' | 'tx', pdoIndex: string, entries: PersistedPdoEntry[]) => {
      syncDevicesToStore(
        configuredDevices.map((d) => {
          if (d.id !== deviceId) return d
          const list = (direction === 'rx' ? d.rxPdos : d.txPdos) ?? []
          const nextList = list.map((pdo) =>
            pdo.index.toLowerCase() === pdoIndex.toLowerCase() ? { ...pdo, entries } : pdo,
          )
          const nextRx = direction === 'rx' ? nextList : (d.rxPdos ?? [])
          const nextTx = direction === 'tx' ? nextList : (d.txPdos ?? [])
          const reconciled = reconcilePdoChannels({
            rxPdos: nextRx,
            txPdos: nextTx,
            previousChannelInfo: d.channelInfo,
            previousMappings: d.channelMappings,
            externalUsedAddresses: externalAddresses,
          })
          return {
            ...d,
            rxPdos: nextRx,
            txPdos: nextTx,
            channelInfo: reconciled.channelInfo,
            channelMappings: reconciled.channelMappings,
          }
        }),
      )
    },
    [configuredDevices, deviceId, externalAddresses, syncDevicesToStore],
  )

  const handleUpdateCoeFlags = useCallback(
    (next: NonNullable<EtherCATSlaveConfig['coeFlags']>) => {
      syncDevicesToStore(
        configuredDevices.map((d) => {
          if (d.id !== deviceId) return d
          return { ...d, config: { ...d.config, coeFlags: next } }
        }),
      )
    },
    [configuredDevices, deviceId, syncDevicesToStore],
  )

  const handleUpdateCia402 = useCallback(
    (patch: Partial<Cia402AxisConfig>) => {
      syncDevicesToStore(
        configuredDevices.map((d) => {
          if (d.id !== deviceId) return d
          const base: Cia402AxisConfig = d.cia402 ?? {
            enabled: false,
            scaleNum: 1,
            scaleDenom: 1,
            scaleFactor: 1,
          }
          return { ...d, cia402: { ...base, ...patch } }
        }),
      )
    },
    [configuredDevices, deviceId, syncDevicesToStore],
  )

  // Load ESI repository. Resets and reloads whenever `projectPath` changes
  // so switching projects picks up the new project's repository instead of
  // serving the prior one from the stale "already loaded" flag. Reloads when
  // the repository changes, since this editor stays mounted while hidden.
  useEffect(() => {
    let cancelled = false
    let latestLoad = 0
    repositoryLoadedRef.current = false

    const loadRepository = async () => {
      if (!projectPath) return
      const load = ++latestLoad

      try {
        const result = await esi!.loadRepositoryLight()
        if (cancelled || load !== latestLoad) return

        if (result.success && result.items) {
          setRepository(result.items)
          repositoryLoadedRef.current = true
        } else if ('needsMigration' in result && result.needsMigration) {
          const migrationResult = await esi!.migrateRepository()
          if (cancelled || load !== latestLoad) return
          if (migrationResult.success && migrationResult.items) {
            setRepository(migrationResult.items)
            repositoryLoadedRef.current = true
          }
        } else {
          repositoryLoadedRef.current = true
        }
      } catch (error) {
        if (cancelled) return
        console.error('Failed to load ESI repository:', error)
      }
    }

    void loadRepository()
    const unsubscribe = esi?.onRepositoryChanged?.(() => void loadRepository())
    return () => {
      cancelled = true
      unsubscribe?.()
    }
  }, [projectPath, esi])

  // Resolve ESI device summary and repo item for info display
  const esiDevice = useMemo<ESIDeviceSummary | null>(() => {
    if (!device) return null
    const repoItem = repository.find((r) => r.id === device.esiDeviceRef.repositoryItemId)
    if (!repoItem) return null
    return repoItem.devices[device.esiDeviceRef.deviceIndex] || null
  }, [repository, device])

  const repoItem = useMemo(() => {
    if (!device) return null
    return repository.find((r) => r.id === device.esiDeviceRef.repositoryItemId) ?? null
  }, [repository, device])

  // Use the device configuration hook for channels, CoE objects, etc.
  const {
    channels,
    channelMappings,
    coeObjects,
    alternativeSmMappings,
    isLoadingChannels,
    channelLoadError,
    handleAliasChange,
    updateConfig,
  } = useDeviceConfiguration({
    device,
    projectPath,
    externalAddresses,
    onUpdateDevice: handleUpdateDevice,
    onUpdateChannelMappings: handleUpdateChannelMappings,
    onEnrichDevice: handleEnrichDevice,
    onUpdateModule: handleUpdateModule,
    enabled: device !== null,
  })

  // Fallback when device is not found
  if (!device) {
    return (
      <div aria-label='EtherCAT device editor container' className='flex h-full w-full items-center justify-center p-4'>
        <div className='text-center'>
          <h2 className='text-lg font-semibold text-neutral-1000 dark:text-neutral-100'>Device not found</h2>
          <p className='mt-2 text-sm text-neutral-600 dark:text-neutral-400'>
            The EtherCAT device could not be found. It may have been removed from the bus configuration.
          </p>
        </div>
      </div>
    )
  }

  return (
    <div aria-label='EtherCAT device editor container' className='flex h-full w-full flex-col overflow-hidden p-4'>
      {/* Header */}
      <div className='mb-4 shrink-0'>
        <h2 className='text-lg font-semibold text-neutral-1000 dark:text-neutral-100'>{device.name}</h2>
        {esiDevice?.name && esiDevice.name !== device.name && (
          <p className='mt-0.5 text-xs text-neutral-500 dark:text-neutral-400'>{esiDevice.name}</p>
        )}
      </div>

      {/* Tabs */}
      <Tabs.Root
        value={activeTab}
        onValueChange={(v) => setActiveTab(v as DeviceDetailTab)}
        className='flex min-h-0 flex-1 flex-col overflow-hidden'
      >
        <Tabs.List className='flex shrink-0 border-b border-neutral-200 dark:border-neutral-700'>
          {/* On a modular coupler, Modules leads: it drives everything else
              on the device, so operators start there and Channel Mappings
              follows (now showing the aggregate across all configured
              modules). */}
          {device.isModularCoupler === true && (
            <TabItem value='modules' label='Modules' isActive={activeTab === 'modules'} />
          )}
          {!isSoftMotion && (
            <TabItem value='channel-mappings' label='Channel Mappings' isActive={activeTab === 'channel-mappings'} />
          )}
          {device.cia402 && <TabItem value='axis' label='SoftMotion Axis' isActive={activeTab === 'axis'} />}
          <TabItem value='info' label='Device Info' isActive={activeTab === 'info'} />
          <TabItem value='configuration' label='Configuration' isActive={activeTab === 'configuration'} />
          <TabItem value='process-data' label='Process Data' isActive={activeTab === 'process-data'} />
          {device.isModularCoupler === true && (
            <TabItem value='diagnostics' label='Diagnostics' isActive={activeTab === 'diagnostics'} />
          )}
          <TabItem value='startup-params' label='Startup Parameters' isActive={activeTab === 'startup-params'} />
        </Tabs.List>

        {/* SoftMotion Axis (CiA 402) Tab */}
        {device.cia402 && (
          <Tabs.Content
            value='axis'
            className='flex min-h-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden'
          >
            <EditingLockBoundary className='contents'>
              <div className='flex-1 overflow-auto p-4'>
                <Cia402AxisTab device={device} onUpdate={handleUpdateCia402} />
              </div>
            </EditingLockBoundary>
          </Tabs.Content>
        )}

        {/* Device Info Tab */}
        <Tabs.Content
          value='info'
          className='flex min-h-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden'
        >
          <div className='flex-1 overflow-auto p-4'>
            <div className='grid grid-cols-2 gap-x-6 gap-y-3 text-xs'>
              <div className='flex flex-col gap-0.5'>
                <span className='font-medium text-neutral-500 dark:text-neutral-400'>Vendor</span>
                <span className='text-neutral-700 dark:text-neutral-300'>{repoItem?.vendor.name || 'Unknown'}</span>
              </div>
              <div className='flex flex-col gap-0.5'>
                <span className='font-medium text-neutral-500 dark:text-neutral-400'>Vendor ID</span>
                <span className='font-mono text-neutral-700 dark:text-neutral-300'>{device.vendorId}</span>
              </div>
              <div className='flex flex-col gap-0.5'>
                <span className='font-medium text-neutral-500 dark:text-neutral-400'>Product Code</span>
                <span className='font-mono text-neutral-700 dark:text-neutral-300'>{device.productCode}</span>
              </div>
              <div className='flex flex-col gap-0.5'>
                <span className='font-medium text-neutral-500 dark:text-neutral-400'>Revision</span>
                <span className='font-mono text-neutral-700 dark:text-neutral-300'>{device.revisionNo}</span>
              </div>
              <div className='flex flex-col gap-0.5'>
                <span className='font-medium text-neutral-500 dark:text-neutral-400'>ESI File</span>
                <span className='text-neutral-700 dark:text-neutral-300'>{repoItem?.filename || 'Not found'}</span>
              </div>
              {esiDevice?.groupName && (
                <div className='flex flex-col gap-0.5'>
                  <span className='font-medium text-neutral-500 dark:text-neutral-400'>Group</span>
                  <span className='text-neutral-700 dark:text-neutral-300'>{esiDevice.groupName}</span>
                </div>
              )}
              {esiDevice && (
                <>
                  <div className='flex flex-col gap-0.5'>
                    <span className='font-medium text-neutral-500 dark:text-neutral-400'>Input Channels</span>
                    <span className='text-neutral-700 dark:text-neutral-300'>{esiDevice.inputChannelCount}</span>
                  </div>
                  <div className='flex flex-col gap-0.5'>
                    <span className='font-medium text-neutral-500 dark:text-neutral-400'>Output Channels</span>
                    <span className='text-neutral-700 dark:text-neutral-300'>{esiDevice.outputChannelCount}</span>
                  </div>
                </>
              )}
            </div>
          </div>
        </Tabs.Content>

        {/* Configuration Tab */}
        <Tabs.Content
          value='configuration'
          className='flex min-h-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden'
        >
          <EditingLockBoundary className='contents'>
            <div className='flex-1 overflow-auto p-4'>
              <div className='flex flex-col gap-5'>
                <DeviceConfigurationForm config={device.config} updateConfig={updateConfig} />
              </div>
            </div>
          </EditingLockBoundary>
        </Tabs.Content>

        {/* Process Data (Simple / Expert) */}
        <Tabs.Content
          value='process-data'
          className='flex min-h-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden'
        >
          <EditingLockBoundary className='contents'>
            <div className='flex-1 overflow-auto p-4'>
              <ProcessDataTab
                rxPdos={device.rxPdos ?? []}
                txPdos={device.txPdos ?? []}
                pdoAssignAvailable={device.config.coeFlags?.pdoAssign === true}
                coeFlags={device.config.coeFlags}
                alternativeSmMappings={alternativeSmMappings}
                onUpdatePdoAssigned={handleUpdatePdoAssigned}
                onUpdatePdoEntries={handleUpdatePdoEntries}
                onUpdateCoeFlags={handleUpdateCoeFlags}
              />
            </div>
          </EditingLockBoundary>
        </Tabs.Content>

        {/* Modules (modular coupler only). ModulesTab owns its own inner
            scrolls (left scanned-modules table + right configured-modules
            table), so the outer wrapper is a flex container that lets the
            tab fill the available height instead of fixing it at 480px. */}
        {device.isModularCoupler === true && (
          <Tabs.Content
            value='modules'
            className='flex min-h-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden'
          >
            <EditingLockBoundary className='contents'>
              <div className='flex min-h-0 flex-1 flex-col overflow-hidden p-4'>
                <ModulesTab
                  device={device}
                  busName={busName}
                  repository={repository}
                  onUpdateModules={handleUpdateModules}
                  externalUsedAddresses={externalAddresses}
                />
              </div>
            </EditingLockBoundary>
          </Tabs.Content>
        )}

        {/* Diagnostics (modular coupler only) */}
        {device.isModularCoupler === true && (
          <Tabs.Content
            value='diagnostics'
            className='flex min-h-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden'
          >
            <div className='flex-1 overflow-auto p-4'>
              <CouplerDiagnosticsTab device={device} busName={busName} />
            </div>
          </Tabs.Content>
        )}

        {/* Startup Parameters Tab */}
        <Tabs.Content
          value='startup-params'
          className='flex min-h-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden'
        >
          <EditingLockBoundary className='contents'>
            <div className='flex min-h-0 flex-1 flex-col overflow-auto p-4'>
              <SdoParametersSection
                isLoading={isLoadingChannels}
                loadError={channelLoadError}
                sdoConfigurations={device.sdoConfigurations}
                coeObjects={coeObjects}
                onUpdateSdoConfigurations={handleUpdateSdoConfigurations}
              />
            </div>
          </EditingLockBoundary>
        </Tabs.Content>

        {/* Channel Mappings Tab — hidden for SoftMotion drives (their PDO
            mappings are generated and consumed internally by the bridge). */}
        {!isSoftMotion && (
          <Tabs.Content
            value='channel-mappings'
            className='flex min-h-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden'
          >
            <EditingLockBoundary className='contents'>
              <div className='flex min-h-0 flex-1 flex-col overflow-auto p-4'>
                <ChannelMappingsSection
                  isLoading={isLoadingChannels}
                  loadError={channelLoadError}
                  channels={channels}
                  mappings={channelMappings}
                  onAliasChange={handleAliasChange}
                />
              </div>
            </EditingLockBoundary>
          </Tabs.Content>
        )}
      </Tabs.Root>
    </div>
  )
}

export { EtherCATDeviceEditor }

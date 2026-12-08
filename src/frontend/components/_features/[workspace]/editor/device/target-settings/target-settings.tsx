import { resolveTargetCapabilities } from '@root/middleware/shared/utils/target-capabilities'
import { useCallback, useEffect, useState } from 'react'

import type {
  OrchestratorDevice,
  OrchestratorInfo,
} from '../../../../../../../middleware/shared/ports/orchestrator-port'
import { useOrchestrator, usePlatform, useRuntime } from '../../../../../../../middleware/shared/providers'
import type { BoardPictures } from '../../../../../../../middleware/shared/utils/board-hardware/board-pictures'
import { useRuntimeCommercialLicense } from '../../../../../../hooks/use-runtime-commercial-license'
import { useRuntimeConnect } from '../../../../../../hooks/use-runtime-connect'
import { useTargetPicture } from '../../../../../../hooks/use-target-picture'
import { toProjectTargetDevice, toSelectedDevice } from '../../../../../../services/project-target-device'
import { useOpenPLCStore, useOpenPLCStoreApi } from '../../../../../../store'
import type { SelectedDevice } from '../../../../../../store/slices/device'
import { cn } from '../../../../../../utils/cn'
import { PLAIN_VPLC_PICTURES } from '../../../../../../utils/target-picture'
import { TooltipProvider } from '../../../../../_atoms/tooltip'
import { DeviceConnectButton } from '../../../../../_molecules/device-connect-button'
import { DeviceEditorSlot } from '../../../../../_templates/[editors]/device-editor-slot'
import { refreshSelection } from '../_shared/refresh-selection'
import { SwitchVplcModal } from '../_shared/switch-vplc-modal'
import { useVendorTargetPackage, VENDOR_DEVICE_MISSING_MESSAGE } from '../_shared/use-vendor-target-package'
import { isActiveTargetLoad, packageLoadAnnouncement, VendorPackageLoad } from '../_shared/vendor-package-load'
import { RuntimeCommercialLicenseStatus } from '../configuration/components/runtime-commercial-license-status'

const SIMULATOR_BOARD_NAME = 'OpenPLC Simulator'
const RUNTIME_BOARD_NAME = 'OpenPLC Runtime v4'
const SIMULATOR_PICTURES: BoardPictures = { preview: 'simulator.png', previewDark: 'simulator-dark.png' }

const GROUP_LABEL_CLASSES = 'text-[10px] font-medium uppercase tracking-wide text-neutral-500 dark:text-neutral-400'

const PLC_STATUS_CLASSES: Record<string, string> = {
  RUNNING: 'text-green-600 dark:text-green-400',
  STOPPED: 'text-red-600 dark:text-red-400',
  EMPTY: 'text-yellow-600 dark:text-yellow-400',
  INIT: 'text-blue-600 dark:text-blue-400',
  ERROR: 'text-red-600 dark:text-red-400',
}

type VplcTarget = {
  orchestratorId: string
  orchestratorAgentId: string
  device: OrchestratorDevice
}

type Listing = { status: 'loading' } | { status: 'ready'; vplcs: VplcTarget[] } | { status: 'error' }

function vplcsOf(orchestrators: OrchestratorInfo[]): VplcTarget[] {
  return orchestrators.flatMap((orchestrator) =>
    orchestrator.devices.map((device) => ({
      orchestratorId: orchestrator.id,
      orchestratorAgentId: orchestrator.agentId,
      device,
    })),
  )
}

/** Second line of a vPLC row: its status and whether it holds the backplane I/O. */
function vplcDetail(device: OrchestratorDevice): string {
  const status = device.status ? device.status.charAt(0).toUpperCase() + device.status.slice(1) : 'Unknown'
  return device.backplaneAccess === true ? `${status}. Holds the backplane I/O.` : status
}

type TargetOptionProps = {
  testId: string
  name: string
  detail: string
  selected: boolean
  disabled?: boolean
  onSelect: () => void
}

const TargetOption = ({ testId, name, detail, selected, disabled = false, onSelect }: TargetOptionProps) => (
  <button
    type='button'
    data-testid={testId}
    aria-pressed={selected}
    disabled={disabled}
    onClick={onSelect}
    className={cn(
      'flex w-full flex-col items-start rounded-lg border px-3 py-2 text-left',
      selected
        ? 'bg-brand/5 dark:bg-brand/10 border-brand dark:border-brand'
        : 'border-neutral-200 bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900',
      !selected && !disabled && 'hover:bg-neutral-100 dark:hover:bg-neutral-800',
      disabled && 'cursor-not-allowed opacity-60',
    )}
  >
    <span className='text-sm font-medium text-neutral-900 dark:text-white'>{name}</span>
    <span className='text-xs text-neutral-500 dark:text-neutral-400'>{detail}</span>
  </button>
)

/** Target screen of a build served by the device it programs: the simulator and that device's vPLCs. */
const TargetSettings = () => {
  const store = useOpenPLCStoreApi()
  const orchestratorPort = useOrchestrator()
  const runtimePort = useRuntime()
  const packages = usePlatform().packages

  const selectedDevice = useOpenPLCStore((state) => state.runtimeConnection.selectedDevice)
  const connectionStatus = useOpenPLCStore((state) => state.runtimeConnection.connectionStatus)
  const plcStatus = useOpenPLCStore((state) => state.runtimeConnection.plcStatus)
  const availableBoards = useOpenPLCStore((state) => state.deviceAvailableOptions.availableBoards)
  const setSelectedDevice = useOpenPLCStore((state) => state.deviceActions.setSelectedDevice)
  const setTargetDevice = useOpenPLCStore((state) => state.deviceActions.setTargetDevice)
  const setDeviceBoard = useOpenPLCStore((state) => state.deviceActions.setDeviceBoard)

  const { vendorBoards, deviceBoard, targetLoadState, isRetryingTargetLoad, cancelTargetLoad, retryTargetLoad } =
    useVendorTargetPackage()
  const runtimeConnect = useRuntimeConnect()
  const runtimeLicense = useRuntimeCommercialLicense()

  const [listing, setListing] = useState<Listing>({ status: 'loading' })
  const [pendingSwitch, setPendingSwitch] = useState<SelectedDevice | null>(null)

  const isConnected = connectionStatus === 'connected'
  const currentBoard = availableBoards.get(deviceBoard)
  const boardIsSimulator = resolveTargetCapabilities(currentBoard).isInProcessSimulator

  useEffect(() => {
    let cancelled = false
    orchestratorPort.listOrchestrators().then(
      (orchestrators) => {
        if (cancelled) return
        setListing({ status: 'ready', vplcs: vplcsOf(orchestrators) })
        const state = store.getState()
        const current = state.runtimeConnection.selectedDevice
        const refreshed = refreshSelection(current, orchestrators)
        if (refreshed !== current) state.deviceActions.setSelectedDevice(refreshed)
      },
      (error: unknown) => {
        console.error('[TargetSettings] Listing vPLCs failed', error)
        if (!cancelled) setListing({ status: 'error' })
      },
    )
    return () => {
      cancelled = true
    }
  }, [orchestratorPort, store])

  // A vPLC is never built for the simulator board: a selection restored with it gets the runtime board.
  useEffect(() => {
    if (selectedDevice && boardIsSimulator) setDeviceBoard(RUNTIME_BOARD_NAME)
  }, [selectedDevice, boardIsSimulator, setDeviceBoard])

  const applyVplc = useCallback(
    (selection: SelectedDevice) => {
      const state = store.getState()
      const boardPackageId = state.deviceAvailableOptions.availableBoards.get(
        state.deviceDefinitions.configuration.deviceBoard,
      )?.vpp?.packageId
      const keepsVendorBoard = boardPackageId !== undefined && boardPackageId === selection.vpp?.packageId
      setSelectedDevice(selection)
      setTargetDevice(toProjectTargetDevice(selection))
      if (!keepsVendorBoard) setDeviceBoard(RUNTIME_BOARD_NAME)
    },
    [store, setSelectedDevice, setTargetDevice, setDeviceBoard],
  )

  const disconnect = useCallback(async () => {
    if (store.getState().runtimeConnection.connectionStatus === 'connected') await runtimeConnect.toggle()
  }, [store, runtimeConnect])

  const selectSimulator = useCallback(async () => {
    await disconnect()
    runtimePort.setDeviceContext?.(null)
    setSelectedDevice(null)
    setTargetDevice(null)
    setDeviceBoard(SIMULATOR_BOARD_NAME)
  }, [disconnect, runtimePort, setSelectedDevice, setTargetDevice, setDeviceBoard])

  const selectVplc = useCallback(
    (target: VplcTarget) => {
      if (target.device.active === false) return
      const current = store.getState().runtimeConnection
      if (current.selectedDevice?.deviceId === target.device.id) return
      const selection = toSelectedDevice(target.orchestratorId, target.orchestratorAgentId, target.device)
      if (current.connectionStatus === 'connected' && current.selectedDevice) {
        setPendingSwitch(selection)
        return
      }
      applyVplc(selection)
    },
    [store, applyVplc],
  )

  const confirmSwitch = useCallback(async () => {
    if (!pendingSwitch) return
    setPendingSwitch(null)
    await disconnect()
    applyVplc(pendingSwitch)
  }, [pendingSwitch, disconnect, applyVplc])

  const packageIsLoading = targetLoadState.status === 'downloading' || targetLoadState.status === 'verifying'
  const showsLoadingPicture = selectedDevice !== null && packageIsLoading
  const vendorBoard = selectedDevice && currentBoard?.vpp ? currentBoard : undefined
  const pictures: BoardPictures = !selectedDevice
    ? (availableBoards.get(SIMULATOR_BOARD_NAME) ?? SIMULATOR_PICTURES)
    : (vendorBoard ?? PLAIN_VPLC_PICTURES)
  const picture = useTargetPicture(pictures, vendorBoard?.vpp?.packagePath)
  const targetName = selectedDevice?.deviceName ?? SIMULATOR_BOARD_NAME

  return (
    <DeviceEditorSlot data-testid='target-settings'>
      <div id='target-selection-container' className='flex w-full flex-wrap items-start gap-8 lg:gap-16'>
        <div
          id='target-preferences-container'
          className='flex w-[360px] flex-shrink-0 flex-col items-start justify-start gap-3'
        >
          <h2 id='slot-title' className='select-none text-lg font-medium text-neutral-950 dark:text-white'>
            Target Settings
          </h2>

          <div id='target-list' className='flex w-full flex-col gap-2'>
            <span className={GROUP_LABEL_CLASSES}>Simulator</span>
            <TargetOption
              testId='target-option-simulator'
              name={SIMULATOR_BOARD_NAME}
              detail='Built-in simulator, no hardware required'
              selected={selectedDevice === null}
              onSelect={() => void selectSimulator()}
            />
            <span className={cn(GROUP_LABEL_CLASSES, 'mt-1')}>vPLCs on this device</span>
            {listing.status === 'error' && (
              <p data-testid='target-listing-error' className='text-sm text-red-600 dark:text-red-400'>
                Failed to load the vPLCs of this device.
              </p>
            )}
            {listing.status === 'ready' &&
              listing.vplcs.map((target) => (
                <TargetOption
                  key={`${target.orchestratorId}:${target.device.id}`}
                  testId={`target-option-${target.device.id}`}
                  name={target.device.name}
                  detail={vplcDetail(target.device)}
                  selected={selectedDevice?.deviceId === target.device.id}
                  disabled={target.device.active === false}
                  onSelect={() => selectVplc(target)}
                />
              ))}
          </div>

          {packages && (
            <p role='status' aria-live='polite' className='sr-only'>
              {packageLoadAnnouncement(targetLoadState)}
            </p>
          )}
          {packages && isActiveTargetLoad(targetLoadState) ? (
            <div className='w-full'>
              <TooltipProvider>
                <VendorPackageLoad
                  state={targetLoadState}
                  isRetrying={isRetryingTargetLoad}
                  onCancel={cancelTargetLoad}
                  onRetry={retryTargetLoad}
                />
              </TooltipProvider>
            </div>
          ) : (
            vendorBoards.length > 1 && (
              <p data-testid='vendor-device-missing' className='w-full text-xs text-amber-600 dark:text-amber-400'>
                {VENDOR_DEVICE_MISSING_MESSAGE}
              </p>
            )
          )}

          {selectedDevice && (
            <DeviceConnectButton
              containerId='target-connect-button-container'
              status={connectionStatus}
              onConnect={() => void runtimeConnect.connect()}
              onDisconnect={() => void runtimeConnect.toggle()}
            >
              {isConnected && plcStatus ? (
                <span className='text-xs text-neutral-500 dark:text-neutral-400'>
                  PLC Status:{' '}
                  <span
                    className={cn(
                      'font-medium',
                      PLC_STATUS_CLASSES[plcStatus] ?? 'text-neutral-500 dark:text-neutral-400',
                    )}
                  >
                    {plcStatus}
                  </span>
                </span>
              ) : null}
              {isConnected ? (
                <RuntimeCommercialLicenseStatus
                  status={runtimeLicense.status}
                  hardwareId={runtimeLicense.hardwareId}
                  idLabel={runtimeLicense.idLabel}
                  buyUrl={runtimeLicense.buyUrl}
                  awaitingPurchase={runtimeLicense.awaitingPurchase}
                  onBuy={() => void runtimeLicense.buy()}
                />
              ) : null}
            </DeviceConnectButton>
          )}
        </div>

        <div id='target-preview-container' className='flex flex-shrink-0 flex-col items-center gap-2'>
          <div className='flex h-[16rem] w-[20rem] items-center justify-center'>
            {showsLoadingPicture ? (
              <p
                data-testid='target-picture-loading'
                role='status'
                className='text-sm text-neutral-500 dark:text-neutral-400'
              >
                Loading target...
              </p>
            ) : (
              <img
                data-testid='target-picture'
                src={picture.src}
                alt={`${targetName} picture`}
                className='h-full w-full object-contain'
                onError={picture.onError}
              />
            )}
          </div>
          <span className='text-sm font-medium text-neutral-950 dark:text-white'>{targetName}</span>
        </div>
      </div>

      <SwitchVplcModal
        open={pendingSwitch !== null}
        onOpenChange={(open) => {
          if (!open) setPendingSwitch(null)
        }}
        connectedName={selectedDevice?.deviceName}
        pendingName={pendingSwitch?.deviceName}
        onConfirm={() => void confirmSwitch()}
        onCancel={() => setPendingSwitch(null)}
      />
    </DeviceEditorSlot>
  )
}

export { TargetSettings }

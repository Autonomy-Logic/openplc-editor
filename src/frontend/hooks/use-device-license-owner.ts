import { useDevice } from '@root/middleware/shared/providers/platform-context'
import { useEffect, useRef } from 'react'

import { openMessageDialogWhenFree } from '../services/message-dialog'
import { useOpenPLCStore, useOpenPLCStoreApi } from '../store'
import { isOpenPLCRuntimeTarget } from '../utils/device'
import { explainLicenseOutcome, type OpenLicenseDialog } from '../utils/license-outcome-dialog'
import { useDeviceLicense } from './use-device-license'

/**
 * Settles the device licence of a licensable runtime board once per board per connection and shows its outcome
 * dialog, whatever opened the connection. Owns the purchase watch. Should be called once at the workspace level.
 */
export function useDeviceLicenseOwner(): void {
  const device = useDevice()
  const deviceBoard = useOpenPLCStore((state) => state.deviceDefinitions.configuration.deviceBoard)
  const currentBoardInfo = useOpenPLCStore((state) => state.deviceAvailableOptions.availableBoards.get(deviceBoard))
  const connectionStatus = useOpenPLCStore((state) => state.runtimeConnection.connectionStatus)
  const deviceLinkStatus = useOpenPLCStore((state) => state.deviceConnection.status)
  const store = useOpenPLCStoreApi()
  const licensing = useDeviceLicense(currentBoardInfo, { ownsWatch: true })

  const settledForRef = useRef<string | null>(null)
  useEffect(() => {
    if (!isOpenPLCRuntimeTarget(currentBoardInfo) || !licensing.isLicensable) return
    if (!device.refreshLicense) return
    if (connectionStatus !== 'connected' || deviceLinkStatus !== 'connected') {
      settledForRef.current = null
      return
    }
    if (settledForRef.current === deviceBoard) return
    settledForRef.current = deviceBoard
    let cancelled = false
    const openModal: OpenLicenseDialog = (_name, props) => {
      openMessageDialogWhenFree(store, () =>
        store.getState().runtimeConnection.connectionStatus === 'connected' ? props : null,
      )
    }
    void licensing.refresh().then((report) => {
      if (cancelled || !report) return
      explainLicenseOutcome(report, {
        openModal,
        buy: licensing.buy,
        quietCheckFailed: true,
        retry: async () => {
          const next = await licensing.refresh()
          if (next && !cancelled) {
            explainLicenseOutcome(next, { openModal, buy: licensing.buy })
          }
        },
      })
    })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    connectionStatus,
    deviceLinkStatus,
    currentBoardInfo,
    deviceBoard,
    device.refreshLicense,
    licensing.isLicensable,
    licensing.refresh,
    licensing.buy,
    store,
  ])
}

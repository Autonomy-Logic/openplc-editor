import { useCallback, useEffect, useState } from 'react'

import type { VppTargetLoadState } from '../../../../../../../middleware/shared/ports/vpp-target-mechanisms'
import { usePlatform } from '../../../../../../../middleware/shared/providers'
import { useVppTargetLoadState } from '../../../../../../hooks/use-vpp-target-load-state'
import { useOpenPLCStore } from '../../../../../../store'

/** Shown for a vPLC whose host did not say which device of a multi-device package it is. */
export const VENDOR_DEVICE_MISSING_MESSAGE =
  'This vPLC does not say which device of its vendor package it is, so no board can be selected. Create the vPLC again to set its device.'

export interface VendorTargetPackage {
  /** Boards the targeted vPLC can be built for: its own device, or every device of its package when the host names none. */
  vendorBoards: string[]
  deviceBoard: string
  targetLoadState: VppTargetLoadState
  isRetryingTargetLoad: boolean
  cancelTargetLoad: () => void
  retryTargetLoad: () => void
}

/** Follows the targeted vPLC's package: its board and its load, selecting the board the vPLC is. */
export function useVendorTargetPackage(): VendorTargetPackage {
  const packages = usePlatform().packages
  const setDeviceBoard = useOpenPLCStore((state) => state.deviceActions.setDeviceBoard)
  const deviceBoard = useOpenPLCStore((state) => state.deviceDefinitions.configuration.deviceBoard)
  const targetsVendorVplc = useOpenPLCStore((state) => Boolean(state.runtimeConnection.selectedDevice?.vpp))

  const [vendorBoards, setVendorBoards] = useState<string[]>([])
  useEffect(() => {
    if (!packages) return
    let cancelled = false
    const resolve = (): void => {
      void packages
        .listTargetBoards()
        .catch(() => [] as string[])
        .then((boards) => {
          if (!cancelled) setVendorBoards(boards)
        })
    }
    resolve()
    const unsubscribe = packages.onBoardsUpdated(resolve)
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [packages])

  const targetLoadState = useVppTargetLoadState()
  const [isRetryingTargetLoad, setIsRetryingTargetLoad] = useState(false)

  const cancelTargetLoad = useCallback(() => {
    packages?.cancelTargetLoad()
  }, [packages])

  const retryTargetLoad = useCallback(() => {
    if (!packages) return
    setIsRetryingTargetLoad(true)
    void packages
      .retryTargetLoad()
      .finally(() => setIsRetryingTargetLoad(false))
      .catch((error: unknown) => {
        console.error('[Orchestrators] Package load retry failed', error)
      })
  }, [packages])

  useEffect(() => {
    if (!targetsVendorVplc) return
    const only = vendorBoards.length === 1 ? vendorBoards[0] : undefined
    if (only !== undefined && deviceBoard !== only) setDeviceBoard(only)
  }, [targetsVendorVplc, vendorBoards, deviceBoard, setDeviceBoard])

  return { vendorBoards, deviceBoard, targetLoadState, isRetryingTargetLoad, cancelTargetLoad, retryTargetLoad }
}

import type { BoardInfo } from '../../../../middleware/shared/ports/types'
import {
  resolveTargetCapabilities,
  type TargetCapabilities,
} from '../../../../middleware/shared/utils/target-capabilities'
import type { DeviceState } from './types'

interface CapabilitiesCache {
  deviceBoard: string
  availableBoards: Map<string, BoardInfo>
  capabilities: TargetCapabilities
}

let cache: CapabilitiesCache | null = null

/** Capabilities of the target the store state selects, cached on the (deviceBoard, availableBoards) pair: the same object while its board and board list are unchanged. */
export function targetCapabilitiesOf(
  state: Pick<DeviceState, 'deviceDefinitions' | 'deviceAvailableOptions'>,
): TargetCapabilities {
  const deviceBoard = state.deviceDefinitions.configuration.deviceBoard
  const availableBoards = state.deviceAvailableOptions.availableBoards

  if (cache && cache.deviceBoard === deviceBoard && cache.availableBoards === availableBoards) {
    return cache.capabilities
  }

  const capabilities = resolveTargetCapabilities(availableBoards.get(deviceBoard))
  cache = { deviceBoard, availableBoards, capabilities }
  return capabilities
}

import type { DevicePin, IoMappingEntry } from '../../../../middleware/shared/ports/types'
import {
  buildAddressPool,
  buildAliasRegistry,
  describeAliasRejection,
  validateAliasEdit,
} from '../../../../middleware/shared/utils/iec-address'
import { resolveAddressProducerCapabilities } from '../../../../middleware/shared/utils/target-capabilities'
import type { OpenPLCStore } from '../../../store'

export type AliasSource = Parameters<typeof validateAliasEdit>[2]

const isIoEntry = (value: unknown): value is IoMappingEntry =>
  typeof value === 'object' &&
  value !== null &&
  'slot' in value &&
  typeof value.slot === 'number' &&
  'channelName' in value &&
  typeof value.channelName === 'string' &&
  'iecAddress' in value &&
  typeof value.iecAddress === 'string'

/** The module-system channels of the current board, or none when the board has no I/O table. */
export function ioEntries(store: OpenPLCStore): IoMappingEntry[] {
  const mapping = store.getState().deviceDefinitions.configuration.vendorScreenData?.['io-mapping']
  if (typeof mapping !== 'object' || mapping === null || !('entries' in mapping)) return []
  return Array.isArray(mapping.entries) ? mapping.entries.filter(isIoEntry) : []
}

export const boardName = (store: OpenPLCStore): string => store.getState().deviceDefinitions.configuration.deviceBoard
export const boardInfo = (store: OpenPLCStore) =>
  store.getState().deviceAvailableOptions.availableBoards.get(boardName(store))
export const pinsOf = (store: OpenPLCStore): DevicePin[] =>
  store.getState().deviceDefinitions.pinMapping.pinsByBoard[boardName(store)] ?? []

/** Every I/O address and alias the project claims, across the producers the board has. */
export function addressPool(store: OpenPLCStore) {
  return buildAddressPool(
    {
      pinMapping: { pins: pinsOf(store) },
      vendorIoMapping: { entries: ioEntries(store) },
      remoteDevices: store.getState().project.data.remoteDevices,
    },
    resolveAddressProducerCapabilities(boardInfo(store)),
  )
}

/** Why `alias` cannot name the channel `source`, by the rule every I/O screen of the editor applies. */
export function aliasProblem(store: OpenPLCStore, alias: string, source: AliasSource): string | undefined {
  const validation = validateAliasEdit(buildAliasRegistry(addressPool(store)), alias, source)
  return validation.ok ? undefined : describeAliasRejection(validation, alias).description
}

/**
 * References from a project's EtherCAT devices and modules to files of the ESI repository:
 * relinking a reference whose file is gone, listing what uses a file, and the error for a
 * file that is missing.
 */

import type { EsiPort } from '../../ports/esi-port'
import type {
  ConfiguredEtherCATDevice,
  ConfiguredEtherCATModule,
  ESIDevice,
  ESIDeviceSummary,
  ESIRepositoryItemLight,
} from '../../ports/esi-types'
import type { PLCRemoteDevice, Result } from '../../ports/types'
import { identsEqual } from './esi-module-resolve'
import { canonicalVendorId } from './module-compatibility'

/**
 * The device with every ESI reference whose file is not in `repository` pointed at the repository
 * file that describes the same hardware, or null when no reference changes.
 *
 * The device's file is the first one of its vendor with an entry of the same product code and
 * revision number, compared as numbers; the stored `deviceIndex` is kept when that entry matches.
 * A module's file is the device's own file when it carries the module's ident, else the first
 * file of the device's vendor that does. A reference whose file is present is never changed.
 */
export function relinkEsiRefs(
  device: ConfiguredEtherCATDevice,
  repository: readonly ESIRepositoryItemLight[],
): ConfiguredEtherCATDevice | null {
  const byId = new Map(repository.map((item) => [item.id, item]))
  const vendor = canonicalVendorId(device.vendorId)
  const vendorFiles = repository.filter((item) => canonicalVendorId(item.vendor.id) === vendor)
  const isThisDevice = (summary: ESIDeviceSummary | undefined): boolean =>
    summary !== undefined &&
    identsEqual(summary.type.productCode, device.productCode) &&
    identsEqual(summary.type.revisionNo, device.revisionNo)

  let esiDeviceRef = device.esiDeviceRef
  if (!byId.has(esiDeviceRef.repositoryItemId)) {
    for (const item of vendorFiles) {
      const deviceIndex = isThisDevice(item.devices[esiDeviceRef.deviceIndex])
        ? esiDeviceRef.deviceIndex
        : item.devices.findIndex(isThisDevice)
      if (deviceIndex < 0) continue
      esiDeviceRef = { repositoryItemId: item.id, deviceIndex }
      break
    }
  }

  const ownFile = byId.get(esiDeviceRef.repositoryItemId)
  const moduleFiles = ownFile === undefined ? vendorFiles : [ownFile, ...vendorFiles.filter((item) => item !== ownFile)]
  let modulesChanged = false
  const modules = device.modules?.map((module) => {
    const ref = module.esiModuleRef
    if (byId.has(ref.repositoryItemId)) return module
    const file = moduleFiles.find((item) => (item.modules ?? []).some((m) => identsEqual(m.ident, ref.moduleIdent)))
    if (file === undefined) return module
    modulesChanged = true
    return { ...module, esiModuleRef: { ...ref, repositoryItemId: file.id } }
  })

  if (esiDeviceRef === device.esiDeviceRef && !modulesChanged) return null
  return { ...device, esiDeviceRef, ...(modules !== undefined && { modules }) }
}

/** A device, or one of its modules when `module` is set, that references an ESI file. */
export interface EsiFileUser {
  bus: string
  device: string
  module?: string
}

/** The devices and modules of the project's EtherCAT buses whose ESI reference names one of `fileIds`. */
export function esiFileUsers(
  remoteDevices: readonly PLCRemoteDevice[] | undefined,
  fileIds: readonly string[],
): EsiFileUser[] {
  const ids = new Set(fileIds)
  const users: EsiFileUser[] = []
  for (const bus of remoteDevices ?? []) {
    for (const device of bus.ethercatConfig?.devices ?? []) {
      if (ids.has(device.esiDeviceRef.repositoryItemId)) users.push({ bus: bus.name, device: device.name })
      for (const module of device.modules ?? []) {
        if (ids.has(module.esiModuleRef.repositoryItemId)) {
          users.push({ bus: bus.name, device: device.name, module: module.name })
        }
      }
    }
  }
  return users
}

const IMPORT_HINT = 'Import it in the Repository tab of the EtherCAT bus.'

/** What a device shows when its ESI file is not in the repository. */
export function missingEsiFileMessage(
  device: Pick<ConfiguredEtherCATDevice, 'vendorId' | 'productCode' | 'revisionNo'>,
): string {
  const identity = `vendor ${device.vendorId}, product code ${device.productCode}, revision ${device.revisionNo}`
  return `The ESI file of this device is not in the repository (${identity}). ${IMPORT_HINT}`
}

/** What a module shows when its ESI file is not in the repository. */
export function missingModuleEsiFileMessage(module: Pick<ConfiguredEtherCATModule, 'ident'>): string {
  return `The ESI file of this module is not in the repository (ident ${module.ident}). ${IMPORT_HINT}`
}

/**
 * `loadDeviceFull` for a configured device. A load that fails while the device's ESI file is not
 * in the repository reports `missingEsiFileMessage` in place of the store's own error.
 */
export async function loadConfiguredDeviceEsi(
  esi: Pick<EsiPort, 'loadDeviceFull' | 'loadRepositoryLight'>,
  device: Pick<ConfiguredEtherCATDevice, 'esiDeviceRef' | 'vendorId' | 'productCode' | 'revisionNo'>,
): Promise<Result<{ device: ESIDevice }>> {
  const { repositoryItemId, deviceIndex } = device.esiDeviceRef
  const loaded = await esi.loadDeviceFull(repositoryItemId, deviceIndex)
  if (loaded.success) return loaded
  const listed = await esi.loadRepositoryLight()
  const fileIsMissing = listed.success && !listed.items.some((item) => item.id === repositoryItemId)
  return fileIsMissing ? { success: false, error: missingEsiFileMessage(device) } : loaded
}

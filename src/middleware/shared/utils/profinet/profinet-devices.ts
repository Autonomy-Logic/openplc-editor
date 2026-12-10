import type { GsdmlPort, GsdmlRepositoryItem } from '../../ports/gsdml-port'
import type { GsdmlAccessPointSummary } from '../../ports/gsdml-repository-mechanisms'
import type { ConfiguredProfinetDevice } from '../../ports/types'
import { findGsdmlItem } from './find-gsdml-item'

/** One device a bus can take from the catalog: a device access point of a stored description. */
export interface GsdmlCatalogDevice {
  readonly item: GsdmlRepositoryItem
  readonly accessPoint: GsdmlAccessPointSummary
}

/** The catalog devices of one vendor. */
export interface GsdmlVendorGroup {
  readonly vendorId: string
  readonly vendorName: string
  readonly devices: readonly GsdmlCatalogDevice[]
}

/**
 * The devices of the catalog by vendor, in the order of `items`.
 *
 * @param items - The stored descriptions.
 * @param search - Text a device must contain in its access point name, order number, ident number, vendor name or
 *   file name, case ignored; empty keeps every device.
 * @returns One group per vendor ident that has a matching device.
 */
export function groupCatalogDevices(items: readonly GsdmlRepositoryItem[], search: string): GsdmlVendorGroup[] {
  const needle = search.trim().toLowerCase()
  const groups = new Map<string, { vendorId: string; vendorName: string; devices: GsdmlCatalogDevice[] }>()
  for (const item of items) {
    for (const accessPoint of item.deviceAccessPoints ?? []) {
      const haystack = [
        accessPoint.name,
        accessPoint.orderNumber,
        accessPoint.identNumber,
        item.vendorName,
        item.filename,
      ]
      if (needle !== '' && !haystack.some((text) => text.toLowerCase().includes(needle))) continue
      const group = groups.get(item.vendorId) ?? { vendorId: item.vendorId, vendorName: item.vendorName, devices: [] }
      group.devices.push({ item, accessPoint })
      groups.set(item.vendorId, group)
    }
  }
  return [...groups.values()]
}

/** A project element name made from an access point name: letters, digits and underscores, starting with a letter. */
export function profinetDeviceBaseName(accessPointName: string): string {
  const cleaned = accessPointName
    .trim()
    .replace(/[^A-Za-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
  if (cleaned === '') return 'profinet_device'
  return /^[A-Za-z]/.test(cleaned) ? cleaned : `dev_${cleaned}`
}

/**
 * The bus device for an access point of the catalog.
 *
 * @param device - The catalog device picked.
 * @param id - The new device's id.
 * @param name - The new device's name, unique in the project.
 * @returns The device as the project stores it.
 */
export function newProfinetDevice(device: GsdmlCatalogDevice, id: string, name: string): ConfiguredProfinetDevice {
  return {
    id,
    name,
    gsdmlRef: { repositoryItemId: device.item.id, accessPointId: device.accessPoint.id },
    vendorId: device.item.vendorId,
    deviceId: device.item.deviceId,
    vendorName: device.item.vendorName,
    accessPointName: device.accessPoint.name,
    accessPointIdentNumber: device.accessPoint.identNumber,
    gsdmlFilename: device.item.filename,
  }
}

/**
 * Loads the description a configured device was taken from. The repository row it names may be gone (another
 * computer, a file imported again), so the newest stored description of the same vendor and device is used then.
 *
 * @returns The catalog, or the reason it cannot be loaded.
 */
export async function loadProfinetDeviceCatalog(
  gsdml: GsdmlPort,
  device: ConfiguredProfinetDevice,
): ReturnType<GsdmlPort['loadCatalog']> {
  const direct = await gsdml.loadCatalog(device.gsdmlRef.repositoryItemId)
  if (direct.success) return direct
  const repository = await gsdml.loadRepository()
  if (!repository.success) return direct
  const match = findGsdmlItem(repository.items, device.vendorId, device.deviceId)
  if (match === null || match.id === device.gsdmlRef.repositoryItemId) return direct
  return gsdml.loadCatalog(match.id)
}

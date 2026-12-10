import type { GsdmlRepositoryItem } from '@root/middleware/shared/ports/gsdml-port'

const FILE_DATE_PATTERN = /-(\d{8})(?:-\d{6})?\.xml$/i

/** The date a GSDML file name carries (`GSDML-V2.45-Vendor-Device-20260601.xml`), as `yyyymmdd`; empty when none. */
function fileDate(filename: string): string {
  return FILE_DATE_PATTERN.exec(filename)?.[1] ?? ''
}

/** An ident number without its `0x` prefix and leading zeros, in lower case. */
function identDigits(ident: string): string {
  return ident
    .trim()
    .toLowerCase()
    .replace(/^0x/, '')
    .replace(/^0+(?=.)/, '')
}

function sameIdent(a: string, b: string): boolean {
  return identDigits(a) === identDigits(b)
}

/** Whether `a` is the newer description of a device: schema version, then file date, then time of import. */
export function isNewerGsdmlItem(a: GsdmlRepositoryItem, b: GsdmlRepositoryItem): boolean {
  if (a.schemaVersion !== b.schemaVersion) return a.schemaVersion > b.schemaVersion
  const dateA = fileDate(a.filename)
  const dateB = fileDate(b.filename)
  if (dateA !== dateB) return dateA > dateB
  return a.loadedAt > b.loadedAt
}

/**
 * Finds the catalog item of a device by its vendor and device ident numbers (`0x` hex, any letter case, leading zeros ignored).
 *
 * @returns The newest stored description of the device, or null when none is stored.
 */
export function findGsdmlItem(
  items: readonly GsdmlRepositoryItem[],
  vendorId: string,
  deviceId: string,
): GsdmlRepositoryItem | null {
  let found: GsdmlRepositoryItem | null = null
  for (const item of items) {
    if (!sameIdent(item.vendorId, vendorId) || !sameIdent(item.deviceId, deviceId)) continue
    if (found === null || isNewerGsdmlItem(item, found)) found = item
  }
  return found
}

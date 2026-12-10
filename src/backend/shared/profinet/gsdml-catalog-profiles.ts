import type {
  GsdmlModule,
  GsdmlPluggableSubmodule,
  GsdmlUnsupportedProfile,
} from '@root/middleware/shared/ports/gsdml-types'

import { gsdmlNotice, type GsdmlNoticeLog } from './gsdml-notices'
import { attributeValue, type GsdmlXmlElement, listItems } from './gsdml-xml'

/** The Application Process Identifier of PROFIdrive submodules. */
export const GSDML_PROFIDRIVE_API = 0x3a00

/**
 * The unsupported profile a submodule element declares: PROFIsafe by `PROFIsafeSupported` or an
 * F_ParameterRecordDataItem, PROFIdrive by its API; null when it declares none.
 */
export function submoduleProfile(element: GsdmlXmlElement, api: number): GsdmlUnsupportedProfile | null {
  const safe = attributeValue(element, 'PROFIsafeSupported')?.trim()
  if (safe === 'true' || safe === '1') return 'PROFIsafe'
  if (listItems(element, 'RecordDataList', 'F_ParameterRecordDataItem').length > 0) return 'PROFIsafe'
  return api === GSDML_PROFIDRIVE_API ? 'PROFIdrive' : null
}

/** The first unsupported profile among the given ones, PROFIsafe before PROFIdrive. */
export function firstProfile(profiles: readonly (GsdmlUnsupportedProfile | null)[]): GsdmlUnsupportedProfile | null {
  if (profiles.includes('PROFIsafe')) return 'PROFIsafe'
  return profiles.includes('PROFIdrive') ? 'PROFIdrive' : null
}

function note(notices: GsdmlNoticeLog, element: string, id: string, name: string, profile: string): void {
  notices.add(
    gsdmlNotice(
      'unsupported-profile',
      `${element} "${name === '' ? id : name}" uses ${profile}, which is not supported; it is imported but cannot be used.`,
      id,
      profile,
    ),
  )
}

/**
 * Marks the modules that cannot be used and notes every unsupported module and SubmoduleList entry by name.
 *
 * A module is unsupported when one of its virtual submodules is, or when it has useable submodules and every one the
 * catalog holds is.
 */
export function resolveModuleProfiles(
  modules: readonly GsdmlModule[],
  submodules: readonly GsdmlPluggableSubmodule[],
  notices: GsdmlNoticeLog,
): GsdmlModule[] {
  const profileById = new Map(submodules.map((submodule) => [submodule.id, submodule.unsupportedProfile]))
  const resolved = modules.map((module) => {
    if (module.unsupportedProfile !== null) return module
    const placed = module.useableSubmodules
      .filter((placement) => profileById.has(placement.submoduleId))
      .map((placement) => profileById.get(placement.submoduleId) ?? null)
    if (placed.length === 0 || placed.includes(null)) return module
    return { ...module, unsupportedProfile: firstProfile(placed) }
  })
  for (const module of resolved) {
    if (module.unsupportedProfile !== null) {
      note(notices, 'Module', module.id, module.name, module.unsupportedProfile)
    }
  }
  for (const submodule of submodules) {
    if (submodule.unsupportedProfile !== null) {
      note(notices, 'Submodule', submodule.id, submodule.name, submodule.unsupportedProfile)
    }
  }
  return resolved
}

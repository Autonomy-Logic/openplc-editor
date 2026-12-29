import type { EtherCATMasterStatus, EtherCATRuntimeStatusResponse } from '@root/middleware/shared/ports/ethercat-types'

/**
 * Masters of a runtime status response, or an empty list when the runtime reported none. Each
 * master's `plugin_state` is the state the reply carries under either name.
 */
export function normalizeEthercatStatus(
  status: EtherCATRuntimeStatusResponse | null | undefined,
): EtherCATMasterStatus[] {
  return (status?.masters ?? []).map((master) => ({ ...master, plugin_state: master.plugin_state ?? master.state }))
}

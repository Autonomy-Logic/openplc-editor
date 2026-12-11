import type { OrchestratorInfo } from '../../../../../../../middleware/shared/ports/orchestrator-port'
import type { SelectedDevice } from '../../../../../../store/slices/device'

/** Same rule for both: absent clears the key, a value writes it. */
function sameBinding(a: SelectedDevice['vpp'], b: SelectedDevice['vpp']): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.packageId === b.packageId &&
    a.version === b.version &&
    a.contentHash === b.contentHash &&
    (a.deviceId ?? null) === (b.deviceId ?? null)
  )
}

/** Reconciles a stale selection against a fresh listing. */
export function refreshSelection(
  selection: SelectedDevice | null,
  orchestrators: OrchestratorInfo[],
): SelectedDevice | null {
  if (!selection) return null
  const device = orchestrators
    .find((item) => item.id === selection.orchestratorId)
    ?.devices.find((item) => item.id === selection.deviceId)
  if (!device) return selection
  if (device.backplaneAccess === selection.backplaneAccess && sameBinding(device.vpp, selection.vpp)) {
    return selection
  }
  const updated = { ...selection }
  if (device.backplaneAccess === undefined) delete updated.backplaneAccess
  else updated.backplaneAccess = device.backplaneAccess
  if (device.vpp === undefined) delete updated.vpp
  else updated.vpp = device.vpp
  return updated
}

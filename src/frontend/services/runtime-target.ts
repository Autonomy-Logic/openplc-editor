interface RuntimeTargetState {
  runtimeConnection: { selectedDevice: object | null }
  deviceDefinitions: { configuration: { runtimeIpAddress?: string | null } }
}

/**
 * Whether a runtime target is selected: a vPLC, or a runtime address. `vplcOnly` leaves the address out, for the
 * hosts whose targets are vPLCs.
 */
export function isRuntimeTargetSelected(state: RuntimeTargetState, vplcOnly = false): boolean {
  if (state.runtimeConnection.selectedDevice !== null) return true
  return !vplcOnly && Boolean(state.deviceDefinitions.configuration.runtimeIpAddress)
}

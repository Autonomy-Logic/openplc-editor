import type { PlatformCapabilities } from '../../middleware/shared/ports/platform-capabilities'

export type TargetScreen = 'target-settings' | 'edge-devices' | 'board-settings'

type TargetScreenCapabilities = Pick<
  PlatformCapabilities,
  'hasLocalVplcTargets' | 'hasOrchestratorDevices' | 'hasLocalSerialPorts'
>

/** The screen where this build's user picks the target, or null when the build has none. */
export function targetScreenFor(capabilities: TargetScreenCapabilities): TargetScreen | null {
  if (capabilities.hasLocalVplcTargets) return 'target-settings'
  if (capabilities.hasOrchestratorDevices) return 'edge-devices'
  if (capabilities.hasLocalSerialPorts) return 'board-settings'
  return null
}

/** Name of the Device tree leaf that opens the given target screen, as the build refusals cite it. */
export function targetScreenLeafName(screen: TargetScreen | null): string {
  return screen === 'edge-devices' ? 'Edge Devices' : 'Configuration'
}

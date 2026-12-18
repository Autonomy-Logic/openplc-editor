/**
 * Selector hook that resolves the active target's `TargetCapabilities`
 * from the live store state — the same resolution path
 * `useAliasRegistry` runs to scope the address pool, exposed as a
 * standalone hook so UI surfaces that gate their content on the active
 * target (location-cell dropdown, board picker, debugger selector)
 * share one canonical answer.
 */

import { useOpenPLCStore } from '@root/frontend/store'
import { targetCapabilitiesOf } from '@root/frontend/store/slices/device/selectors'
import type { TargetCapabilities } from '@root/middleware/shared/utils/target-capabilities'

export function useTargetCapabilities(): TargetCapabilities {
  return useOpenPLCStore(targetCapabilitiesOf)
}

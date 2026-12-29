import type { ESIRepositoryItemLight } from '../../middleware/shared/ports/esi-types'
import { relinkEsiRefs } from '../../middleware/shared/utils/ethercat'
import type { OpenPLCStore } from '../store'
import { selectIsEditingLocked } from '../store/slices/workspace/selectors'
import { toast } from '../utils/toast'
import { markTabsUnsaved } from './mark-tabs-unsaved'

/**
 * Points every EtherCAT device and module of the project whose ESI file is not in `repository`
 * at the repository file of the same hardware (`relinkEsiRefs`), on every bus. What changed is
 * marked unsaved and one notice says how many devices were linked. Returns that number; 0, with
 * nothing changed, for an empty repository or while editing is locked.
 */
export function relinkProjectEsiRefs(store: OpenPLCStore, repository: readonly ESIRepositoryItemLight[]): number {
  if (repository.length === 0 || selectIsEditingLocked(store.getState())) return 0

  const busNames = (store.getState().project.data.remoteDevices ?? [])
    .filter((bus) => bus.protocol === 'ethercat')
    .map((bus) => bus.name)
  const changedFiles: string[] = []
  let linked = 0

  for (const busName of busNames) {
    // Read per bus: writing one bus replaces the list the others were read from.
    const config = store.getState().project.data.remoteDevices?.find((bus) => bus.name === busName)?.ethercatConfig
    if (config === undefined) continue
    const linkedHere: string[] = []
    const devices = config.devices.map((device) => {
      const next = relinkEsiRefs(device, repository)
      if (next === null) return device
      linkedHere.push(device.name)
      return next
    })
    if (linkedHere.length === 0) continue
    if (!store.getState().projectActions.updateEthercatConfig(busName, { ...config, devices }).ok) continue
    changedFiles.push(busName, ...linkedHere)
    linked += linkedHere.length
  }

  if (linked === 0) return 0
  markTabsUnsaved(store, changedFiles)
  store.getState().workspaceActions.setEditingState('unsaved')
  toast({
    title: 'ESI files linked',
    description:
      linked === 1
        ? '1 EtherCAT device now uses the ESI files in the repository.'
        : `${linked} EtherCAT devices now use the ESI files in the repository.`,
  })
  return linked
}

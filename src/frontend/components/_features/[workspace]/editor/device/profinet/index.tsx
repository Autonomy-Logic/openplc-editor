import * as Tabs from '@radix-ui/react-tabs'
import { useIsEditingLocked } from '@root/frontend/hooks/use-editing-lock'
import { useOpenPLCStore, useOpenPLCStoreApi } from '@root/frontend/store'
import { elementNameCollision } from '@root/frontend/store/slices/shared/name-collision'
import { newUuid } from '@root/frontend/utils/new-uuid'
import { generateUniqueSlaveName } from '@root/frontend/utils/unique-slave-name'
import type { GsdmlRepositoryItem } from '@root/middleware/shared/ports/gsdml-port'
import { useGsdml } from '@root/middleware/shared/providers/platform-context'
import {
  type GsdmlCatalogDevice,
  newProfinetDevice,
  profinetDeviceBaseName,
} from '@root/middleware/shared/utils/profinet/profinet-devices'
import { useCallback, useEffect, useMemo, useState } from 'react'

import { EditingLockBoundary } from '../../../../../_molecules/editing-lock-boundary'
import { BusTab } from './components/bus-tab'
import { RepositoryTab } from './components/repository-tab'
import { TabItem } from './components/tab-item'

const TAB_CONTENT = 'flex min-h-0 flex-1 flex-col overflow-hidden pt-4 data-[state=inactive]:hidden'

/**
 * OpenNET bus editor: the Bus tab holds the configured devices, the Repository tab the GSDML files.
 * A device's own view is ProfinetDeviceEditor, opened from the project tree.
 */
const ProfinetEditor = () => {
  const store = useOpenPLCStoreApi()
  const { editor, project, projectActions, profinetDeviceActions, sharedWorkspaceActions } = useOpenPLCStore()
  const gsdml = useGsdml()
  const isEditingLocked = useIsEditingLocked()

  const busName = editor.type === 'plc-remote-device' ? editor.meta.name : ''
  const [activeTab, setActiveTab] = useState('bus')
  const [repository, setRepository] = useState<GsdmlRepositoryItem[]>([])
  const [isLoadingRepository, setIsLoadingRepository] = useState(false)
  const [repositoryError, setRepositoryError] = useState<string | null>(
    gsdml ? null : 'GSDML files are not available here.',
  )

  const configuredDevices = useMemo(
    () => project.data.remoteDevices?.find((d) => d.name === busName)?.profinetConfig?.devices ?? [],
    [project.data.remoteDevices, busName],
  )

  const reloadRepository = useCallback(async () => {
    if (!gsdml) return
    setIsLoadingRepository(true)
    const result = await gsdml.loadRepository()
    if (result.success) setRepository(result.items)
    setRepositoryError(result.success ? null : result.error)
    setIsLoadingRepository(false)
  }, [gsdml])

  useEffect(() => {
    void reloadRepository()
  }, [reloadRepository])

  const handleAddDevice = useCallback(
    (device: GsdmlCatalogDevice) => {
      if (isEditingLocked) return
      const state = store.getState()
      const current = state.project.data.remoteDevices?.find((d) => d.name === busName)?.profinetConfig?.devices ?? []
      const name = generateUniqueSlaveName(
        profinetDeviceBaseName(device.accessPoint.name || device.accessPoint.id),
        (candidate) => elementNameCollision(state, candidate, 'profinet-device') !== null,
      )
      const added = newProfinetDevice(device, newUuid(), name)
      const result = projectActions.updateProfinetConfig(busName, { devices: [...current, added] })
      if (!result.ok) return
      state.fileActions.addFile({ name: added.name, type: 'profinet-device', filePath: busName })
      sharedWorkspaceActions.handleFileAndWorkspaceSavedState(busName)
    },
    [store, busName, projectActions, sharedWorkspaceActions, isEditingLocked],
  )

  const handleRemoveDevice = useCallback(
    (deviceId: string) => {
      if (isEditingLocked) return
      profinetDeviceActions.delete(busName, deviceId)
    },
    [busName, profinetDeviceActions, isEditingLocked],
  )

  return (
    <div aria-label='OpenNET editor container' className='flex h-full w-full flex-col overflow-hidden p-4'>
      <div className='mb-4 shrink-0'>
        <h2 className='text-lg font-semibold text-neutral-1000 dark:text-neutral-100'>OpenNET Bus: {busName}</h2>
        <p className='text-sm text-neutral-600 dark:text-neutral-400'>OpenNET Controller Configuration</p>
      </div>

      <Tabs.Root
        value={activeTab}
        onValueChange={setActiveTab}
        className='flex min-h-0 flex-1 flex-col overflow-hidden'
      >
        <Tabs.List className='flex shrink-0 border-b border-neutral-200 dark:border-neutral-700'>
          <TabItem value='bus' label='Bus' isActive={activeTab === 'bus'} testId='profinet-tab-bus' />
          <TabItem
            value='repository'
            label='Repository'
            isActive={activeTab === 'repository'}
            testId='profinet-tab-repository'
          />
        </Tabs.List>

        <Tabs.Content value='bus' className={TAB_CONTENT}>
          <EditingLockBoundary className='contents'>
            <BusTab
              configuredDevices={configuredDevices}
              repository={repository}
              onAddDevice={handleAddDevice}
              onRemoveDevice={handleRemoveDevice}
            />
          </EditingLockBoundary>
        </Tabs.Content>

        <Tabs.Content value='repository' className={TAB_CONTENT}>
          <EditingLockBoundary className='contents'>
            <RepositoryTab
              repository={repository}
              isLoadingRepository={isLoadingRepository}
              repositoryError={repositoryError}
              onReloadRepository={reloadRepository}
            />
          </EditingLockBoundary>
        </Tabs.Content>
      </Tabs.Root>
    </div>
  )
}

export { ProfinetDeviceEditor } from './profinet-device-editor'
export { ProfinetEditor }

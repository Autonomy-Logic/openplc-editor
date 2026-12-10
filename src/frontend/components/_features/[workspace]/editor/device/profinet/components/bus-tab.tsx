import { MinusIcon } from '@root/frontend/assets/icons/interface/Minus'
import { PlusIcon } from '@root/frontend/assets/icons/interface/Plus'
import TableActions from '@root/frontend/components/_atoms/table-actions'
import { cn } from '@root/frontend/utils/cn'
import type { GsdmlRepositoryItem } from '@root/middleware/shared/ports/gsdml-port'
import type { ConfiguredProfinetDevice } from '@root/middleware/shared/ports/types'
import type { GsdmlCatalogDevice } from '@root/middleware/shared/utils/profinet/profinet-devices'
import { useState } from 'react'

import { DeviceBrowserModal } from './device-browser-modal'

type BusTabProps = {
  configuredDevices: ConfiguredProfinetDevice[]
  repository: GsdmlRepositoryItem[]
  onAddDevice: (device: GsdmlCatalogDevice) => void
  onRemoveDevice: (deviceId: string) => void
}

const HEADER_CELL = 'px-2 py-2 text-left text-xs font-medium text-neutral-700 dark:text-neutral-300'

/** The Bus tab of a PROFINET bus: its configured devices, added from the repository. */
const BusTab = ({ configuredDevices, repository, onAddDevice, onRemoveDevice }: BusTabProps) => {
  const [isDeviceBrowserOpen, setIsDeviceBrowserOpen] = useState(false)
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null)

  return (
    <div className='flex flex-1 flex-col gap-4 overflow-hidden'>
      <div className='flex flex-1 flex-col overflow-hidden'>
        <div className='mb-2 flex h-[28px] items-center justify-between'>
          <h3 className='text-sm font-medium text-neutral-950 dark:text-neutral-100'>
            Configured Devices
            {configuredDevices.length > 0 && (
              <span className='ml-1 font-normal text-neutral-500'>({configuredDevices.length})</span>
            )}
          </h3>
          <TableActions
            actions={[
              {
                ariaLabel: 'Add Device',
                onClick: () => setIsDeviceBrowserOpen(true),
                icon: <PlusIcon className='h-4 w-4 stroke-brand' />,
                id: 'add-profinet-device-button',
              },
              {
                ariaLabel: 'Remove Device',
                onClick: () => {
                  if (selectedDeviceId) {
                    onRemoveDevice(selectedDeviceId)
                    setSelectedDeviceId(null)
                  }
                },
                disabled: !selectedDeviceId,
                icon: <MinusIcon className='h-4 w-4 stroke-brand' />,
                id: 'remove-profinet-device-button',
              },
            ]}
            buttonProps={{
              className:
                'rounded-md p-1 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-50 disabled:cursor-not-allowed',
            }}
          />
        </div>

        <div className='flex-1 overflow-auto rounded-lg border border-neutral-200 dark:border-neutral-800'>
          <table className='w-full'>
            <thead className='sticky top-0 bg-neutral-100 dark:bg-neutral-900'>
              <tr>
                <th className={HEADER_CELL}>Name</th>
                <th className={HEADER_CELL}>Device</th>
                <th className={HEADER_CELL}>Vendor</th>
                <th className={HEADER_CELL}>Vendor ID</th>
                <th className={HEADER_CELL}>Device ID</th>
              </tr>
            </thead>
            <tbody>
              {configuredDevices.length === 0 ? (
                <tr>
                  <td colSpan={5} className='px-4 py-8 text-center text-sm text-neutral-500 dark:text-neutral-400'>
                    No devices configured. Click + to add a device from the repository.
                  </td>
                </tr>
              ) : (
                configuredDevices.map((device) => {
                  const isActive = device.id === selectedDeviceId
                  return (
                    <tr
                      key={device.id}
                      data-testid='profinet-configured-device'
                      onClick={() => setSelectedDeviceId(isActive ? null : device.id)}
                      className={cn(
                        'cursor-pointer border-b border-neutral-200 transition-colors dark:border-neutral-800',
                        isActive ? 'bg-brand/10 dark:bg-brand/20' : 'hover:bg-neutral-50 dark:hover:bg-neutral-800/50',
                      )}
                    >
                      <td className='whitespace-nowrap px-2 py-2 text-sm font-medium text-neutral-950 dark:text-neutral-100'>
                        {device.name}
                      </td>
                      <td className='px-2 py-2 text-sm text-neutral-700 dark:text-neutral-300'>
                        {device.accessPointName}
                      </td>
                      <td className='px-2 py-2 text-sm text-neutral-700 dark:text-neutral-300'>{device.vendorName}</td>
                      <td className='px-2 py-2 font-mono text-xs text-neutral-600 dark:text-neutral-400'>
                        {device.vendorId}
                      </td>
                      <td className='px-2 py-2 font-mono text-xs text-neutral-600 dark:text-neutral-400'>
                        {device.deviceId}
                      </td>
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      <DeviceBrowserModal
        isOpen={isDeviceBrowserOpen}
        onClose={() => setIsDeviceBrowserOpen(false)}
        onSelectDevice={onAddDevice}
        repository={repository}
      />
    </div>
  )
}

export { BusTab }

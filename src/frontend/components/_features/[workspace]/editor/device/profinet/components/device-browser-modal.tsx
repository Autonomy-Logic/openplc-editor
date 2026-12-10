import { Modal, ModalContent, ModalFooter, ModalHeader, ModalTitle } from '@root/frontend/components/_molecules/modal'
import { cn } from '@root/frontend/utils/cn'
import type { GsdmlRepositoryItem } from '@root/middleware/shared/ports/gsdml-port'
import { groupCatalogDevices, type GsdmlCatalogDevice } from '@root/middleware/shared/utils/profinet/profinet-devices'
import { useCallback, useMemo, useState } from 'react'

type DeviceBrowserModalProps = {
  isOpen: boolean
  onClose: () => void
  onSelectDevice: (device: GsdmlCatalogDevice) => void
  repository: GsdmlRepositoryItem[]
}

const deviceKey = (device: GsdmlCatalogDevice): string => `${device.item.id}/${device.accessPoint.id}`

/** Modal for picking a device of the GSDML repository, grouped by vendor. */
const DeviceBrowserModal = ({ isOpen, onClose, onSelectDevice, repository }: DeviceBrowserModalProps) => {
  const [searchTerm, setSearchTerm] = useState('')
  const [selected, setSelected] = useState<GsdmlCatalogDevice | null>(null)
  const [expandedVendors, setExpandedVendors] = useState<Set<string>>(new Set())

  const groups = useMemo(() => groupCatalogDevices(repository, searchTerm), [repository, searchTerm])
  const effectiveExpanded = useMemo(
    () => (searchTerm ? new Set(groups.map((group) => group.vendorId)) : expandedVendors),
    [searchTerm, groups, expandedVendors],
  )
  const totalDevices = groups.reduce((sum, group) => sum + group.devices.length, 0)

  const handleToggleVendor = useCallback((vendorId: string) => {
    setExpandedVendors((prev) => {
      const next = new Set(prev)
      if (next.has(vendorId)) next.delete(vendorId)
      else next.add(vendorId)
      return next
    })
  }, [])

  const handleClose = useCallback(() => {
    setSelected(null)
    setSearchTerm('')
    onClose()
  }, [onClose])

  const handleConfirm = useCallback(() => {
    if (!selected) return
    onSelectDevice(selected)
    handleClose()
  }, [selected, onSelectDevice, handleClose])

  return (
    <Modal open={isOpen} onOpenChange={(open) => !open && handleClose()}>
      <ModalContent className='h-[600px] w-[600px]' onClose={handleClose}>
        <ModalHeader>
          <ModalTitle>Add Device from Repository</ModalTitle>
        </ModalHeader>

        <div className='mb-2'>
          <input
            type='text'
            placeholder='Search devices by name, order number, or vendor...'
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className='h-[34px] w-full rounded-md border border-neutral-300 bg-white px-3 text-sm text-neutral-700 outline-none focus:border-brand dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300'
          />
        </div>

        <div className='mb-2 text-xs text-neutral-500 dark:text-neutral-400'>
          {totalDevices} device(s) in {groups.length} vendor(s)
        </div>

        <div className='flex-1 overflow-auto rounded-lg border border-neutral-200 dark:border-neutral-800'>
          {groups.length === 0 ? (
            <div className='flex h-full items-center justify-center p-4'>
              <p className='text-sm text-neutral-500 dark:text-neutral-400'>
                {repository.length === 0
                  ? 'No GSDML files loaded. Import files in the Repository tab first.'
                  : 'No devices match your search.'}
              </p>
            </div>
          ) : (
            <div className='divide-y divide-neutral-200 dark:divide-neutral-800'>
              {groups.map((group) => (
                <div key={group.vendorId}>
                  <button
                    onClick={() => handleToggleVendor(group.vendorId)}
                    className='flex w-full items-center gap-2 bg-neutral-100 px-3 py-2 text-left hover:bg-neutral-200 dark:bg-neutral-900 dark:hover:bg-neutral-800'
                  >
                    <svg
                      className={cn(
                        'h-3 w-3 text-neutral-500 transition-transform',
                        effectiveExpanded.has(group.vendorId) && 'rotate-90',
                      )}
                      fill='none'
                      viewBox='0 0 24 24'
                      stroke='currentColor'
                    >
                      <path strokeLinecap='round' strokeLinejoin='round' strokeWidth={2} d='M9 5l7 7-7 7' />
                    </svg>
                    <span className='text-sm font-medium text-neutral-700 dark:text-neutral-300'>
                      {group.vendorName || 'Unknown vendor'}
                    </span>
                    <span className='font-mono text-xs text-neutral-500'>({group.vendorId})</span>
                    <span className='ml-auto text-xs text-neutral-500'>{group.devices.length} device(s)</span>
                  </button>

                  {effectiveExpanded.has(group.vendorId) && (
                    <div className='divide-y divide-neutral-100 dark:divide-neutral-900'>
                      {group.devices.map((device) => {
                        const isSelected = selected !== null && deviceKey(selected) === deviceKey(device)
                        return (
                          <button
                            type='button'
                            key={deviceKey(device)}
                            data-testid='profinet-browser-device'
                            onClick={() => setSelected(device)}
                            aria-pressed={isSelected}
                            className={cn(
                              'flex w-full cursor-pointer items-center gap-3 px-3 py-2 pl-8 text-left hover:bg-neutral-50 dark:hover:bg-neutral-800/50',
                              isSelected && 'bg-brand/10 dark:bg-brand/20',
                            )}
                          >
                            <svg
                              className='h-4 w-4 flex-shrink-0 text-brand'
                              fill='none'
                              viewBox='0 0 24 24'
                              stroke='currentColor'
                            >
                              <path
                                strokeLinecap='round'
                                strokeLinejoin='round'
                                strokeWidth={2}
                                d='M9 3v2m6-2v2M9 19v2m6-2v2M5 9H3m2 6H3m18-6h-2m2 6h-2M7 19h10a2 2 0 002-2V7a2 2 0 00-2-2H7a2 2 0 00-2 2v10a2 2 0 002 2zM9 9h6v6H9V9z'
                              />
                            </svg>
                            <div className='min-w-0 flex-1'>
                              <span className='block truncate text-sm font-medium text-neutral-900 dark:text-neutral-100'>
                                {device.accessPoint.name || device.accessPoint.id}
                              </span>
                              <div className='flex gap-3 text-xs text-neutral-500 dark:text-neutral-400'>
                                <span className='font-mono'>{device.accessPoint.identNumber}</span>
                                {device.accessPoint.orderNumber && <span>{device.accessPoint.orderNumber}</span>}
                                <span className='truncate'>from {device.item.filename}</span>
                              </div>
                            </div>
                            {isSelected && (
                              <svg
                                className='h-4 w-4 flex-shrink-0 text-brand'
                                fill='none'
                                viewBox='0 0 24 24'
                                stroke='currentColor'
                              >
                                <path strokeLinecap='round' strokeLinejoin='round' strokeWidth={2} d='M5 13l4 4L19 7' />
                              </svg>
                            )}
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        <ModalFooter className='flex justify-end gap-2 pt-3'>
          <button
            onClick={handleClose}
            className='rounded-md border border-neutral-300 bg-white px-4 py-2 text-sm font-medium text-neutral-700 hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800'
          >
            Cancel
          </button>
          <button
            onClick={handleConfirm}
            disabled={!selected}
            className='rounded-md bg-brand px-4 py-2 text-sm font-medium text-white hover:bg-brand-medium-dark disabled:cursor-not-allowed disabled:opacity-50'
          >
            Add Device
          </button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  )
}

export { DeviceBrowserModal }
